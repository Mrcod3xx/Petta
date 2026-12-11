import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Pool } from 'pg';
import {
  createPgPoolMigrationTarget,
  createSqliteMigrationTarget,
  resolveCliMigrationTarget,
  runMigrations,
  UnsafeMigrationTargetError,
} from '@/lib/migrations/runner';

async function main() {
  const argv = process.argv.slice(2);
  const targetConfig = resolveCliMigrationTarget(argv, process.env);

  console.log(
    `[db:migrate] Target=${targetConfig.displayTarget} | Mode=${targetConfig.mode} | DryRun=${targetConfig.dryRun}`
  );

  if (targetConfig.mode === 'sqlite') {
    const sqlitePath = targetConfig.sqlitePath!;
    const existedBefore = sqlitePath === ':memory:' || fs.existsSync(sqlitePath);

    if (sqlitePath !== ':memory:' && !existedBefore && targetConfig.dryRun) {
      // Run dry-run on in-memory SQLite so a dry-run on a non-existent file creates no empty file on disk.
      const mem = new DatabaseSync(':memory:');
      try {
        const result = await runMigrations(createSqliteMigrationTarget(mem), {
          dryRun: true,
        });
        console.log(JSON.stringify(result, null, 2));
      } finally {
        mem.close();
      }
      return;
    }

    if (sqlitePath !== ':memory:') {
      fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
    }
    const sqlite = new DatabaseSync(sqlitePath);
    try {
      const result = await runMigrations(createSqliteMigrationTarget(sqlite), {
        dryRun: targetConfig.dryRun,
      });
      console.log(JSON.stringify(result, null, 2));
    } finally {
      sqlite.close();
    }
    return;
  }

  const url = targetConfig.databaseUrl!;
  const useSsl =
    process.env.DATABASE_SSL === 'false'
      ? false
      : url.includes('localhost') || url.includes('127.0.0.1')
      ? false
      : { rejectUnauthorized: false };

  const pool = new Pool({
    connectionString: url,
    ssl: useSsl,
  });

  try {
    const result = await runMigrations(createPgPoolMigrationTarget(pool), {
      dryRun: targetConfig.dryRun,
    });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  if (err instanceof UnsafeMigrationTargetError) {
    console.error(`[db:migrate] BLOCKED: ${err.message}`);
    process.exit(2);
  }
  console.error('[db:migrate] FAILED:', err);
  process.exit(1);
});
