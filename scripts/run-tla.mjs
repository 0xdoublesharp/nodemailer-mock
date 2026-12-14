import { fileURLToPath } from 'node:url';
import { runTlc } from './tlc.mjs';

const cwd = fileURLToPath(new URL('../formal/tla/', import.meta.url));
for (const [module, config] of [
  ['MockPool', 'MockPool'], ['MockPool', 'MockPoolSingle'],
  ['MockPool', 'MockPoolUnlimited'], ['SendLifecycle', 'SendLifecycle'],
]) {
  console.log(`Checking ${module} with ${config}.cfg`);
  const result = runTlc({ cwd, module, config });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.status !== 0) {
    process.exitCode = result.status;
    break;
  }
}
