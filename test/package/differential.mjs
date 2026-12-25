import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import nodemailer from 'nodemailer';
import { getMockFor } from 'nodemailer-mock';

// Fix generated MIME fields at the source. Each run owns its streams, headers and attachment descriptors.
function message() {
  return {
    date: new Date('2026-01-02T03:04:05.000Z'),
    messageId: '<comparison@example.test>',
    baseBoundary: 'comparison',
    to: ['To <to@example.test>', 'other@example.test'],
    cc: 'copy@example.test',
    bcc: 'hidden@example.test',
    subject: 'Résumé',
    headers: { 'X-Fixture': 'sample' },
    text: 'A plain line\nAnd another ☃',
    html: '<p>And another ☃</p>',
    attachments: [
      { filename: 'binary.bin', content: Buffer.from([0, 1, 127, 128, 255]) },
      { filename: 'stream.txt', content: Readable.from([Buffer.from('one '), Buffer.from('two')]) },
    ],
  };
}

function sender(owner, options) {
  const transport = owner.createTransport({ ...options }, { from: 'Sender <from@example.test>', subject: 'default' });
  transport.use('compile', (mail, done) => {
    mail.data.subject += ' (compiled)';
    done();
  });
  transport.use('stream', (mail, done) => {
    mail.message.setHeader('X-Stream', 'processed');
    done();
  });
  return transport;
}

const modes = [
  { streamTransport: true, buffer: true, newline: 'windows' },
  { streamTransport: true, newline: 'unix' },
  { jsonTransport: true },
  { jsonTransport: true, skipEncoding: true },
];
for (const options of modes) {
  const mailer = getMockFor(nodemailer, { responseMode: 'realistic' });
  mailer.mock.setUnmockedUsePlugins(true);
  const real = sender(nodemailer, options);
  const fake = sender(mailer, options);
  const fixtures = [
    message,
    () => ({ ...message(), envelope: { from: 'bounce@example.test', to: ['actual@example.test'] } }),
  ];
  for (const fixture of fixtures) {
    const expected = await real.sendMail(fixture());
    const actual = await fake.sendMail(fixture());
    assert.deepEqual(actual.envelope, expected.envelope);
    assert.deepEqual(actual.accepted, expected.envelope.to);
    assert.equal(actual.messageId, expected.messageId);
    if (options.streamTransport && !options.buffer) {
      assert.ok(actual.message instanceof Readable);
      assert.deepEqual(await buffer(actual.message), await buffer(expected.message));
      assert.equal(actual.messageSize, undefined);
    } else {
      assert.deepEqual(actual.message, expected.message);
      assert.equal(actual.messageSize, options.skipEncoding ? undefined : Buffer.byteLength(expected.message));
    }
  }
  assert.deepEqual(mailer.mock.getSentMail().map(({ subject }) => subject), ['Résumé (compiled)', 'Résumé (compiled)']);
}

// Nodemailer 11 refuses malformed addresses that earlier versions repair. Match whichever peer is installed.
const outcome = async (sending) => {
  try {
    const { envelope, rejected = [], rejectedErrors = [] } = await sending;
    // Nodemailer uses false for a missing sender. The mock's typed envelope uses an empty string.
    return { envelope: { ...envelope, from: envelope.from || '' }, rejected, errors: rejectedErrors.map(({ message, code }) => ({ message, code })) };
  } catch ({ message, code, rejected }) {
    return { message, code, rejected };
  }
};
for (const addresses of [
  { to: ['valid@example.test', 'refused@example.test Name'] },
  { to: 'refused@example.test Name' },
  { to: 'Undisclosed recipients' },
  { to: 'Undisclosed recipients:;' },
  { from: 'first@example.test@example.org' },
  { to: { name: 'Name', address: 'two words@example.test' } },
]) {
  const mailer = getMockFor(nodemailer, { responseMode: 'realistic' });
  const send = (owner) => outcome(sender(owner, { streamTransport: true, buffer: true })
    .sendMail({ to: 'to@example.test', ...addresses }));
  const expected = await send(nodemailer);
  assert.deepEqual(await send(mailer), expected);
  assert.equal(mailer.mock.getSentMail().length, expected.code ? 0 : 1);
}

console.log('Packaged differential checks passed against Nodemailer offline MIME and JSON transports');
