// `npm test` → node --test over tools/tests/*.test.ts (type-stripping incl. enums)
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const files = readdirSync(here).filter((f) => f.endsWith('.test.ts')).map((f) => join(here, f));
// tsx transforms the whole graph (parameter properties, enums) on every Node version;
// Node 23.6+ removed --experimental-transform-types, so the native loader is not portable.
const r = spawnSync(process.execPath, ['--import', 'tsx', '--no-warnings', '--test', ...files], { stdio: 'inherit' });
process.exit(r.status ?? 1);
