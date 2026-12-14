import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import https from 'node:https';
import { mock as nodeMock } from 'node:test';
import { getMockFor } from '../../dist/nodemailer-mock.js';
import { MockOAuth2 } from '../../dist/lib/oauth2.js';
import { MockPool } from '../../dist/lib/pool.js';

// Conformance.lean supplies the input combinations and expected outcomes.
const cases = JSON.parse(readFileSync(0, 'utf8'));
const sizes = { fields: 36, checks: 24, retries: 30, races: 16, fixtures: 8, urls: 32, notifications: 8 };
for (const [group, count] of Object.entries(sizes)) {
  assert.equal(cases[group].length, count, 'Incomplete Lean cases for ' + group);
}

function holdSend(mock, transport, options) {
  let resume;
  mock.setUnmockedUsePlugins(true);
  transport.use('compile', (_mail, done) => { resume = done; });
  const pending = transport.sendMail(options);
  assert.equal(typeof resume, 'function');
  return () => { resume(); return pending; };
}

function overrides(mode, label, n) {
  return {
    messageId: '<' + label + '@test>',
    envelope: mode === 'legacy' ? label : { from: label + '@test', to: [label + '-to@test'] },
    accepted: [label + '-accepted'], rejected: [label + '-rejected'], pending: [label + '-pending'],
    response: label + '-response', ehlo: [label + '-ehlo'], rejectedErrors: [new Error(label)],
    envelopeTime: n, messageTime: n + 1, messageSize: n + 2, message: label + '-output',
  };
}

async function checkFields(test) {
  const { mode, held, saved, queued } = test;
  const { mock, createTransport } = getMockFor(undefined, {
    responseMode: mode, messageIdGenerator: () => '<base@test>', simulateDelivery: true, smtpCapabilities: ['DSN'],
  });
  const transport = createTransport({ streamTransport: true, buffer: true });
  const mail = { from: 'from@test', to: 'to@test', raw: 'Subject: fixture\r\n\r\nhello\r\n' };
  const sources = {
    base: {
      messageId: '<base@test>', response: mock.getSuccessResponse(), ehlo: ['DSN'],
      ...(mode === 'legacy'
        ? { envelope: 'envelope', accepted: ['accepted'], rejected: ['rejected'], pending: ['pending'] }
        : { envelope: { from: mail.from, to: [mail.to] }, accepted: [mail.to], rejected: [], pending: [] }),
    },
    rendered: { message: Buffer.from(mail.raw), messageSize: Buffer.byteLength(mail.raw) },
    saved: overrides(mode, 'saved', 100),
    queued: overrides(mode, 'queued', 200),
    missing: {},
  };
  sources.undefined = Object.fromEntries(Object.keys(sources.saved).map((key) => [key, undefined]));
  mock.queueResult({ info: sources[queued] });
  const resume = held ? holdSend(mock, transport, mail) : () => transport.sendMail(mail);
  if (held) mock.reset();
  mock.setSentMessageInfo(sources[saved]);
  const info = await resume();
  const expected = {};
  for (const [group, keys] of Object.entries({
    required: ['messageId', 'response', 'envelope', 'accepted', 'rejected', 'pending'],
    optional: ['rejectedErrors', 'envelopeTime', 'messageTime'],
    capabilities: ['ehlo'],
    output: ['message', 'messageSize'],
  })) {
    const source = sources[test[group]];
    for (const key of keys) {
      if (Object.hasOwn(source, key)) expected[key] = source[key];
    }
  }
  // Deep equality also distinguishes an absent property from an explicit undefined.
  assert.deepEqual(info, expected);
}

async function checkFailure({ mode, held, reservation, failed, expected }) {
  const { mock, createTransport } = getMockFor(undefined, { responseMode: mode });
  const transport = createTransport();
  const errors = [mock.getFailResponse(), new Error('fresh'), new Error('queued')];
  const reserve = () => {
    if (reservation === 'success') mock.queueResult({});
    if (reservation === 'error') mock.queueResult({ error: errors[2] });
  };
  if (held) reserve();
  const resume = held ? holdSend(mock, createTransport(), {}) : () => transport.sendMail({});
  mock.setShouldFailCheck(() => {
    mock.reset();
    mock.setFailResponse(errors[1]);
    mock.setShouldFailOnce();
    return failed;
  });
  const trace = [];
  async function record(send) {
    const error = await send().then(() => null, (reason) => errors.indexOf(reason));
    trace.push({ error, shouldFail: mock.isShouldFail(), once: mock.isShouldFailOnce() });
  }
  const send = () => transport.sendMail({});
  await record(send);
  if (!held) reserve();
  await record(resume);
  await record(send);
  await record(send);
  assert.deepEqual(trace, expected);
}

const credentials = (user) => ({ type: 'OAuth2', user });
const hit = (token) => token.accessToken === 'miss' ? null : token.accessToken;

