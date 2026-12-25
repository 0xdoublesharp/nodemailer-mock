import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { mock as nodeMock } from 'node:test';
import * as fc from 'fast-check';
import { getMockFor } from '../../dist/nodemailer-mock.js';

const seed = Number(process.env.FC_SEED ?? 20261214);
const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
assert.ok(Number.isInteger(seed) && seed >= -2147483648 && seed <= 2147483647, 'FC_SEED must be a signed 32-bit integer');
assert.ok(Number.isSafeInteger(numRuns) && numRuns > 0, 'FC_NUM_RUNS must be a positive integer');

async function check(name, property) {
  console.log('Checking', name, { seed, numRuns });
  await fc.assert(property, { seed, numRuns });
}

const operations = fc.array(fc.constantFrom(
  'queueSuccess', 'queueError', 'queueDefault', 'override', 'once', 'always', 'clear', 'check', 'reset',
  'verify', 'send', 'send',
), { minLength: 1, maxLength: 40 });

await check('outcome precedence, flags and history', fc.asyncProperty(operations, async (steps) => {
  const mailer = getMockFor();
  const { mock } = mailer;
  const transport = mailer.createTransport();
  const initial = () => ({ queue: [], history: [], flag: 'off', check: false, response: 'nodemailer-mock success' });
  let model = initial();
  let id = 0;
  let checks = 0;
  let expectedChecks = 0;
  async function deliver(verify) {
    // Verification only uses the failure flags. A queued success can have no overrides.
    const reserved = verify ? undefined : model.queue.shift();
    const checked = !verify && !reserved && model.check;
    if (checked) expectedChecks++;
    const flagged = !reserved && !checked && model.flag !== 'off';
    const error = checked || flagged ? mock.getFailResponse() : reserved?.error;
    if (flagged && model.flag === 'once') model.flag = 'off';
    const subject = 'send-' + id++;
    const pending = verify ? transport.verify() : transport.sendMail({ subject });
    if (error) await assert.rejects(pending, (actual) => actual === error);
    else if (verify) assert.equal(await pending, true);
    else {
      assert.equal((await pending).response, reserved?.response ?? model.response);
      model.history.push(subject);
    }
  }
  function assertState() {
    assert.equal(mock.isShouldFail(), model.flag !== 'off');
    assert.equal(mock.isShouldFailOnce(), model.flag === 'once');
    assert.equal(checks, expectedChecks);
    assert.deepEqual(mock.getSentMail().map((mail) => mail.subject), model.history);
  }

  for (const step of steps) {
    const label = step + id++;
    switch (step) {
      case 'queueSuccess':
        mock.queueResult({ info: { response: label } });
        model.queue.push({ response: label });
        break;
      case 'queueError': {
        const error = new Error(label);
        mock.queueResult({ error });
        model.queue.push({ error });
        break;
      }
      case 'queueDefault':
        mock.queueResult({});
        model.queue.push({});
        break;
      case 'override':
        mock.setSentMessageInfo({ response: label });
        model.response = label;
        break;
      case 'once':
        mock.setShouldFailOnce();
        model.flag = 'once';
        break;
      case 'always':
      case 'clear':
        mock.setShouldFailOnce(false);
        mock.setShouldFail(step === 'always');
        model.flag = step === 'always' ? 'always' : 'off';
        break;
      case 'check':
        model.check = !model.check;
        mock.setShouldFailCheck(model.check ? () => { checks++; return true; } : null);
        break;
      case 'reset':
        mock.reset();
        model = initial();
        break;
      default:
        await deliver(step === 'verify');
    }
    assertState();
  }
  // Expose leftover outcomes and a previously masked fail-once even for traces ending with configuration.
  const remaining = model.queue.length + 2;
  for (let i = 0; i < remaining; i++) await deliver(false);
  assertState();
}));

const batch = fc.array(fc.record({ callback: fc.boolean(), reject: fc.boolean(), order: fc.nat(100) }),
  { minLength: 1, maxLength: 5 });
