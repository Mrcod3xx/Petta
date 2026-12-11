import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Enforce test environment and isolated in-memory SQLite BEFORE any ESM module imports load.
process.env.NODE_ENV = 'test';
if (!process.env.PETTA_SQLITE_PATH) {
  process.env.PETTA_SQLITE_PATH = ':memory:';
}
delete process.env.DATABASE_URL;
delete process.env.PETTA_AI_URL;

const ROOT_DIR = process.cwd();
const CANDIDATE_SUFFIXES = ['', '.ts', '.tsx', '.js', '.mjs', '/index.ts', '/index.tsx', '/index.js'];

function resolveCandidateFile(basePath) {
  for (const suffix of CANDIDATE_SUFFIXES) {
    const candidate = `${basePath}${suffix}`;
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return pathToFileURL(candidate).href;
    }
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'next/server') {
      const nextServerFile = path.join(ROOT_DIR, 'node_modules', 'next', 'server.js');
      if (fs.existsSync(nextServerFile)) {
        return { url: pathToFileURL(nextServerFile).href, shortCircuit: true };
      }
    }

    if (specifier === 'next/headers') {
      const nextHeadersFile = path.join(ROOT_DIR, 'node_modules', 'next', 'headers.js');
      if (fs.existsSync(nextHeadersFile)) {
        return { url: pathToFileURL(nextHeadersFile).href, shortCircuit: true };
      }
    }

    if (specifier.startsWith('@/')) {
      const targetBase = path.join(ROOT_DIR, specifier.slice(2));
      const resolvedUrl = resolveCandidateFile(targetBase);
      if (resolvedUrl) {
        return { url: resolvedUrl, shortCircuit: true };
      }
    }

    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      context.parentURL?.startsWith('file:')
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const targetBase = path.resolve(parentDir, specifier);
      const resolvedUrl = resolveCandidateFile(targetBase);
      if (resolvedUrl) {
        return { url: resolvedUrl, shortCircuit: true };
      }
    }

    return nextResolve(specifier, context);
  },
});
