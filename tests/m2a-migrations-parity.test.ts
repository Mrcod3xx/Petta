import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

import {
  classifyLegacyIdentifier,
  InjectedMigrationFaultError,
} from '@/lib/migrations/001-backfill-identifiers';
import {
  assertAllMigrationsApplied,
  createPgSessionMigrationTarget,
  createSqliteMigrationTarget,
  MIGRATION_001_VERSION,
  PendingMigrationsError,
  POSTGRES_MIGRATION_ADVISORY_LOCK_ID,
  redactDatabaseUrl,
  resolveCliMigrationTarget,
  runMigrations,
  UnsafeMigrationTargetError,
} from '@/lib/migrations/runner';

// ---------------------------------------------------------------------------
// Normalized Cross-Engine Schema Introspection & Parity Comparator
// ---------------------------------------------------------------------------

interface NormalizedColumn {
  name: string;
  canonicalType: 'int' | 'float' | 'text' | 'timestamp';
  nullable: boolean;
  isPrimaryKey: boolean;
  defaultValue: string | null;
}

interface NormalizedForeignKey {
  column: string;
  refTable: string;
  refColumn: string;
  onDelete: string;
}

interface NormalizedIndex {
  name: string;
  columns: string[];
  unique: boolean;
  wherePredicate: string | null;
}

interface NormalizedTable {
  columns: NormalizedColumn[];
  foreignKeys: NormalizedForeignKey[];
  indexes: NormalizedIndex[];
  checkConstraints: string[];
}

type NormalizedDatabaseSchema = Record<string, NormalizedTable>;

const TIMESTAMP_COLUMNS = new Set(['created_at', 'updated_at', 'applied_at']);

// Explicit, documented cross-engine mechanism exemption (zero silent whitelisting):
// PostgreSQL enforces the appointments idempotency triplet via a table CHECK constraint
// (`chk_appointments_idempotency_triplet`), whereas SQLite ALTER TABLE cannot add a multi-column
// table CHECK without rebuilding `appointments` and instead enforces the identical invariant
// via two column-scoped triggers (`trg_appointments_idempotency_triplet_ins` / `_upd`).
const EXEMPT_APPOINTMENTS_TRIPLET_PG_CHECK = 'chk_appointments_idempotency_triplet';
const EXPECTED_SQLITE_APPOINTMENTS_TRIGGERS = [
  'trg_appointments_idempotency_triplet_ins',
  'trg_appointments_idempotency_triplet_upd',
];

function hasPgSqlState(expectedSqlState: '23505' | '23514') {
  return (err: unknown): boolean =>
    Boolean(
      err &&
        typeof err === 'object' &&
        (err as { code?: string }).code === expectedSqlState
    );
}