await check('completion order across reset', fc.asyncProperty(
  fc.constantFrom('compile', 'stream'), batch, batch, async (stage, before, after) => {
    const mailer = getMockFor();
    const { mock } = mailer;
    const transport = mailer.createTransport();
    const gates = new Map();
    transport.use(stage, (mail, done) => gates.set(mail.data.subject, done));

    function start(items, stale) {
      mock.setUnmockedUsePlugins(true);
      const group = items.map(({ callback, reject, order }, i) => {
        const subject = (stale ? 'old-' : 'new-') + i;
        // One unreserved old send must also ignore the new failure settings and overrides.
        const reserved = !stale || i !== items.length - 1;
        const error = reserved && reject ? new Error(subject) : undefined;
        if (reserved) mock.queueResult(error ? { error } : { info: { response: subject } });
        return { subject, callback, order, stale, error, response: reserved ? subject : 'nodemailer-mock success' };
      });
      return group.map((job) => {
        const data = { subject: job.subject };
        const pending = job.callback
          ? new Promise((resolve, reject) => transport.sendMail(data, (err, info) => err ? reject(err) : resolve(info)))
          : transport.sendMail(data);
        assert.ok(gates.has(job.subject));
        return { ...job, pending };
      });
    }
    const old = start(before, true);
    mock.reset();
    mock.setShouldFailOnce();
    mock.setSentMessageInfo({ response: 'persistent' });
    const current = start(after, false);
    mock.queueResult({ info: { response: 'next' } });
    const history = [];
    for (const job of [...old, ...current].sort((a, b) => a.order - b.order)) {
      gates.get(job.subject)();
      if (job.error) await assert.rejects(job.pending, (error) => error === job.error);
      else {
        assert.equal((await job.pending).response, job.response);
        if (!job.stale) history.push(job.subject);
      }
      assert.deepEqual(mock.getSentMail().map((mail) => mail.subject), history);
      assert.ok(mock.isShouldFailOnce());
    }
    mock.setUnmockedUsePlugins(false);
    assert.equal((await transport.sendMail({})).response, 'next');
    await assert.rejects(transport.sendMail({}), (error) => error === mock.getFailResponse());
    assert.equal((await transport.sendMail({})).response, 'persistent');
  },
));

const policy = fc.oneof(fc.constant([false, false, false]), fc.tuple(fc.boolean(), fc.boolean(), fc.boolean()));
const remote = fc.record({
  key: fc.constantFrom('href', 'path'),
  scheme: fc.constantFrom('http', 'https', 'HTTPS'),
  prefix: fc.constantFrom('', ' ', '\t', '\u00a0', '\ufeff'),
  bytes: fc.uint8Array({ maxLength: 128 }),
});
const unexpected = () => assert.fail('Remote attachment caused an HTTP request');
nodeMock.method(http, 'request', unexpected);
nodeMock.method(https, 'request', unexpected);
try {
  await check('attachment restrictions and fixture bytes', fc.asyncProperty(
    policy, fc.array(remote, { minLength: 1, maxLength: 4 }), async ([transport, defaults, message], entries) => {
      const attachments = entries.map(({ key, scheme, prefix }, i) =>
        Object.freeze({ [key]: prefix + scheme + '://example.test/' + i + '.bin?download=1' }));
      const calls = [];
      const mailer = getMockFor(undefined, {
        resolveRemoteAttachment: (attachment) => {
          calls.push(attachment);
          return Buffer.from(entries[calls.length - 1].bytes);
        },
      });
      const sender = mailer.createTransport({ jsonTransport: true, disableUrlAccess: transport },
        { disableUrlAccess: defaults });
      const pending = sender.sendMail({ attachments, disableUrlAccess: message });
      if (transport || defaults || message) {
        await assert.rejects(pending, { code: 'EURLACCESS' });
        assert.deepEqual(calls, []);
        assert.deepEqual(mailer.mock.getSentMail(), []);
      } else {
        const result = JSON.parse((await pending).message).attachments;
        assert.deepEqual(calls, attachments);
        assert.deepEqual(mailer.mock.getSentMail()[0].attachments, attachments);
        assert.deepEqual(result.map(({ filename }) => filename), entries.map((_, i) => i + '.bin'));
        assert.deepEqual(result.map(({ content }) => Buffer.from(content, 'base64')),
          entries.map(({ bytes }) => Buffer.from(bytes)));
      }
    },
  ));
} finally {
  nodeMock.restoreAll();
}
