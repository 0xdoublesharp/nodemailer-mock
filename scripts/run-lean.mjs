import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { temporaryRoot } from './verification-paths.mjs';

const source = fileURLToPath(new URL('../formal/lean/', import.meta.url));
const elanLake = join(homedir(), '.elan', 'bin', 'lake');
const lake = process.env.LAKE ?? (existsSync(elanLake) ? elanLake : 'lake');
const work = mkdtempSync(join(temporaryRoot(), 'nodemailer-lean-'));
try {
  const cwd = join(work, 'lean');
  const env = { ...process.env, TMPDIR: work };
  cpSync(source, cwd, { recursive: true, filter: (file) => basename(file) !== '.lake' });
  execFileSync(lake, ['--wfail', 'build'], { cwd, env, stdio: 'inherit' });
  if (process.argv.includes('--compare')) {
    const input = execFileSync(lake, ['env', 'lean', '-DwarningAsError=true', '--run', 'Conformance.lean'], {
      cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
    });
    const test = fileURLToPath(new URL('../test/formal/lean.mjs', import.meta.url));
    execFileSync(process.execPath, [test], { input, env, stdio: ['pipe', 'inherit', 'inherit'] });
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
