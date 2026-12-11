import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Pool, PoolClient } from 'pg';
import { resolveSqliteTargetPath, type DbExecutor, type SqlParam } from '@/lib/db';
import {
  backfillLegacyPetIdentifiers,
  type BackfillFaultInjection,
  type IdentifierBackfillReport,
  type MigrationQueryExecutor,
} from '@/lib/migrations/001-backfill-identifiers';

export type MigrationEngine = 'sqlite' | 'postgres';

// Dedicated 32-bit PostgreSQL transaction-level advisory lock ID for Petta schema migrations.
export const POSTGRES_MIGRATION_ADVISORY_LOCK_ID = 73772001;

export const MIGRATION_001_VERSION = '001_clinical_intelligence_foundation';
export const LATEST_MIGRATION_VERSION = MIGRATION_001_VERSION;

export interface MigrationSpec {
  version: string;
  name: string;
  sqliteFile: string;
  postgresFile: string;
  afterDdl?: (
    tx: MigrationQueryExecutor,
    options?: { faultInjection?: BackfillFaultInjection }
  ) => Promise<IdentifierBackfillReport | undefined>;
}

export const REGISTERED_MIGRATIONS: readonly MigrationSpec[] = [
  {
    version: MIGRATION_001_VERSION,
    name: 'Clinical intelligence foundation & extensible pet_identifiers backfill',
    sqliteFile: '001_clinical_intelligence_foundation.sql',
    postgresFile: '001_clinical_intelligence_foundation.postgres.sql',
    afterDdl: (tx, opts) => backfillLegacyPetIdentifiers(tx, opts),
  },
];

export interface MigrationTargetAdapter {
  engine: MigrationEngine;
  withLockedTransaction<T>(
    fn: (tx: MigrationQueryExecutor) => Promise<T>,
    options?: { dryRun?: boolean }
  ): Promise<T>;
}

export interface MigrationRunResult {
  engine: MigrationEngine;
  dryRun: boolean;
  bootstrappedBaseSchema: boolean;
  applied: string[];
  wouldApply: string[];
  skipped: string[];
  backfillReports: Record<string, IdentifierBackfillReport>;
}

export class PendingMigrationsError extends Error {
  pendingVersions: string[];
  constructor(pendingVersions: string[]) {
    super(
      `Database has pending unapplied migration(s): ${pendingVersions.join(', ')}. ` +
        `Run "npm run db:migrate" before serving requests.`
    );
    this.name = 'PendingMigrationsError';
    this.pendingVersions = pendingVersions;
  }
}

export class UnsafeMigrationTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeMigrationTargetError';
  }
}

function convertPlaceholdersToPg(sql: string): string {
  let idx = 0;
  return sql.replace(/\?/g, () => `$${++idx}`);
}

export function redactDatabaseUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) {
      parsed.password = '***';
    }
    return parsed.toString();
  } catch {
    return rawUrl.replace(/(:\/\/[^:/@]+:)([^@]+)(@)/, '$1***$3');
  }
}

export interface CliMigrationTargetResolution {
  mode: 'postgres' | 'sqlite';
  displayTarget: string;
  dryRun: boolean;
  sqlitePath?: string;
  databaseUrl?: string;
}

export function resolveCliMigrationTarget(
  argv: string[],
  env: Record<string, string | undefined> = process.env
): CliMigrationTargetResolution {
  const dryRun = argv.includes('--dry-run');
  const acceptDatabaseUrl = argv.includes('--accept-database-url');
  const sqliteFlagIdx = argv.indexOf('--sqlite-path');
  const explicitSqlitePath =
    sqliteFlagIdx >= 0 && argv[sqliteFlagIdx + 1] ? argv[sqliteFlagIdx + 1].trim() : undefined;

  if (explicitSqlitePath) {
    return {
      mode: 'sqlite',
      displayTarget: `sqlite://${explicitSqlitePath}`,
      dryRun,
      sqlitePath: explicitSqlitePath,
    };
  }

  const databaseUrl = env.DATABASE_URL?.trim();
  if (databaseUrl) {
    if (!acceptDatabaseUrl) {
      throw new UnsafeMigrationTargetError(
        `Refusing to target DATABASE_URL (${redactDatabaseUrl(databaseUrl)}) without explicit --accept-database-url flag.`
      );
    }
    return {
      mode: 'postgres',
      displayTarget: redactDatabaseUrl(databaseUrl),
      dryRun,
      databaseUrl,
    };
  }

  const defaultSqlite = resolveSqliteTargetPath(env);
  return {
    mode: 'sqlite',
    displayTarget: `sqlite://${defaultSqlite}`,
    dryRun,
    sqlitePath: defaultSqlite,
  };
}

