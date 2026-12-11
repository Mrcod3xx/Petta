// Enforce test environment and isolated in-memory SQLite unconditionally BEFORE any ESM module imports load.
process.env.NODE_ENV = 'test';
process.env.PETTA_SQLITE_PATH = ':memory:';
delete process.env.DATABASE_URL;
delete process.env.PETTA_AI_URL;

await import('../scripts/register-ts-paths.mjs');
