import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { temporaryRoot } from './verification-paths.mjs';

// Each change breaks a specific contract. Require the corresponding regression
// test to fail an assertion, not just a failing process or a compilation error.
const mutations = [
  ['nodemailer-mock', 'outcome: this._queue.shift()', 'outcome: this._queue.pop()',
    'runtime', 'reserves outcomes in invocation order'],
  ['nodemailer-mock', 'if (generation === this._generation) this._sentMail.push(mail)', 'this._sentMail.push(mail)',
    'runtime', 'fences direct transport sends'],
  ['nodemailer-mock', 'if (failed) throw original', 'if (failed) throw parent.getFailResponse()',
    'runtime', 'leaves a new one-shot failure intact when a check resets the mock and returns true'],
  ['lib/response', "'envelope', 'response'] as const", "'envelope', 'response', 'messageTime'] as const",
    'runtime', 'allows an explicit undefined to clear optional'],
  ['lib/oauth2', 'this.cache.get(token.user)?.token === token', 'this.cache.has(token.user)',
    'oauth', 'keeps a newer cached renewal'],
  ['nodemailer-mock', 'this.oauth.discardRejectedRenewal(renewed)', 'void renewed',
    'feature', 'discards an expiring token'],
  ['lib/pool', 'this.queue.push(job)', 'this.queue.unshift(job)',
    'pool', 'requeues only explicit pre-send disconnects'],
  ['lib/pool', 'job.requeues < this.maxRequeues', 'job.requeues <= this.maxRequeues',
    'pool', 'limits pre-send retries'],
  ['lib/pool', 'notification === this.idleNotification && ', '',
    'pool', 'suppresses obsolete idle events'],
  ['lib/attachments', 'fixture?.url !== url.href', '!fixture',
    'attachment', 'renders in-place stream plugin edits'],
  ['lib/attachments', 'attachment.filename ?? remoteFilename(source)', "url.pathname.split('/').pop()",
    'attachment', 'derives filenames from the pathname'],
  ['nodemailer-mock', 'callback(standIn ?? failure, info!)', 'callback(failure, info!)',
    'runtime', 'returns a shared configured error unchanged'],
  ['nodemailer-mock', 'active && failure !== generated ? ', 'active ? ',
    'runtime', 'adds refused recipients to a simulated rejection'],
  ['lib/test-account', 'encodeURIComponent(msgId)', 'msgId',
    'account', 'uses one message path segment'],
];

const root = fileURLToPath(new URL('../', import.meta.url));
const cwd = mkdtempSync(join(temporaryRoot(), 'mutation-'));
const suite = (name) => 'test/nodemailer-mock-' + name + '-tests.ts';
const suites = [...new Set(mutations.map(([, , , name]) => suite(name)))];

function run(files, pattern) {
  const result = spawnSync(process.execPath, [
    'node_modules/mocha/bin/mocha.js', '--no-config', '-r', 'ts-node/register',
    '--reporter', 'json', '--grep', pattern, ...files,
  ], { cwd, encoding: 'utf8', timeout: 30000 });
  if (result.error) throw result.error;
  if (result.signal || !result.stdout.startsWith('{')) throw new Error(result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(result.status, report.failures.length, result.stderr);
  return report;
}

try {
  // Share the installed dependencies. Only the private source copy is modified.
  symlinkSync(join(root, 'node_modules'), join(cwd, 'node_modules'), 'junction');
  cpSync(join(root, 'src'), join(cwd, 'src'), { recursive: true });
  cpSync(join(root, 'tsconfig.json'), join(cwd, 'tsconfig.json'));
  mkdirSync(join(cwd, 'test'));
  for (const file of suites) cpSync(join(root, file), join(cwd, file));
  const control = run(suites, mutations.map((entry) => entry[4]).join('|'));
  assert.deepEqual(control.failures, [], 'Control tests must pass on the original source');
  for (const [file, before, after, name, title] of mutations) {
    const matches = (test) => test.title.includes(title);
    assert.equal(control.passes.filter(matches).length, 1, 'Expected one passing control for ' + title);
    const target = join(cwd, 'src', file + '.ts');
    const source = readFileSync(target, 'utf8');
    assert.equal(source.split(before).length, 2, 'Expected exactly one mutation site for ' + before);
    writeFileSync(target, source.replace(before, after));
    const result = run([suite(name)], title);
    writeFileSync(target, source);
    assert.equal(result.tests.length, 1);
    const failure = result.failures.find(matches);
    assert.ok(failure, 'Mutation survived: ' + title);
    assert.equal(failure.err.code, 'ERR_ASSERTION', failure.err.stack);
    console.log('Detected:', title);
  }
  console.log('Detected all %d targeted mutations.', mutations.length);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
