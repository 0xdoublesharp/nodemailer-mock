import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { getMockFor } from '../../dist/nodemailer-mock.mjs';
import { runTlc, temporaryRoot } from '../../scripts/tlc.mjs';

async function capture(script, cancelAt) {
  const mailer = getMockFor(undefined, { simulateDelivery: true });
  const { mock } = mailer;
  const transport = mailer.createTransport({
    pool: true, maxConnections: 1, maxRequeues: cancelAt ? -1 : 1,
    auth: { type: 'OAuth2', user: 'fixture@example.test' },
  });
  const observed = [];
  const record = (event) => observed.push([event, transport.isIdle(), mock.getSentMail().length]);
  for (const event of ['token', 'idle', 'clear']) transport.on(event, () => record(event));
  transport.set('oauth2_provision_cb', (_user, renew, done) => {
    record(renew ? 'renew' : 'provision');
    done(null, 'fixture', Number.MAX_SAFE_INTEGER);
  });
  for (const input of script) {
    if (input === 'ok' || input === 'sentinel') {
      mock.queueResult({ info: { response: input === 'ok' ? 'delivered' : 'sentinel' } });
    }
    else mock.queueResult({ error: Object.assign(new Error(input), input === 'disconnect'
      ? { code: 'ECONNECTION', command: 'CONN' } : { code: 'EAUTH' }) });
  }

  // Observe the boundary between the actual scheduler and its delivery task.
  // Neither the pool's retry decision nor the transport's OAuth logic is stubbed.
  const pool = transport.transporter.pool;
  const run = pool.run.bind(pool);
  let attempts = 0;
  pool.run = (task) => run(async () => {
    record('dispatch');
    assert.ok(++attempts <= script.length, 'Unexpected extra dispatch');
    try {
      const info = await task();
      record('success');
      return info;
    } catch (error) {
      record(error.code === 'ECONNECTION' && error.command === 'CONN' ? 'disconnect' : 'failure');
      // This immediate runs after the job is requeued, before its scheduled retry.
      if (attempts === cancelAt) setImmediate(() => { mock.reset(); record('reset'); });
      throw error;
    }
  });
  const result = await transport.sendMail({ to: 'recipient@example.test' })
    .then((info) => info.response, (error) => error.code);
  await nextTurn();
  record(result);
  transport.close();
  record('close');
  await nextTurn();
  if (!cancelAt) {
    const next = await mailer.createTransport().sendMail({ to: 'probe@example.test' });
    assert.equal(next.response, 'sentinel', 'The pooled send consumed the wrong number of outcomes');
  }
  return observed;
}

function tla(value) {
  if (Array.isArray(value)) return '<<' + value.map(tla).join(', ') + '>>';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  return JSON.stringify(value);
}

function replay(cwd, script, cancelAt, observed, negative = false) {
  writeFileSync(join(cwd, 'Recorded.tla'), [
    '---- MODULE Recorded ----', 'Script == ' + tla(script), 'CancelAt == ' + cancelAt,
    'Observed == ' + tla(observed), '====', '',
  ].join('\n'));
  const { status, stdout, stderr } = runTlc({ cwd, module: 'DeliveryTrace' });
  const output = stdout + stderr;
  if (negative) {
    assert.notEqual(status, 0, 'TLC accepted a corrupted trace');
    assert.match(output, /Invariant TraceMatches is violated/, output);
  } else {
    assert.equal(status, 0, output);
    assert.match(output, /Model checking completed. No error has been found/, output);
  }
}

const cwd = mkdtempSync(join(temporaryRoot(), 'delivery-trace-'));
try {
  for (const file of ['DeliveryTrace.tla', 'DeliveryTrace.cfg', 'MockPool.tla', 'SendLifecycle.tla']) {
    copyFileSync(new URL('../../formal/tla/' + file, import.meta.url), join(cwd, file));
  }
  const script = ['authError', 'disconnect', 'authError', 'ok', 'sentinel'];
  const delivery = await capture(script, 0);
  replay(cwd, script, 0, delivery);
  const disconnects = Array(6).fill('disconnect');
  const cancelled = await capture(disconnects, disconnects.length);
  replay(cwd, disconnects, disconnects.length, cancelled);
  const renewal = delivery.findLast(([event]) => event === 'renew');
  assert.ok(renewal);
  renewal[0] = 'provision';
  replay(cwd, script, 0, delivery, true);
  console.log('TLC matched pooled OAuth redispatch and unlimited retry cancellation, and rejected a changed renewal.');
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