async function checkRetry({ expires, action, code, expected }) {
  // Exercise the public retry path as well as the individual cache transitions.
  if (action === 'none') {
    const { mock, createTransport } = getMockFor(undefined, { simulateDelivery: true });
    const transport = createTransport({ auth: credentials('a') });
    let probes = 0;
    transport.set('oauth2_provision_cb', (_user, renew, done) => {
      if (!renew) probes++;
      done(null, 'same', expires ?? undefined);
    });
    mock.queueResult({ error: Object.assign(new Error('renew'), { code: 'EAUTH' }) });
    const retry = Object.assign(new Error('retry'), { code });
    mock.queueResult({ error: retry });
    await assert.rejects(transport.sendMail({}), (error) => error === retry);
    probes = 0;
    await transport.sendMail({});
    assert.equal(probes === 0, expected[0] !== null);
  }
  const auth = new MockOAuth2(() => {});
  let expiry = expires ?? undefined;
  let value = 'same';
  const provider = (_user, _renew, done) => done(null, value, expiry);
  const provision = (user) => auth.authorize(credentials(user), provider, true);
  const original = await provision('a');
  expiry = 2;
  if (action === 'reset' || action === 'resetReplace') auth.reset();
  if (action === 'replace' || action === 'resetReplace') await provision('a');
  if (action === 'other') await provision('b');
  if (code === 'EAUTH') auth.discardRejectedRenewal(original);
  value = 'miss';
  const actual = [];
  for (const user of ['a', 'b']) actual.push(hit(await auth.authorize(credentials(user), provider)));
  assert.deepEqual(actual, expected);
}

async function checkRace({ key, order, clear, probe, events, expected }) {
  const emitted = [];
  const auth = new MockOAuth2((token) => emitted.push(token.accessToken));
  const callbacks = [];
  const provider = (_user, _renew, done) => {
    if (callbacks.length < 2) callbacks.push(done);
    else done(null, 'miss', 2);
  };
  // Vary only one component of the cache identity at a time.
  const providers = [provider, key === 'provider' ? provider.bind(null) : provider];
  const request = (id) => auth.authorize({
    ...credentials('a'), clientId: key === 'clientId' ? String(id) : 'shared',
  }, providers[id]);
  const pending = [request(0), request(1)];
  assert.equal(callbacks.length, 2);
  for (const id of order) {
    callbacks[id](null, 'token-' + id, 2);
    assert.equal((await pending[id]).accessToken, 'token-' + id);
    if (clear && id === order[0]) auth.reset();
  }
  assert.deepEqual(emitted, events);
  assert.equal(hit(await request(probe)), expected);
}

async function checkFixture({ key, replace, original, target, requests, filename, bytes }) {
  const resolved = [];
  const { mock, createTransport } = getMockFor(undefined, {
    resolveRemoteAttachment: (attachment) => {
      resolved.push(attachment[key]);
      return resolved.length === 1 ? 'first bytes' : 'second bytes';
    },
  });
  mock.setUnmockedUsePlugins(true);
  const transport = createTransport({ jsonTransport: true });
  transport.use('stream', (mail, done) => {
    const edited = { [key]: target, filename: 'edited.txt' };
    if (replace) mail.data.attachments[0] = edited;
    else Object.assign(mail.data.attachments[0], edited);
    done();
  });
  const info = await transport.sendMail({ attachments: [{ [key]: original, filename: 'first.txt' }] });
  const [attachment] = JSON.parse(info.message).attachments;
  assert.deepEqual(resolved, requests);
  assert.equal(attachment.filename, filename);
  assert.equal(Buffer.from(attachment.content, 'base64').toString(), bytes);
}

async function checkUrl({ base, response, url }) {
  const mailer = getMockFor();
  mailer.mock.setTestAccount({ ...await mailer.createTestAccount(), web: base });
  for (const value of [response, Buffer.from(response)]) {
    assert.equal(mailer.getTestMessageUrl({ response: value }), url ?? false);
  }
}

async function checkNotifications({ steps, expected }) {
  const events = [];
  const pending = [];
  const pool = new MockPool({ maxConnections: 1 }, (event) => events.push(event));
  const scheduler = nodeMock.method(globalThis, 'queueMicrotask', (callback) => pending.push(callback));
  try {
    for (const step of steps) {
      if (step === 'reset') pool.reset();
      else if (step === 'close') pool.close();
      else await pool.run(async () => true);
    }
    assert.deepEqual(events, []);
    for (const callback of pending) callback();
    assert.deepEqual(events, expected);
  } finally {
    scheduler.mock.restore();
  }
}

async function run(group, compare) {
  for (const test of cases[group]) {
    try {
      await compare(test);
    } catch (error) {
      throw new Error(group + ' mismatch for ' + JSON.stringify(test), { cause: error });
    }
  }
}

try {
  nodeMock.method(https, 'request', () => assert.fail('Unexpected network request'));
  await run('fields', checkFields);
  await run('checks', checkFailure);
  await run('fixtures', checkFixture);
  await run('urls', checkUrl);
  await run('notifications', checkNotifications);
  nodeMock.method(Date, 'now', () => 1);
  await run('retries', checkRetry);
  await run('races', checkRace);
} finally {
  nodeMock.restoreAll();
}
console.log('Lean conformance passed', sizes);
