import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { temporaryRoot } from './verification-paths.mjs';

export { temporaryRoot };

const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'java') : 'java';

export function runTlc({ cwd, module, config = module }) {
  const jar = process.env.TLA2TOOLS_JAR || join(homedir(), '.tla', 'tla2tools.jar');
  if (!existsSync(jar)) throw new Error('Set TLA2TOOLS_JAR to the path of tla2tools.jar.');
  const root = resolve(process.env.TLC_METADIR?.trim() || temporaryRoot());
  mkdirSync(root, { recursive: true });
  const states = mkdtempSync(join(root, config + '-'));
  try {
    const vm = ['-XX:+UseParallelGC', '-Djava.io.tmpdir=' + states];
    if (/^[1-9]\d*$/.test(process.env.COMPUTE_JOBS ?? '')) {
      vm.push('-XX:ActiveProcessorCount=' + process.env.COMPUTE_JOBS);
    }
    const result = spawnSync(java, [
      ...vm, '-cp', resolve(jar), 'tlc2.TLC', '-workers', 'auto', '-cleanup',
      '-metadir', states, '-config', config + '.cfg', module + '.tla',
    ], { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (result.error) throw result.error;
    if (result.signal) throw new Error('TLC stopped by ' + result.signal);
    return result;
  } finally {
    rmSync(states, { recursive: true, force: true });
  }
}