export function createSqliteMigrationTarget(
  sqlite: DatabaseSync,
  hooks?: { onSql?: (sql: string) => void }
): MigrationTargetAdapter {
  const record = (sql: string) => hooks?.onSql?.(sql.trim());

  const txExecutor: MigrationQueryExecutor = {
    async get<T>(sql: string, params: SqlParam[] = []) {
      record(sql);
      return sqlite.prepare(sql).get(...params) as T | undefined;
    },
    async all<T>(sql: string, params: SqlParam[] = []) {
      record(sql);
      return sqlite.prepare(sql).all(...params) as T[];
    },
    async run(sql: string, params: SqlParam[] = []) {
      record(sql);
      const res = sqlite.prepare(sql).run(...params);
      return { changes: Number(res.changes ?? 0) };
    },
    async execScript(sqlScript: string) {
      record(sqlScript);
      sqlite.exec(sqlScript);
    },
  };

  return {
    engine: 'sqlite',
    async withLockedTransaction<T>(
      fn: (tx: MigrationQueryExecutor) => Promise<T>,
      options?: { dryRun?: boolean }
    ): Promise<T> {
      sqlite.exec('PRAGMA foreign_keys = ON');
      record('BEGIN IMMEDIATE');
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(txExecutor);
        if (options?.dryRun) {
          record('ROLLBACK');
          sqlite.exec('ROLLBACK');
        } else {
          record('COMMIT');
          sqlite.exec('COMMIT');
        }
        return result;
      } catch (err) {
        record('ROLLBACK');
        try {
          sqlite.exec('ROLLBACK');
        } catch {
          // Ignore if already rolled back by engine
        }
        throw err;
      }
    },
  };
}

export interface PgSessionLike {
  query(
    sql: string,
    params?: unknown[]
  ): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
  exec?(sql: string): Promise<unknown>;
}

export function createPgSessionMigrationTarget(
  session: PgSessionLike,
  hooks?: { onSql?: (sql: string) => void }
): MigrationTargetAdapter {
  const record = (sql: string) => hooks?.onSql?.(sql.trim());

  const txExecutor: MigrationQueryExecutor = {
    async get<T>(sql: string, params: SqlParam[] = []) {
      const pgSql = convertPlaceholdersToPg(sql);
      record(pgSql);
      const res = await session.query(pgSql, params);
      return res.rows[0] as T | undefined;
    },
    async all<T>(sql: string, params: SqlParam[] = []) {
      const pgSql = convertPlaceholdersToPg(sql);
      record(pgSql);
      const res = await session.query(pgSql, params);
      return res.rows as T[];
    },
    async run(sql: string, params: SqlParam[] = []) {
      const pgSql = convertPlaceholdersToPg(sql);
      record(pgSql);
      const res = await session.query(pgSql, params);
      return { changes: Number(res.rowCount ?? 0) };
    },
    async execScript(sqlScript: string) {
      record(sqlScript);
      if (typeof session.exec === 'function') {
        await session.exec(sqlScript);
      } else {
        await session.query(sqlScript);
      }
    },
  };

  return {
    engine: 'postgres',
    async withLockedTransaction<T>(
      fn: (tx: MigrationQueryExecutor) => Promise<T>,
      options?: { dryRun?: boolean }
    ): Promise<T> {
      record('BEGIN');
      await session.query('BEGIN');
      try {
        const lockSql = `SELECT pg_advisory_xact_lock(${POSTGRES_MIGRATION_ADVISORY_LOCK_ID})`;
        record(lockSql);
        await session.query(lockSql);

        const result = await fn(txExecutor);
        if (options?.dryRun) {
          record('ROLLBACK');
          await session.query('ROLLBACK');
        } else {
          record('COMMIT');
          await session.query('COMMIT');
        }
        return result;
      } catch (err) {
        record('ROLLBACK');
        await session.query('ROLLBACK').catch(() => {});
        throw err;
      }
    },
  };
}

export function createPgPoolMigrationTarget(
  pool: Pool,
  hooks?: { onSql?: (sql: string) => void }
): MigrationTargetAdapter {
  return {
    engine: 'postgres',
    async withLockedTransaction<T>(
      fn: (tx: MigrationQueryExecutor) => Promise<T>,
      options?: { dryRun?: boolean }
    ): Promise<T> {
      const client: PoolClient = await pool.connect();
      try {
        const sessionTarget = createPgSessionMigrationTarget(client, hooks);
        return await sessionTarget.withLockedTransaction(fn, options);
      } finally {
        client.release();
      }
    },
  };
}