function canonicalizeDefaultLiteral(rawDefault: string | null, colName: string): string | null {
  if (rawDefault === null || rawDefault === undefined) return null;
  let d = String(rawDefault).trim();
  if (!d || /^null$/i.test(d)) return null;

  d = d.replace(/::[a-zA-Z0-9_ ]+$/g, '').trim();
  while (d.startsWith('(') && d.endsWith(')')) {
    d = d.slice(1, -1).trim();
  }

  if (
    TIMESTAMP_COLUMNS.has(colName) &&
    (/^datetime\('now'\)$/i.test(d) || /^current_timestamp$/i.test(d) || /^now\(\)$/i.test(d))
  ) {
    return 'CURRENT_TIMESTAMP';
  }

  if (/^nextval\(/i.test(d)) {
    return null;
  }

  return d;
}

function canonicalizeWherePredicate(rawWhere: string | null): string | null {
  if (!rawWhere) return null;
  let s = rawWhere.trim();
  s = s.replace(/::[a-zA-Z0-9_ ]+/g, '');
  s = s.replace(/[()]/g, '');
  s = s.replace(/\s+/g, ' ').trim().toLowerCase();
  return s || null;
}

function canonicalizeCheckExpression(rawCheck: string): string {
  let s = rawCheck.trim();
  if (/^check\s*\(/i.test(s)) {
    s = s.replace(/^check\s*/i, '').trim();
  }
  // Strip Postgres type casts such as `'active'::text` or `ARRAY[...]::text[]` without consuming ARRAY's closing `]`
  s = s.replace(/::[a-zA-Z0-9_]+(?:\[\])?/g, '');
  // Convert Postgres `col = ANY (ARRAY['a', 'b'])` or `col = ANY (ARRAY[0, 1])` into `col in ('a', 'b')`
  s = s.replace(/=\s*any\s*\(\s*array\[([^\]]+)\]\s*\)/gi, 'in ($1)');
  // Normalize not-equal operator (`<>` in pg_get_constraintdef vs `!=` in SQLite DDL)
  s = s.replace(/<>/g, '!=');
  // Strip grouping parens while preserving every column, operator, and literal token
  s = s.replace(/[()]/g, ' ');
  s = s.replace(/\s*,\s*/g, ', ');
  s = s.replace(/\s+/g, ' ').trim().toLowerCase();
  return s;
}

function extractSqliteCheckExpressions(createTableSql: string): string[] {
  const results: string[] = [];
  const checkRegex = /\bCHECK\s*\(/gi;
  let match: RegExpExecArray | null;

  while ((match = checkRegex.exec(createTableSql)) !== null) {
    const openParenIdx = createTableSql.indexOf('(', match.index);
    if (openParenIdx < 0) continue;
    let depth = 0;
    let inSingleQuote = false;
    let endIdx = -1;

    for (let i = openParenIdx; i < createTableSql.length; i++) {
      const ch = createTableSql[i];
      if (ch === "'") {
        if (inSingleQuote && createTableSql[i + 1] === "'") {
          i += 1;
          continue;
        }
        inSingleQuote = !inSingleQuote;
      } else if (!inSingleQuote) {
        if (ch === '(') depth += 1;
        else if (ch === ')') {
          depth -= 1;
          if (depth === 0) {
            endIdx = i;
            break;
          }
        }
      }
    }

    if (endIdx > openParenIdx) {
      const exprBody = createTableSql.slice(openParenIdx + 1, endIdx);
      results.push(canonicalizeCheckExpression(exprBody));
    }
  }

  return results.sort();
}

function extractSqliteSchema(sqlite: DatabaseSync): NormalizedDatabaseSchema {
  const tables = sqlite
    .prepare(
      `SELECT name, sql FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
       ORDER BY name ASC`
    )
    .all() as Array<{ name: string; sql: string }>;

  const result: NormalizedDatabaseSchema = {};

  for (const tbl of tables) {
    const colRows = sqlite.prepare(`PRAGMA table_info("${tbl.name}")`).all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }>;

    const columns: NormalizedColumn[] = colRows.map((c) => {
      const upperType = c.type.toUpperCase();
      let canonicalType: NormalizedColumn['canonicalType'];
      if (TIMESTAMP_COLUMNS.has(c.name)) {
        canonicalType = 'timestamp';
      } else if (upperType.includes('INT')) {
        canonicalType = 'int';
      } else if (upperType.includes('REAL') || upperType.includes('FLOA') || upperType.includes('DOUB')) {
        canonicalType = 'float';
      } else {
        canonicalType = 'text';
      }

      const isPk = c.pk > 0;
      return {
        name: c.name,
        canonicalType,
        nullable: isPk ? false : c.notnull === 0,
        isPrimaryKey: isPk,
        defaultValue: isPk ? null : canonicalizeDefaultLiteral(c.dflt_value, c.name),
      };
    });

    const fkRows = sqlite.prepare(`PRAGMA foreign_key_list("${tbl.name}")`).all() as Array<{
      from: string;
      table: string;
      to: string;
      on_delete: string;
    }>;

    const foreignKeys: NormalizedForeignKey[] = fkRows
      .map((fk) => ({
        column: fk.from,
        refTable: fk.table,
        refColumn: fk.to,
        onDelete: (fk.on_delete || 'NO ACTION').toUpperCase(),
      }))
      .sort((a, b) => a.column.localeCompare(b.column));

    const idxList = sqlite.prepare(`PRAGMA index_list("${tbl.name}")`).all() as Array<{
      name: string;
      unique: number;
      origin: string;
      partial: number;
    }>;

    const indexes: NormalizedIndex[] = [];
    for (const idx of idxList) {
      if (idx.origin === 'pk') continue;

      const idxInfo = sqlite.prepare(`PRAGMA index_info("${idx.name}")`).all() as Array<{
        seqno: number;
        name: string;
      }>;
      const idxCols = idxInfo
        .sort((a, b) => a.seqno - b.seqno)
        .map((r) => r.name);

      const idxSqlRow = sqlite
        .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`)
        .get(idx.name) as { sql: string | null } | undefined;

      let wherePred: string | null = null;
      if (idxSqlRow?.sql) {
        const whereMatch = idxSqlRow.sql.match(/\bWHERE\s+([\s\S]+)$/i);
        if (whereMatch) {
          wherePred = canonicalizeWherePredicate(whereMatch[1]);
        }
      }

      const normalizedName = idx.name.startsWith('sqlite_autoindex_')
        ? `unique_${tbl.name}_${idxCols.join('_')}`
        : idx.name;

      indexes.push({
        name: normalizedName,
        columns: idxCols,
        unique: idx.unique === 1,
        wherePredicate: wherePred,
      });
    }

    indexes.sort((a, b) => a.name.localeCompare(b.name));

    result[tbl.name] = {
      columns,
      foreignKeys,
      indexes,
      checkConstraints: extractSqliteCheckExpressions(tbl.sql || ''),
    };
  }

  return result;
}

async function extractPostgresSchema(pg: PGlite): Promise<NormalizedDatabaseSchema> {
  const tableRes = await pg.query<{ tablename: string }>(
    `SELECT tablename
     FROM pg_catalog.pg_tables
     WHERE schemaname = 'public'
     ORDER BY tablename ASC`
  );

  const result: NormalizedDatabaseSchema = {};

  for (const { tablename } of tableRes.rows) {
    const pkRes = await pg.query<{ attname: string }>(
      `SELECT a.attname
       FROM pg_catalog.pg_constraint c
       JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
       WHERE n.nspname = 'public' AND t.relname = $1 AND c.contype = 'p'`,
      [tablename]
    );
    const pkCols = new Set(pkRes.rows.map((r) => r.attname));

    const colRes = await pg.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1
       ORDER BY ordinal_position ASC`,
      [tablename]
    );

    const columns: NormalizedColumn[] = colRes.rows.map((c) => {
      const dt = c.data_type.toLowerCase();
      let canonicalType: NormalizedColumn['canonicalType'];
      if (TIMESTAMP_COLUMNS.has(c.column_name) || dt.includes('timestamp')) {
        canonicalType = 'timestamp';
      } else if (dt.includes('int')) {
        canonicalType = 'int';
      } else if (dt.includes('double') || dt.includes('real') || dt.includes('numeric')) {
        canonicalType = 'float';
      } else {
        canonicalType = 'text';
      }

      const isPk = pkCols.has(c.column_name);
      return {
        name: c.column_name,
        canonicalType,
        nullable: isPk ? false : c.is_nullable === 'YES',
        isPrimaryKey: isPk,
        defaultValue: isPk ? null : canonicalizeDefaultLiteral(c.column_default, c.column_name),
      };
    });

    const fkRes = await pg.query<{
      from_col: string;
      ref_table: string;
      ref_col: string;
      confdeltype: string;
    }>(
      `SELECT
         src_att.attname AS from_col,
         tgt_cls.relname AS ref_table,
         tgt_att.attname AS ref_col,
         c.confdeltype
       FROM pg_catalog.pg_constraint c
       JOIN pg_catalog.pg_class src_cls ON src_cls.oid = c.conrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = src_cls.relnamespace
       JOIN pg_catalog.pg_attribute src_att
         ON src_att.attrelid = src_cls.oid AND src_att.attnum = c.conkey[1]
       JOIN pg_catalog.pg_class tgt_cls ON tgt_cls.oid = c.confrelid
       JOIN pg_catalog.pg_attribute tgt_att
         ON tgt_att.attrelid = tgt_cls.oid AND tgt_att.attnum = c.confkey[1]
       WHERE n.nspname = 'public' AND src_cls.relname = $1 AND c.contype = 'f'`,
      [tablename]
    );

    const pgDeleteMap: Record<string, string> = {
      a: 'NO ACTION',
      r: 'RESTRICT',
      c: 'CASCADE',
      n: 'SET NULL',
      d: 'SET DEFAULT',
    };

    const foreignKeys: NormalizedForeignKey[] = fkRes.rows
      .map((fk) => ({
        column: fk.from_col,
        refTable: fk.ref_table,
        refColumn: fk.ref_col,
        onDelete: pgDeleteMap[fk.confdeltype] ?? 'NO ACTION',
      }))
      .sort((a, b) => a.column.localeCompare(b.column));

    const idxRes = await pg.query<{
      index_name: string;
      is_unique: boolean;
      is_primary: boolean;
      is_unique_constraint: boolean;
      columns: string[];
      where_pred: string | null;
    }>(
      `SELECT
         i_cls.relname AS index_name,
         ix.indisunique AS is_unique,
         ix.indisprimary AS is_primary,
         EXISTS (
           SELECT 1 FROM pg_catalog.pg_constraint c
           WHERE c.conindid = ix.indexrelid AND c.contype = 'u'
         ) AS is_unique_constraint,
         ARRAY(
           SELECT a.attname
           FROM unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord)
           JOIN pg_catalog.pg_attribute a ON a.attrelid = t_cls.oid AND a.attnum = k.attnum
           ORDER BY k.ord
         ) AS columns,
         pg_catalog.pg_get_expr(ix.indpred, ix.indrelid) AS where_pred
       FROM pg_catalog.pg_index ix
       JOIN pg_catalog.pg_class t_cls ON t_cls.oid = ix.indrelid
       JOIN pg_catalog.pg_class i_cls ON i_cls.oid = ix.indexrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = t_cls.relnamespace
       WHERE n.nspname = 'public' AND t_cls.relname = $1`,
      [tablename]
    );

    const indexes: NormalizedIndex[] = [];
    for (const row of idxRes.rows) {
      if (row.is_primary) continue;
      const cols = Array.isArray(row.columns) ? row.columns : [];
      const normalizedName = row.is_unique_constraint
        ? `unique_${tablename}_${cols.join('_')}`
        : row.index_name;

      indexes.push({
        name: normalizedName,
        columns: cols,
        unique: Boolean(row.is_unique),
        wherePredicate: canonicalizeWherePredicate(row.where_pred),
      });
    }
    indexes.sort((a, b) => a.name.localeCompare(b.name));

    const chkRes = await pg.query<{ conname: string; condef: string }>(
      `SELECT c.conname, pg_catalog.pg_get_constraintdef(c.oid) AS condef
       FROM pg_catalog.pg_constraint c
       JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = 'public' AND t.relname = $1 AND c.contype = 'c'`,
      [tablename]
    );

    // Exclude ONLY the single explicitly declared cross-engine exemption on `appointments`
    const checkConstraints = chkRes.rows
      .filter(
        (r) => !(tablename === 'appointments' && r.conname === EXEMPT_APPOINTMENTS_TRIPLET_PG_CHECK)
      )
      .map((r) => canonicalizeCheckExpression(r.condef))
      .sort();

    result[tablename] = {
      columns,
      foreignKeys,
      indexes,
      checkConstraints,
    };
  }

  return result;
}

// ---------------------------------------------------------------------------
// Seed Helper for Backfill, Fault-Injection & Constraint Tests
// ---------------------------------------------------------------------------

const SQLITE_BASE_SCHEMA = fs.readFileSync(
  path.join(process.cwd(), 'db', 'schema.sql'),
  'utf8'
);
const POSTGRES_BASE_SCHEMA = fs.readFileSync(
  path.join(process.cwd(), 'db', 'schema.postgres.sql'),
  'utf8'
);

async function seedTestBaseDataSqlite(sqlite: DatabaseSync) {
  sqlite.exec(SQLITE_BASE_SCHEMA);
  sqlite
    .prepare(
      `INSERT INTO clinics (clinic_name, location, contact_info, services_offered, verified)
       VALUES ('Healthy Paws', 'Naga City', '09170000001', 'Checkup', 1),
              ('Metro Vet', 'Naga City', '09170000002', 'Checkup', 1)`
    )
    .run();
  sqlite
    .prepare(
      `INSERT INTO users (full_name, email, password_hash, role)
       VALUES ('Maria Owner', 'maria@test.local', 'hash1', 'owner'),
              ('Carlos Owner', 'carlos@test.local', 'hash2', 'owner')`
    )
    .run();

  const insertPet = sqlite.prepare(
    `INSERT INTO pets (owner_id, name, species, breed, sex, date_of_birth, microchip_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  insertPet.run(1, 'Milo', 'Canine', 'Golden Retriever', 'Male', '2023-01-10', '9851-4100-2934-812');
  insertPet.run(1, 'Luna', 'Feline', 'Siamese', 'Female', '2024-02-15', '985 141 008 812 304');
  insertPet.run(2, 'Bantay', 'Canine', 'Aspin', 'Male', '2022-06-01', '985141002934812');
  insertPet.run(2, 'Rocky', 'Canine', 'Shih Tzu', 'Male', '2023-09-20', '  NAGA-TAG-0042  ');
  insertPet.run(2, 'Blanky', 'Feline', 'Puspin', 'Female', '2024-05-01', '   ');
  insertPet.run(2, 'NoChip', 'Canine', 'Aspin', 'Male', '2024-07-01', null);
}

async function seedTestBaseDataPostgres(pg: PGlite) {
  await pg.exec(POSTGRES_BASE_SCHEMA);
  await pg.query(
    `INSERT INTO clinics (clinic_name, location, contact_info, services_offered, verified)
     VALUES ('Healthy Paws', 'Naga City', '09170000001', 'Checkup', 1),
            ('Metro Vet', 'Naga City', '09170000002', 'Checkup', 1)`
  );
  await pg.query(
    `INSERT INTO users (full_name, email, password_hash, role)
     VALUES ('Maria Owner', 'maria@test.local', 'hash1', 'owner'),
            ('Carlos Owner', 'carlos@test.local', 'hash2', 'owner')`
  );
  const petsToSeed: Array<[number, string, string, string, string, string, string | null]> = [
    [1, 'Milo', 'Canine', 'Golden Retriever', 'Male', '2023-01-10', '9851-4100-2934-812'],
    [1, 'Luna', 'Feline', 'Siamese', 'Female', '2024-02-15', '985 141 008 812 304'],
    [2, 'Bantay', 'Canine', 'Aspin', 'Male', '2022-06-01', '985141002934812'],
    [2, 'Rocky', 'Canine', 'Shih Tzu', 'Male', '2023-09-20', '  NAGA-TAG-0042  '],
    [2, 'Blanky', 'Feline', 'Puspin', 'Female', '2024-05-01', '   '],
    [2, 'NoChip', 'Canine', 'Aspin', 'Male', '2024-07-01', null],
  ];
  for (const p of petsToSeed) {
    await pg.query(
      `INSERT INTO pets (owner_id, name, species, breed, sex, date_of_birth, microchip_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      p
    );
  }
}

describe('Milestone 2a: Atomic Migrations, Shared TS Identifier Backfill, Constraints & SQLite/PostgreSQL Parity', () => {
  it('bootstraps a brand-new empty DB inside the transaction and leaves zero tables on --dry-run (SQLite & PostgreSQL)', async () => {
    const sqlite = new DatabaseSync(':memory:');
    const pg = new PGlite();
    try {
      const pgVer = await pg.query<{ server_version: string }>('SHOW server_version');
      assert.ok(pgVer.rows[0]?.server_version, 'Expected real PostgreSQL server_version from PGlite');

      const sqliteDry = await runMigrations(createSqliteMigrationTarget(sqlite), { dryRun: true });
      assert.equal(sqliteDry.dryRun, true);
      assert.equal(sqliteDry.bootstrappedBaseSchema, true);
      assert.deepEqual(sqliteDry.applied, []);
      assert.deepEqual(sqliteDry.wouldApply, [MIGRATION_001_VERSION]);

      const sqliteTablesAfterDry = sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
        .all();
      assert.equal(
        sqliteTablesAfterDry.length,
        0,
        'Expected --dry-run on empty SQLite DB to leave 0 tables (including no schema_migrations)'
      );

      const pgDry = await runMigrations(createPgSessionMigrationTarget(pg), { dryRun: true });
      assert.equal(pgDry.dryRun, true);
      assert.equal(pgDry.bootstrappedBaseSchema, true);
      assert.deepEqual(pgDry.applied, []);
      assert.deepEqual(pgDry.wouldApply, [MIGRATION_001_VERSION]);

      const pgTablesAfterDry = await pg.query(
        `SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public'`
      );
      assert.equal(
        pgTablesAfterDry.rows.length,
        0,
        'Expected --dry-run on empty Postgres DB to leave 0 tables (including no schema_migrations)'
      );

      const sqliteApply = await runMigrations(createSqliteMigrationTarget(sqlite));
      assert.equal(sqliteApply.bootstrappedBaseSchema, true);
      assert.deepEqual(sqliteApply.applied, [MIGRATION_001_VERSION]);

      const pgApply = await runMigrations(createPgSessionMigrationTarget(pg));
      assert.equal(pgApply.bootstrappedBaseSchema, true);
      assert.deepEqual(pgApply.applied, [MIGRATION_001_VERSION]);

      const sqliteFinalTables = sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
        .all();
      const pgFinalTables = await pg.query(
        `SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public'`
      );
      assert.equal(sqliteFinalTables.length, 13);
      assert.equal(pgFinalTables.rows.length, 13);
    } finally {
      sqlite.close();
      await pg.close();
    }
  });

  // NOTE: PGlite is single-session, so this verifies lock-acquisition ordering by SQL execution trace
  // (lock acquired BEFORE reading schema_migrations), not multi-session lock contention (scheduled for M5).
  it('acquires migration lock BEFORE checking schema_migrations and records version LAST before COMMIT', async () => {
    const sqlite = new DatabaseSync(':memory:');
    const pg = new PGlite();
    try {
      await seedTestBaseDataSqlite(sqlite);
      await seedTestBaseDataPostgres(pg);

      const sqliteTrace: string[] = [];
      await runMigrations(
        createSqliteMigrationTarget(sqlite, { onSql: (sql) => sqliteTrace.push(sql) })
      );
      assert.equal(sqliteTrace[0], 'BEGIN IMMEDIATE');
      const sqSelectIdx = sqliteTrace.findIndex((s) =>
        /SELECT version FROM schema_migrations/i.test(s)
      );
      const sqInsertMigIdx = sqliteTrace.findIndex((s) =>
        /INSERT INTO schema_migrations/i.test(s)
      );
      const sqInsertIdentIdx = sqliteTrace.findIndex((s) =>
        /INSERT INTO pet_identifiers/i.test(s)
      );
      assert.ok(sqSelectIdx > 0, 'Expected schema_migrations check after BEGIN IMMEDIATE');
      assert.ok(sqInsertIdentIdx > sqSelectIdx);
      assert.ok(
        sqInsertMigIdx > sqInsertIdentIdx,
        'Expected schema_migrations version insert AFTER backfill inserts'
      );
      assert.equal(sqliteTrace[sqliteTrace.length - 1], 'COMMIT');

      const pgTrace: string[] = [];
      await runMigrations(
        createPgSessionMigrationTarget(pg, { onSql: (sql) => pgTrace.push(sql) })
      );
      assert.equal(pgTrace[0], 'BEGIN');
      assert.equal(
        pgTrace[1],
        `SELECT pg_advisory_xact_lock(${POSTGRES_MIGRATION_ADVISORY_LOCK_ID})`
      );
      const pgSelectIdx = pgTrace.findIndex((s) =>
        /SELECT version FROM schema_migrations/i.test(s)
      );
      const pgInsertIdentIdx = pgTrace.findIndex((s) =>
        /INSERT INTO pet_identifiers/i.test(s)
      );
      const pgInsertMigIdx = pgTrace.findIndex((s) =>
        /INSERT INTO schema_migrations/i.test(s)
      );
      assert.ok(pgSelectIdx > 1, 'Expected schema_migrations check after pg_advisory_xact_lock');
      assert.ok(pgInsertIdentIdx > pgSelectIdx);
      assert.ok(
        pgInsertMigIdx > pgInsertIdentIdx,
        'Expected schema_migrations version insert AFTER backfill inserts'
      );
      assert.equal(pgTrace[pgTrace.length - 1], 'COMMIT');
    } finally {
      sqlite.close();
      await pg.close();
    }
  });

  it('rolls back all DDL, triggers, backfill rows, and version record on mid-backfill fault, then recovers cleanly and pins persisted rows on BOTH SQLite & PostgreSQL', async () => {
    const sqlite = new DatabaseSync(':memory:');
    const pg = new PGlite();
    try {
      await seedTestBaseDataSqlite(sqlite);
      await seedTestBaseDataPostgres(pg);

      await assert.rejects(
        () =>
          runMigrations(createSqliteMigrationTarget(sqlite), {
            faultInjection: { failAfterBackfillRows: 1 },
          }),
        (err: unknown) => err instanceof InjectedMigrationFaultError
      );

      const sqLeftoverTables = sqlite
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'table' AND name IN ('schema_migrations', 'pet_identifiers', 'assistant_sessions', 'ai_chat_logs')`
        )
        .all();
      assert.equal(sqLeftoverTables.length, 0, 'Expected all SQLite M2a tables to roll back');

      const sqApptCols = (
        sqlite.prepare(`PRAGMA table_info("appointments")`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      assert.equal(sqApptCols.includes('idempotency_key'), false);
      assert.equal(sqApptCols.includes('booked_by_user_id'), false);

      const sqTriggers = sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`)
        .all();
      assert.equal(sqTriggers.length, 0, 'Expected SQLite triggers to roll back');

      await assert.rejects(
        () =>
          runMigrations(createPgSessionMigrationTarget(pg), {
            faultInjection: { failAfterBackfillRows: 1 },
          }),
        (err: unknown) => err instanceof InjectedMigrationFaultError
      );

      const pgLeftoverTables = await pg.query(
        `SELECT tablename FROM pg_catalog.pg_tables
         WHERE schemaname = 'public'
           AND tablename IN ('schema_migrations', 'pet_identifiers', 'assistant_sessions', 'ai_chat_logs')`
      );
      assert.equal(
        pgLeftoverTables.rows.length,
        0,
        'Expected all PostgreSQL M2a tables to roll back'
      );

      const pgApptCols = await pg.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'appointments'
           AND column_name IN ('booked_by_user_id', 'idempotency_key', 'idempotency_payload_hash')`
      );
      assert.equal(pgApptCols.rows.length, 0, 'Expected PostgreSQL ALTER TABLE columns to roll back');

      const sqRecovered = await runMigrations(createSqliteMigrationTarget(sqlite));
      const pgRecovered = await runMigrations(createPgSessionMigrationTarget(pg));

      for (const res of [sqRecovered, pgRecovered]) {
        assert.deepEqual(res.applied, [MIGRATION_001_VERSION]);
        const report = res.backfillReports[MIGRATION_001_VERSION];
        assert.ok(report);
        assert.equal(report.scannedNonNullPets, 5);
        assert.equal(report.skippedBlankCount, 1);
        assert.equal(report.migratedActiveCount, 2);
        assert.equal(report.conflictDistinctValueCount, 1);
        assert.equal(report.conflictFlaggedRowCount, 2);
        assert.deepEqual(report.conflicts, [
          {
            identifierType: 'iso_11784_microchip',
            identifierValue: '985141002934812',
            petIds: [1, 3],
            rawValues: ['9851-4100-2934-812', '985141002934812'],
          },
        ]);
      }

      const expectedPersistedRows = [
        {
          pet_id: 1,
          identifier_type: 'iso_11784_microchip',
          identifier_value: '985141002934812',
          raw_value: '9851-4100-2934-812',
          rfid_protocol: 'UNKNOWN',
          status: 'conflict_flagged',
          verification_state: 'unverified_reported',
        },
        {
          pet_id: 2,
          identifier_type: 'iso_11784_microchip',
          identifier_value: '985141008812304',
          raw_value: '985 141 008 812 304',
          rfid_protocol: 'UNKNOWN',
          status: 'active',
          verification_state: 'unverified_reported',
        },
        {
          pet_id: 3,
          identifier_type: 'iso_11784_microchip',
          identifier_value: '985141002934812',
          raw_value: '985141002934812',
          rfid_protocol: 'UNKNOWN',
          status: 'conflict_flagged',
          verification_state: 'unverified_reported',
        },
        {
          pet_id: 4,
          identifier_type: 'legacy_unclassified',
          identifier_value: 'NAGA-TAG-0042',
          raw_value: '  NAGA-TAG-0042  ',
          rfid_protocol: null,
          status: 'active',
          verification_state: 'unverified_reported',
        },
      ];

      // Pin exact persisted rows on BOTH SQLite and PostgreSQL
      const sqRows = sqlite
        .prepare(
          `SELECT pet_id, identifier_type, identifier_value, raw_value, rfid_protocol, status, verification_state
           FROM pet_identifiers ORDER BY pet_id ASC`
        )
        .all()
        .map((r) => ({ ...(r as Record<string, unknown>) }));
      const pgRows = await pg.query(
        `SELECT pet_id, identifier_type, identifier_value, raw_value, rfid_protocol, status, verification_state
         FROM pet_identifiers ORDER BY pet_id ASC`
      );

      assert.deepEqual(sqRows, expectedPersistedRows);
      assert.deepEqual(pgRows.rows, expectedPersistedRows);

      const sqThird = await runMigrations(createSqliteMigrationTarget(sqlite));
      const pgThird = await runMigrations(createPgSessionMigrationTarget(pg));
      assert.deepEqual(sqThird.applied, []);
      assert.deepEqual(sqThird.skipped, [MIGRATION_001_VERSION]);
      assert.deepEqual(pgThird.applied, []);
      assert.deepEqual(pgThird.skipped, [MIGRATION_001_VERSION]);
    } finally {
      sqlite.close();
      await pg.close();
    }
  });

  it('enforces clinic_legacy_id namespace isolation and idempotency triplet invariants with exact SQLSTATE (23505/23514), exact SQLite trigger messages, and paired control inserts', async () => {
    const sqlite = new DatabaseSync(':memory:');
    const pg = new PGlite();
    try {
      await seedTestBaseDataSqlite(sqlite);
      await seedTestBaseDataPostgres(pg);
      await runMigrations(createSqliteMigrationTarget(sqlite));
      await runMigrations(createPgSessionMigrationTarget(pg));

      // --- A. Clinic Namespace Isolation ---
      // 1) Clinic 1 and Clinic 2 can both assign clinic_legacy_id '12345' without colliding
      sqlite
        .prepare(
          `INSERT INTO pet_identifiers (pet_id, identifier_type, issuer_clinic_id, identifier_value, raw_value, status)
           VALUES (1, 'clinic_legacy_id', 1, '12345', '12345', 'active'),
                  (2, 'clinic_legacy_id', 2, '12345', '12345', 'active')`
        )
        .run();
      await pg.query(
        `INSERT INTO pet_identifiers (pet_id, identifier_type, issuer_clinic_id, identifier_value, raw_value, status)
         VALUES (1, 'clinic_legacy_id', 1, '12345', '12345', 'active'),
                (2, 'clinic_legacy_id', 2, '12345', '12345', 'active')`
      );

      // Control insert for Pet 3 in Clinic 1 with distinct value '12346' succeeds on both
      sqlite
        .prepare(
          `INSERT INTO pet_identifiers (pet_id, identifier_type, issuer_clinic_id, identifier_value, raw_value, status)
           VALUES (3, 'clinic_legacy_id', 1, '12346', '12346', 'active')`
        )
        .run();
      await pg.query(
        `INSERT INTO pet_identifiers (pet_id, identifier_type, issuer_clinic_id, identifier_value, raw_value, status)
         VALUES (3, 'clinic_legacy_id', 1, '12346', '12346', 'active')`
      );

      // Duplicate within Clinic 1 ('12345') fails specifically with UNIQUE violation (23505)
      assert.throws(
        () =>
          sqlite
            .prepare(
              `INSERT INTO pet_identifiers (pet_id, identifier_type, issuer_clinic_id, identifier_value, raw_value, status)
               VALUES (3, 'clinic_legacy_id', 1, '12345', '12345', 'active')`
            )
            .run(),
        /UNIQUE constraint failed/i
      );
      await assert.rejects(
        () =>
          pg.query(
            `INSERT INTO pet_identifiers (pet_id, identifier_type, issuer_clinic_id, identifier_value, raw_value, status)
             VALUES (3, 'clinic_legacy_id', 1, '12345', '12345', 'active')`
          ),
        hasPgSqlState('23505')
      );

      // Control insert: legacy_unclassified with NULL issuer_clinic_id succeeds, whereas clinic_legacy_id with NULL fails CHECK (23514)
      sqlite
        .prepare(
          `INSERT INTO pet_identifiers (pet_id, identifier_type, issuer_clinic_id, identifier_value, raw_value, status)
           VALUES (3, 'legacy_unclassified', NULL, '99999', '99999', 'active')`
        )
        .run();
      await pg.query(
        `INSERT INTO pet_identifiers (pet_id, identifier_type, issuer_clinic_id, identifier_value, raw_value, status)
         VALUES (3, 'legacy_unclassified', NULL, '99999', '99999', 'active')`
      );

      assert.throws(
        () =>
          sqlite
            .prepare(
              `INSERT INTO pet_identifiers (pet_id, identifier_type, issuer_clinic_id, identifier_value, raw_value, status)
               VALUES (3, 'clinic_legacy_id', NULL, '99998', '99998', 'active')`
            )
            .run(),
        /CHECK constraint failed/i
      );
      await assert.rejects(
        () =>
          pg.query(
            `INSERT INTO pet_identifiers (pet_id, identifier_type, issuer_clinic_id, identifier_value, raw_value, status)
             VALUES (3, 'clinic_legacy_id', NULL, '99998', '99998', 'active')`
          ),
        hasPgSqlState('23514')
      );

      // Control insert: iso_11784_microchip with NULL issuer_clinic_id succeeds, whereas non-null issuer_clinic_id fails CHECK (23514)
      sqlite
        .prepare(
          `INSERT INTO pet_identifiers (pet_id, identifier_type, issuer_clinic_id, identifier_value, raw_value, status)
           VALUES (3, 'iso_11784_microchip', NULL, '985141009999999', '985141009999999', 'active')`
        )
        .run();
      await pg.query(
        `INSERT INTO pet_identifiers (pet_id, identifier_type, issuer_clinic_id, identifier_value, raw_value, status)
         VALUES (3, 'iso_11784_microchip', NULL, '985141009999999', '985141009999999', 'active')`
      );

      assert.throws(
        () =>
          sqlite
            .prepare(
              `INSERT INTO pet_identifiers (pet_id, identifier_type, issuer_clinic_id, identifier_value, raw_value, status)
               VALUES (3, 'iso_11784_microchip', 1, '985141009999998', '985141009999998', 'active')`
            )
            .run(),
        /CHECK constraint failed/i
      );
      await assert.rejects(
        () =>
          pg.query(
            `INSERT INTO pet_identifiers (pet_id, identifier_type, issuer_clinic_id, identifier_value, raw_value, status)
             VALUES (3, 'iso_11784_microchip', 1, '985141009999998', '985141009999998', 'active')`
          ),
        hasPgSqlState('23514')
      );

      // --- B. Appointments All-NULL or All-NOT-NULL Triplet Invariant ---
      const sqPlain = sqlite
        .prepare(
          `INSERT INTO appointments (pet_id, owner_id, clinic_id, service_type, schedule_date, time_slot, date_time)
           VALUES (1, 1, 1, 'Checkup', '2026-12-20', '09:00', '2026-12-20T09:00:00')`
        )
        .run();
      sqlite
        .prepare(`UPDATE appointments SET status = 'Confirmed' WHERE appt_id = ?`)
        .run(Number(sqPlain.lastInsertRowid));

      const pgPlain = await pg.query<{ appt_id: number }>(
        `INSERT INTO appointments (pet_id, owner_id, clinic_id, service_type, schedule_date, time_slot, date_time)
         VALUES (1, 1, 1, 'Checkup', '2026-12-20', '09:00', '2026-12-20T09:00:00')
         RETURNING appt_id`
      );
      await pg.query(`UPDATE appointments SET status = 'Confirmed' WHERE appt_id = $1`, [
        pgPlain.rows[0].appt_id,
      ]);

      // All 3 populated succeeds, user 2 with same key 'idem-1' succeeds, user 1 with distinct key 'idem-2' control succeeds
      sqlite
        .prepare(
          `INSERT INTO appointments (pet_id, owner_id, clinic_id, service_type, schedule_date, time_slot, date_time, booked_by_user_id, idempotency_key, idempotency_payload_hash)
           VALUES (1, 1, 1, 'Checkup', '2026-12-21', '09:00', '2026-12-21T09:00:00', 1, 'idem-1', 'hash-a'),
                  (3, 2, 1, 'Checkup', '2026-12-21', '10:00', '2026-12-21T10:00:00', 2, 'idem-1', 'hash-b'),
                  (2, 1, 1, 'Checkup', '2026-12-22', '09:00', '2026-12-22T09:00:00', 1, 'idem-2', 'hash-c')`
        )
        .run();
      await pg.query(
        `INSERT INTO appointments (pet_id, owner_id, clinic_id, service_type, schedule_date, time_slot, date_time, booked_by_user_id, idempotency_key, idempotency_payload_hash)
         VALUES (1, 1, 1, 'Checkup', '2026-12-21', '09:00', '2026-12-21T09:00:00', 1, 'idem-1', 'hash-a'),
                (3, 2, 1, 'Checkup', '2026-12-21', '10:00', '2026-12-21T10:00:00', 2, 'idem-1', 'hash-b'),
                (2, 1, 1, 'Checkup', '2026-12-22', '09:00', '2026-12-22T09:00:00', 1, 'idem-2', 'hash-c')`
      );

      // Duplicate (user 1, 'idem-1') fails specifically with UNIQUE violation (23505)
      assert.throws(
        () =>
          sqlite
            .prepare(
              `INSERT INTO appointments (pet_id, owner_id, clinic_id, service_type, schedule_date, time_slot, date_time, booked_by_user_id, idempotency_key, idempotency_payload_hash)
               VALUES (2, 1, 1, 'Checkup', '2026-12-22', '10:00', '2026-12-22T10:00:00', 1, 'idem-1', 'hash-a')`
            )
            .run(),
        /UNIQUE constraint failed/i
      );
      await assert.rejects(
        () =>
          pg.query(
            `INSERT INTO appointments (pet_id, owner_id, clinic_id, service_type, schedule_date, time_slot, date_time, booked_by_user_id, idempotency_key, idempotency_payload_hash)
             VALUES (2, 1, 1, 'Checkup', '2026-12-22', '10:00', '2026-12-22T10:00:00', 1, 'idem-1', 'hash-a')`
          ),
        hasPgSqlState('23505')
      );

      // Every one of the 6 partial combinations must fail with exact SQLite trigger message and Postgres 23514
      const partialTriplets: Array<[number | null, string | null, string | null]> = [
        [1, null, null],
        [null, 'only-key', null],
        [null, null, 'only-hash'],
        [1, 'key-no-hash', null],
        [1, null, 'hash-no-key'],
        [null, 'key-no-user', 'hash-no-user'],
      ];

      for (const [u, k, h] of partialTriplets) {
        assert.throws(
          () =>
            sqlite
              .prepare(
                `INSERT INTO appointments (pet_id, owner_id, clinic_id, service_type, schedule_date, time_slot, date_time, booked_by_user_id, idempotency_key, idempotency_payload_hash)
                 VALUES (1, 1, 1, 'Checkup', '2026-12-23', '11:00', '2026-12-23T11:00:00', ?, ?, ?)`
              )
              .run(u, k, h),
          /appointments idempotency columns must be all NULL or all NOT NULL/
        );

        assert.throws(
          () =>
            sqlite
              .prepare(
                `UPDATE appointments
                 SET booked_by_user_id = ?, idempotency_key = ?, idempotency_payload_hash = ?
                 WHERE appt_id = ?`
              )
              .run(u, k, h, Number(sqPlain.lastInsertRowid)),
          /appointments idempotency columns must be all NULL or all NOT NULL/
        );

        await assert.rejects(
          () =>
            pg.query(
              `INSERT INTO appointments (pet_id, owner_id, clinic_id, service_type, schedule_date, time_slot, date_time, booked_by_user_id, idempotency_key, idempotency_payload_hash)
               VALUES (1, 1, 1, 'Checkup', '2026-12-23', '11:00', '2026-12-23T11:00:00', $1, $2, $3)`,
              [u, k, h]
            ),
          hasPgSqlState('23514')
        );

        await assert.rejects(
          () =>
            pg.query(
              `UPDATE appointments
               SET booked_by_user_id = $1, idempotency_key = $2, idempotency_payload_hash = $3
               WHERE appt_id = $4`,
              [u, k, h, pgPlain.rows[0].appt_id]
            ),
          hasPgSqlState('23514')
        );
      }
    } finally {
      sqlite.close();
      await pg.close();
    }
  });

  it('guards CLI DATABASE_URL usage behind --accept-database-url, redacts passwords, and fails loudly via assertAllMigrationsApplied', async () => {
    const secretUrl = 'postgresql://petta_user:MyTopSecretPass99@dpg-example.oregon-postgres.render.com/petta';
    const redacted = redactDatabaseUrl(secretUrl);
    assert.equal(redacted.includes('MyTopSecretPass99'), false);
    assert.equal(redacted.includes('***'), true);

    assert.throws(
      () => resolveCliMigrationTarget([], { DATABASE_URL: secretUrl }),
      (err: unknown) =>
        err instanceof UnsafeMigrationTargetError &&
        !err.message.includes('MyTopSecretPass99') &&
        err.message.includes('--accept-database-url')
    );

    const accepted = resolveCliMigrationTarget(['--accept-database-url', '--dry-run'], {
      DATABASE_URL: secretUrl,
    });
    assert.equal(accepted.mode, 'postgres');
    assert.equal(accepted.dryRun, true);
    assert.equal(accepted.displayTarget.includes('MyTopSecretPass99'), false);

    assert.equal(classifyLegacyIdentifier('   '), null);
    assert.deepEqual(classifyLegacyIdentifier('9851-4100-2934-812'), {
      identifierType: 'iso_11784_microchip',
      identifierValue: '985141002934812',
      rawValue: '9851-4100-2934-812',
      rfidProtocol: 'UNKNOWN',
    });

    const sqlite = new DatabaseSync(':memory:');
    try {
      sqlite.exec(SQLITE_BASE_SCHEMA);
      const sqliteExec = {
        async get<T>(sql: string, params: Array<string | number | null> = []) {
          return sqlite.prepare(sql).get(...params) as T | undefined;
        },
        async all<T>(sql: string, params: Array<string | number | null> = []) {
          return sqlite.prepare(sql).all(...params) as T[];
        },
      };

      await assert.rejects(
        () => assertAllMigrationsApplied(sqliteExec, 'sqlite'),
        (err: unknown) =>
          err instanceof PendingMigrationsError &&
          err.pendingVersions.includes(MIGRATION_001_VERSION)
      );

      await runMigrations(createSqliteMigrationTarget(sqlite));
      await assertAllMigrationsApplied(sqliteExec, 'sqlite');
    } finally {
      sqlite.close();
    }
  });

  it('verifies 2-stage SQLite vs PostgreSQL schema parity (including normalized CHECK expressions) and fails content-level anti-triviality mutations', async () => {
    const sqlite = new DatabaseSync(':memory:');
    const pg = new PGlite();
    try {
      // Stage 1: Compare unmigrated 9 base tables first (0 pre-existing structural drift)
      sqlite.exec(SQLITE_BASE_SCHEMA);
      await pg.exec(POSTGRES_BASE_SCHEMA);

      const sqliteBase = extractSqliteSchema(sqlite);
      const pgBase = await extractPostgresSchema(pg);
      assert.equal(Object.keys(sqliteBase).length, 9);
      assert.deepStrictEqual(
        sqliteBase,
        pgBase,
        'Expected 100% normalized parity across all 9 unmigrated base tables'
      );

      // Stage 2: Apply Migration 001 and compare all 13 tables including normalized CHECK expressions
      await runMigrations(createSqliteMigrationTarget(sqlite));
      await runMigrations(createPgSessionMigrationTarget(pg));

      const sqliteMigrated = extractSqliteSchema(sqlite);
      const pgMigrated = await extractPostgresSchema(pg);
      assert.equal(Object.keys(sqliteMigrated).length, 13);
      assert.deepStrictEqual(
        sqliteMigrated,
        pgMigrated,
        'Expected 100% normalized parity across all 13 post-migration tables'
      );

      const sqTriggers = (
        sqlite
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'appointments' ORDER BY name ASC`
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      assert.deepEqual(sqTriggers, EXPECTED_SQLITE_APPOINTMENTS_TRIGGERS);

      const pgApptCheck = await pg.query<{ conname: string }>(
        `SELECT c.conname
         FROM pg_catalog.pg_constraint c
         JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
         WHERE t.relname = 'appointments' AND c.conname = $1`,
        [EXEMPT_APPOINTMENTS_TRIPLET_PG_CHECK]
      );
      assert.equal(pgApptCheck.rows.length, 1);

      // Stage 3: Negative anti-triviality tests (default literal, partial predicate, and CHECK expression content)
      const mutatedDefault = structuredClone(pgMigrated);
      const statusCol = mutatedDefault.pet_identifiers.columns.find((c) => c.name === 'status')!;
      assert.equal(statusCol.defaultValue, "'active'");
      statusCol.defaultValue = "'revoked'";
      assert.throws(() => assert.deepStrictEqual(sqliteMigrated, mutatedDefault));

      const mutatedPredicate = structuredClone(pgMigrated);
      const globalIdx = mutatedPredicate.pet_identifiers.indexes.find(
        (i) => i.name === 'idx_pet_identifiers_active_global_unique'
      )!;
      assert.equal(globalIdx.wherePredicate, "status = 'active' and issuer_clinic_id is null");
      globalIdx.wherePredicate = null;
      assert.throws(() => assert.deepStrictEqual(sqliteMigrated, mutatedPredicate));

      // Mutate CHECK expression content WITHOUT changing checkConstraints.length
      const mutatedCheckContent = structuredClone(pgMigrated);
      const statusChkIdx = mutatedCheckContent.pet_identifiers.checkConstraints.findIndex((c) =>
        c.includes("'revoked'")
      );
      assert.ok(statusChkIdx >= 0, 'Expected normalized CHECK expression containing revoked');
      mutatedCheckContent.pet_identifiers.checkConstraints[statusChkIdx] =
        mutatedCheckContent.pet_identifiers.checkConstraints[statusChkIdx].replace(
          "'revoked'",
          "'archived'"
        );
      assert.equal(
        mutatedCheckContent.pet_identifiers.checkConstraints.length,
        sqliteMigrated.pet_identifiers.checkConstraints.length
      );
      assert.throws(() => assert.deepStrictEqual(sqliteMigrated, mutatedCheckContent));
    } finally {
      sqlite.close();
      await pg.close();
    }
  });
});