async function baseSchemaExists(
  tx: MigrationQueryExecutor,
  engine: MigrationEngine
): Promise<boolean> {
  if (engine === 'sqlite') {
    const row = await tx.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'clinics'`
    );
    return Boolean(row?.name);
  }
  const row = await tx.get<{ tablename: string }>(
    `SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public' AND tablename = 'clinics'`
  );
  return Boolean(row?.tablename);
}

async function ensureSchemaMigrationsTable(
  tx: MigrationQueryExecutor,
  engine: MigrationEngine
): Promise<void> {
  if (engine === 'sqlite') {
    await tx.execScript(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  } else {
    await tx.execScript(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
  }
}

export async function runMigrations(
  target: MigrationTargetAdapter,
  options?: {
    dryRun?: boolean;
    faultInjection?: BackfillFaultInjection;
    rootDir?: string;
  }
): Promise<MigrationRunResult> {
  const dryRun = Boolean(options?.dryRun);
  const rootDir = options?.rootDir ?? process.cwd();

  return target.withLockedTransaction(
    async (tx) => {
      let bootstrappedBaseSchema = false;

      // 1. If running on a brand-new empty DB, bootstrap base schema INSIDE the same transaction
      // so foreign keys resolve cleanly and --dry-run on an empty DB still leaves zero tables.
      if (!(await baseSchemaExists(tx, target.engine))) {
        const baseSchemaFile =
          target.engine === 'sqlite' ? 'schema.sql' : 'schema.postgres.sql';
        const baseSql = fs.readFileSync(path.join(rootDir, 'db', baseSchemaFile), 'utf8');
        await tx.execScript(baseSql);
        bootstrappedBaseSchema = true;
      }

      // 2. Create schema_migrations INSIDE the locked transaction (so --dry-run leaves zero footprint)
      await ensureSchemaMigrationsTable(tx, target.engine);

      // 3. Read already-applied versions WHILE holding the migration lock
      const appliedRows = await tx.all<{ version: string }>(
        `SELECT version FROM schema_migrations ORDER BY version ASC`
      );
      const alreadyApplied = new Set(appliedRows.map((r) => r.version));

      const applied: string[] = [];
      const wouldApply: string[] = [];
      const skipped: string[] = [];
      const backfillReports: Record<string, IdentifierBackfillReport> = {};

      for (const spec of REGISTERED_MIGRATIONS) {
        if (alreadyApplied.has(spec.version)) {
          skipped.push(spec.version);
          continue;
        }

        const ddlFilename =
          target.engine === 'sqlite' ? spec.sqliteFile : spec.postgresFile;
        const ddlSql = fs.readFileSync(
          path.join(rootDir, 'db', 'migrations', ddlFilename),
          'utf8'
        );

        await tx.execScript(ddlSql);

        if (spec.afterDdl) {
          const report = await spec.afterDdl(tx, {
            faultInjection: options?.faultInjection,
          });
          if (report) {
            backfillReports[spec.version] = report;
          }
        }

        // Record version LAST, after DDL and backfill succeed inside the transaction
        await tx.run(
          `INSERT INTO schema_migrations (version, name) VALUES (?, ?)`,
          [spec.version, spec.name]
        );

        if (dryRun) {
          wouldApply.push(spec.version);
        } else {
          applied.push(spec.version);
        }
      }

      return {
        engine: target.engine,
        dryRun,
        bootstrappedBaseSchema,
        applied,
        wouldApply,
        skipped,
        backfillReports,
      };
    },
    { dryRun }
  );
}

export async function getPendingMigrations(
  executor: Pick<DbExecutor, 'get' | 'all'>,
  engine: MigrationEngine
): Promise<string[]> {
  const tableExists =
    engine === 'sqlite'
      ? Boolean(
          (
            await executor.get<{ name: string }>(
              `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`
            )
          )?.name
        )
      : Boolean(
          (
            await executor.get<{ tablename: string }>(
              `SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public' AND tablename = 'schema_migrations'`
            )
          )?.tablename
        );

  if (!tableExists) {
    return REGISTERED_MIGRATIONS.map((m) => m.version);
  }

  const rows = await executor.all<{ version: string }>(
    `SELECT version FROM schema_migrations`
  );
  const applied = new Set(rows.map((r) => r.version));
  return REGISTERED_MIGRATIONS.map((m) => m.version).filter((v) => !applied.has(v));
}

export async function assertAllMigrationsApplied(
  executor: Pick<DbExecutor, 'get' | 'all'>,
  engine: MigrationEngine
): Promise<void> {
  const pending = await getPendingMigrations(executor, engine);
  if (pending.length > 0) {
    throw new PendingMigrationsError(pending);
  }
}
