# nodemailer-mock

[![npm version](https://img.shields.io/npm/v/nodemailer-mock)](https://www.npmjs.com/package/nodemailer-mock)
[![CI](https://github.com/0xdoublesharp/nodemailer-mock/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/0xdoublesharp/nodemailer-mock/actions/workflows/ci.yml?query=branch%3Amain)
[![Codecov coverage](https://codecov.io/gh/0xdoublesharp/nodemailer-mock/branch/main/graph/badge.svg)](https://app.codecov.io/github/0xdoublesharp/nodemailer-mock)
[![Monthly npm downloads](https://img.shields.io/npm/dm/nodemailer-mock)](https://www.npmjs.com/package/nodemailer-mock)
[![MIT license](https://img.shields.io/npm/l/nodemailer-mock)](https://github.com/0xdoublesharp/nodemailer-mock/blob/main/LICENSE)

Test code that sends email with [Nodemailer](https://www.npmjs.com/package/nodemailer).
Assert on recorded messages, simulate send failures, or render MIME and JSON
without delivering email.

[Changelog](https://github.com/0xdoublesharp/nodemailer-mock/blob/main/CHANGELOG.md) · [Contributing](https://github.com/0xdoublesharp/nodemailer-mock/blob/main/CONTRIBUTING.md) · [Formal verification](#formal-verification) · [Coverage report](https://0xdoublesharp.github.io/nodemailer-mock/coverage/)

Compatible with Nodemailer 6 through 11. The
[CI matrix](https://github.com/0xdoublesharp/nodemailer-mock/blob/main/.github/workflows/ci.yml)
tests Node.js 22 and 24. Use a Node.js version supported by your Nodemailer
release. For security fixes, use the latest patched release of Nodemailer's
current major. [Nodemailer security policy](https://github.com/nodemailer/nodemailer/security/policy)

## Install

If your application already depends on Nodemailer, add the mock as a development
dependency.

```sh
npm install -D nodemailer-mock
```

Nodemailer is a peer dependency. For a standalone test project, install both
packages.

```sh
npm install -D nodemailer nodemailer-mock
```

```sh
pnpm add -D nodemailer nodemailer-mock
```

```sh
yarn add -D nodemailer nodemailer-mock
```

| Nodemailer version | TypeScript declarations |
| --- | --- |
| 6 or 7 | Install `@types/nodemailer` for the same major. |
| 8 or 9 | Install `@types/nodemailer@8`. |
| 10 or 11 | Use the bundled declarations. Remove `@types/nodemailer` to avoid conflicts. |

## Quick start

Save this as `mail.test.cjs` and run `node --test mail.test.cjs` to check a
recorded message and simulate a failed send.

```javascript
const assert = require('node:assert/strict');
const { beforeEach, test } = require('node:test');
const mailer = require('nodemailer-mock');

const email = {
  from: 'sender@example.test',
  to: 'recipient@example.test',
  subject: 'Welcome',
};

beforeEach(() => mailer.mock.reset());

test('records the recipient', async () => {
  await mailer.createTransport().sendMail(email);

  const sent = mailer.mock.getSentMail();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'recipient@example.test');
});

test('leaves failed sends out of the history', async () => {
  const error = new Error('Mailbox unavailable');
  mailer.mock.setFailResponse(error);
  mailer.mock.setShouldFailOnce();

  await assert.rejects(mailer.createTransport().sendMail(email), error);
  assert.equal(mailer.mock.getSentMail().length, 0);
});
```

When your application imports Nodemailer, use the setup for [Jest](#example-using-jest),
[Mocha](#example-using-mocha), [Vitest](#example-using-vitest), or
[`node:test`](#example-using-nodetest).

## Module loading

Use `require('nodemailer-mock')` in CommonJS or
`import mailer from 'nodemailer-mock'` in ESM. These entry points share the
default mock in the same module cache. Reset it between tests. For independent
state, create a mock with `getMockFor()`.

```javascript
const { getMockFor } = require('nodemailer-mock');
const mailer = getMockFor();
```

Pass a Nodemailer module as the first argument to use it to create underlying
transports. The mock uses the installed Nodemailer peer by default.
The optional second argument configures results, message IDs, content handling,
and delivery simulation. Pass `undefined` as the first argument to use the
default dependency with custom options.

Save standalone examples that use `import` and top-level `await` as `.mjs` files.

## Mock API

Use `mailer.mock` to inspect recorded messages and configure outcomes.
Nodemailer's built-in message processing runs by default. To run plugins
registered with `transporter.use()`, call `mailer.mock.setUnmockedUsePlugins(true)`.

### `createTransport(transportOptions?, defaults?)`

Returns a mocked Nodemailer transporter. The first argument can be a transport
options object, a custom transport, or an SMTP URL. The mock supplies its own
send result type even when a custom transport is passed. The second argument
sets message defaults, which `sendMail()` options can override. A
`disableFileAccess` or `disableUrlAccess` restriction enabled in the transport
options, defaults, or message still applies during rendering, validation, and
`attachDataUrls` processing.

```javascript
const nodemailermock = require('nodemailer-mock');
const transport = nodemailermock.createTransport({}, {
  from: 'sender@example.test',
  subject: 'Default subject',
});
```

`sendMail()` supports callbacks and Promises. It records successful message
options in `mock.getSentMail()` without calling the underlying transport's
`send()`. Use the recorded options to assert on message fields.

`verify()` and `close()` are mocked by default. Use
`mock.setMockedVerify(false)` or `mock.setMockedClose(false)` to call the
underlying transport when available. Real verification can connect to the
configured mail server. An unmocked `close()` passes on its arguments, such as
`{ force: true }` for a pooled transport.

### Realistic results and queued outcomes

The default `MockSentMessageInfo` contains placeholders for `envelope`,
`accepted`, `rejected`, and `pending`. Its `envelope` is a string. To annotate
a default mock transporter, use `NodemailerMockTransporter` or
`Transporter<MockSentMessageInfo>`. A failed send rejects with an error or
passes it to the callback. Some failures also pass a result with the error in
`info.response`.

Create a separate mock with `responseMode: 'realistic'` to derive its envelope and
accepted recipients from the compiled message. The result uses the compiled
message ID unless `messageIdGenerator` or a result override supplies one.

```javascript
import nodemailer from 'nodemailer';
import { getMockFor } from 'nodemailer-mock';

const mailer = getMockFor(nodemailer, {
  responseMode: 'realistic',
  messageIdGenerator: () => '<test-message@example.test>',
});
const transport = mailer.createTransport();
const info = await transport.sendMail({
  from: 'sender@example.test',
  to: 'recipient@example.test',
  text: 'A deterministic test message',
});
console.log(info.envelope.to); // ['recipient@example.test']
console.log(info.messageId); // '<test-message@example.test>'
```

TypeScript infers `RealisticMockSentMessageInfo` for this configuration.

Use `setSentMessageInfo()` to configure result fields for successful sends. Use
`queueResult()` to simulate individual failures or successes, including partial
recipient acceptance:

```javascript
mailer.mock.setSentMessageInfo({ response: '250 simulated success' });
mailer.mock.queueResult({ error: new Error('Simulated temporary failure') });
mailer.mock.queueResult({ info: {
  accepted: ['accepted@example.test'],
  rejected: ['rejected@example.test'],
} });
```

Each send reserves its queued outcome when it starts, before asynchronous
plugins run. A queued outcome bypasses the failure check and flags for that
attempt. A retry with no queued outcome can still consume a one-time failure
during the same send. `verify()` checks the flags and leaves the queue intact.

For a successful send, queued fields take precedence over
`setSentMessageInfo()`, which takes precedence over the defaults. Compilation,
rendering, and delivery simulation can still fail. `reset()` clears the queue
and overrides and keeps the factory options.

For required result fields such as `accepted` and `messageId`, an override of
`undefined` leaves the previous value in place. To clear optional metadata for
one send, use a queued override such as `{ info: { messageTime: undefined } }`.

### Invalid addresses

Nodemailer 11 refuses malformed addresses that earlier versions repaired, such as
`jane@example.test Jane`. The mock follows the Nodemailer version you install. See
the [Nodemailer 11 upgrade guide](https://nodemailer.com/guides/upgrading-to-v11)
for the address rules.

With Nodemailer 11, a send fails with `EENVELOPE` when the sender is invalid or
none of the recipients is valid. The mock doesn't record the message. The send
uses up its queued outcome, but a one-time failure stays set for the next send.

If some recipients are valid, the send succeeds and lists the refused ones in
`info.rejected` and `info.rejectedErrors`. In the default response mode,
`info.rejected` also contains its `'rejected'` placeholder. Errors you configure
are returned unchanged, without the refused recipients.

### Offline test accounts

`createTestAccount()` returns a deterministic account with reserved `.test`
endpoints. It supports Promises and asynchronous callbacks. You can pass
Nodemailer's optional API URL argument, which the offline mock ignores.
`mock.setTestAccount(account)` changes the account for that mock until reset.

`getTestMessageUrl(info)` reads Ethereal's trailing `STATUS` and `MSGID` response
fields and builds a URL using the account's `web` address. It returns `false`
for ordinary mock responses. Use the generated URL to test preview-link
handling without a hosted preview or inbox.

```javascript
import { getMockFor } from 'nodemailer-mock';

const mailer = getMockFor();
const account = await mailer.createTestAccount();
mailer.mock.setTestAccount({ ...account, web: 'https://preview.example.test' });
mailer.mock.setSentMessageInfo({ response: '250 OK [STATUS=sent MSGID=test-123]' });
const info = await mailer.createTransport().sendMail({ text: 'Preview test' });
console.log(mailer.getTestMessageUrl(info));
// https://preview.example.test/message/test-123
```

### Message output and content validation

Use Nodemailer's offline transports to inspect `info.message`.

| Transport options | Output |
| --- | --- |
| `streamTransport: true` | MIME as a Readable, or a Buffer with `buffer: true`. |
| `jsonTransport: true` | JSON as a string, or a normalized object with `skipEncoding: true`. |

The mock reports `messageSize` in bytes for buffered MIME and JSON strings.
MIME includes raw content, attachments, and any enabled stream plugins and DKIM
signing. Use MIME to check stream transforms or DKIM signatures. To supply
simulated SMTP metadata such as `rejectedErrors`, `ehlo`, `envelopeTime`, or
`messageTime`, use `setSentMessageInfo()` or `queueResult()`.

```javascript
import { getMockFor } from 'nodemailer-mock';

const mailer = getMockFor(undefined, {
  responseMode: 'realistic',
  validateContent: true,
});
const transport = mailer.createTransport({ streamTransport: true, buffer: true });
const info = await transport.sendMail({
  from: 'sender@example.test', to: 'recipient@example.test', text: 'MIME test',
});
console.log(info.message.toString('utf8'));
```

When rendering or validating a message, the mock substitutes empty content
for HTTP(S) attachment URLs supplied as `href` or `path`. The rendered attachment
uses the supplied filename and content type when present. Without a filename, it
uses the last segment of the URL path as written. `mock.getSentMail()` retains
the original attachment options, including their URLs.

To render fixture content, configure `resolveRemoteAttachment` on the mock
factory. It receives the attachment options and returns a string or Buffer,
directly or through a Promise. Strings are treated as UTF-8 fixture bytes.
During JSON rendering, a stream plugin can change the filename or content ID
on the same attachment object and reuse the resolved bytes. Changing the URL
or replacing the object calls the resolver again. A thrown error or rejected
Promise fails the send, even when the rejection reason is `null` or `undefined`.

```javascript
import { getMockFor } from 'nodemailer-mock';

const mailer = getMockFor(undefined, {
  resolveRemoteAttachment: (attachment) => Buffer.from(`Fixture for ${attachment.filename}`),
});
const transport = mailer.createTransport({ jsonTransport: true });
await transport.sendMail({
  to: 'recipient@example.test',
  attachments: [{ filename: 'report.pdf', href: 'https://example.test/report.pdf' }],
});
console.log(mailer.mock.getSentMail()[0].attachments[0].href);
// https://example.test/report.pdf
```

Set factory option `allowRemoteAttachments: true` to let Nodemailer fetch real
attachment content during rendering. This bypasses `resolveRemoteAttachment`.

With `validateContent: true`, the mock reads the content before reporting
success. This catches missing files, blocked access, and failing content
streams. Without a rendering transport, it counts the MIME bytes in
`info.messageSize` and discards the output as it reads. For unbuffered
MIME output, validation reads the original stream once, then returns a new
Readable. Without validation, a send can resolve before a stream error occurs,
so consume the returned stream and handle its errors.

During rendering and validation, `disableUrlAccess` rejects URL attachments
even when substitution is enabled. Remote attachment substitution covers
entries in `attachments`. URL-backed bodies, raw messages, and user plugins
can still fetch external content. Ordinary sends without output, validation, or
`attachDataUrls` record message options without reading content.

### Delivery simulation

Set `simulateDelivery: true` on the mock factory to exercise pool scheduling,
OAuth2, and SMTP result handling offline. Use local fixtures in any callbacks
you supply.

- With transport option `pool: true`, sends use a FIFO scheduler with
  `maxConnections`, `maxMessages`, `rateLimit`, and `rateDelta`. `isIdle()` reports
  immediate capacity. The transporter schedules an `idle` event at creation
  and when capacity returns. It emits the event only if the pool still has
  capacity when the callback runs. Rate limits use shared windows starting at dispatch.
- For pooled transports, `close()` rejects queued and future sends with
  `EPOOLCLOSED`, lets active sends finish, and emits `clear` after they drain.
  `idleTimeout` clears retained logical connections after the specified number
  of milliseconds and defaults to `0` (disabled). `maxMessages` retires each
  logical connection after that many successful sends.
- A queued error with `code: 'ECONNECTION'` and `command: 'CONN'` marks an explicit
  disconnect before sending. The pool retries using the next queued outcome, up
  to `maxRequeues`, which defaults to `5`. Set `0` to disable retries or `-1`
  for unlimited retries.
- OAuth2 calls the provider registered with `set('oauth2_provision_cb', callback)`
  or `auth.provisionCallback`. Expiring tokens are cached by credentials and
  provider. Token generation emits `token`. A selected `EAUTH` error triggers
  one renewal per delivery attempt with `renew: true`. After renewal, the mock
  takes the next queued outcome or falls back to the failure settings. A second
  `EAUTH` fails the attempt and removes that renewal from the cache. Other
  failures leave the renewed token available until it expires. Refresh-token
  and service-account configurations without a provider generate deterministic
  offline tokens.
- Per-message authentication applies to non-pooled transports. Pooled transports
  use their configured authentication. `smtpCapabilities` supplies simulated
  `info.ehlo` values. REQUIRETLS requests fail with `ETLS` unless the transport
  has `secure: true` and capabilities include `REQUIRETLS`. Use the recorded
  message to assert on DSN options.
- Successful result overrides with no accepted recipients and at least one
  rejected recipient fail with `EENVELOPE`. Partial acceptance still succeeds.

```javascript
import { getMockFor } from 'nodemailer-mock';

const mailer = getMockFor(undefined, {
  responseMode: 'realistic', simulateDelivery: true, smtpCapabilities: ['DSN'],
});
const transport = mailer.createTransport({ pool: true, maxConnections: 2 });
await transport.sendMail({ from: 'sender@example.test', to: 'recipient@example.test' });
transport.close();
```

`mock.reset()` cancels simulated pool timers, rejects waiting sends with
`ERESET`, reopens retained pools, and clears token caches. In-flight sends can
still settle for their callers. Reset keeps those sends from consuming new
queued outcomes or causing token or capacity events after the reset. Simulated
pools calculate `isIdle()` from capacity, independently of manual idle controls.

### `NodemailerMock.mock` functions

#### Inspect calls and reset state

| Function | Behavior |
| --- | --- |
| `getSentMail()` | Returns successful message options since the last reset, including applied defaults and plugin changes. |
| `getTransporters()` | Returns the registered transporters, including those retained across resets. |
| `getCloseCallCount()` | Counts calls to `close()` across the mock's transporters since the last reset. |
| `reset(options?)` | Clears send history, the aggregate close count, results, failure settings, account overrides, and pending idle timers. It restores mocked verification and close, the default responses, and disabled user plugins. |

By default, `reset()` retains registered transporters, their listeners and
plugins, per-transporter close counts, and manual idle states. Sends already
underway can still settle for their callers. Only sends started after the reset
can add to the new history.

Use `reset({ clearTransporters: true })` to drop the transporter registry, remove
those transporters' event listeners, and clear their close counts and manual
idle states. Any transporter you still hold remains reusable with its
registered plugins. This cleanup leaves underlying transports open.

#### Set failures and responses

| Function | Behavior |
| --- | --- |
| `setShouldFailOnce()` | Fails the next eligible mocked send or verification. Pass `false` to clear both failure flags. |
| `setShouldFail(isFail)` | Sets the failure flag for mocked sends and verification. Pass `false` to clear both failure flags. |
| `isShouldFailOnce()`, `isShouldFail()` | Read the one-time flag and the shared failure flag, respectively. Setting a one-time failure also sets the shared flag until the failure is consumed or cleared. |
| `setShouldFailCheck(check)`, `getShouldFailCheck()` | Set or read the per-message failure check. Pass `null` to clear it. |
| `setFailResponse(error)`, `getFailResponse()` | Set or read the error used by the failure flags and by a check that returns `true`. Reset creates a fresh default `Error`. |
| `setSuccessResponse(response)`, `getSuccessResponse()` | Set or read the default successful `info.response`. |
| `setSentMessageInfo(info)` | Sets partial fields for successful results. The envelope type follows the factory's response mode. |
| `queueResult({ error })`, `queueResult({ info })` | Queues a failure or partial success result. Pass `{}` to queue a success with the configured defaults. |
| `setTestAccount(account)` | Sets the account returned by `createTestAccount()` until reset. |

A failure check receives Nodemailer's `MailMessage`. Inspect fields such as
`mail.data.to` and return `true` to fail the send, or `false` to let the failure
flags apply. The mock evaluates the check before the flags and preserves any
one-time failure when the check fails. Verification uses the flags alone.
Thrown `Error` objects are returned unchanged. Other thrown values become the
`cause` of an `Error`. The exported type is `CheckMailMessageOrNull`.

#### Control transport behavior

| Function | Behavior |
| --- | --- |
| `setMockedVerify(isMocked)`, `isMockedVerify()` | Set or read whether `verify()` is mocked. The default is `true`. |
| `setMockedClose(isMocked)`, `isMockedClose()` | Set or read whether `close()` is mocked. The default is `true`. |
| `setIsIdle(isIdle)` | Sets the manual idle state on currently registered transporters. Passing `true` also emits their `idle` events. |
| `scheduleIsIdle(isIdle, timeout)` | Applies `setIsIdle()` after `timeout` milliseconds to transporters registered when the timer fires. |
| `setUnmockedUsePlugins(enabled)`, `isUnmockedUsePlugins()` | Set or read whether registered user plugins run. The mock checks the flag as each plugin runs. |

### `NodemailerMockTransporter.mock` functions

| Function | Behavior |
| --- | --- |
| `getPlugins()` | Returns registered plugins as arrays keyed by step. |
| `getCloseCallCount()` | Counts this transporter's `close()` calls. Use `reset({ clearTransporters: true })` to reset the count. |
| `setIdle(isIdle)` | Sets this transporter's manual idle state. Passing `true` emits an `idle` event. Simulated pools report capacity through `isIdle()`. |

## Usage

Omit the callback from `sendMail()` or `verify()` to get a Promise. The
[quick start](#quick-start) uses `await`. For code that uses callbacks, pass an
error-first callback as shown below. A successful `verify()` returns `true`.

```javascript
const mailer = require('nodemailer-mock');
const transport = mailer.createTransport();
const email = {
  from: 'sender@example.test',
  to: 'recipient@example.test',
  subject: 'Test message',
  text: 'Hello from a test',
};

transport.sendMail(email, (error, info) => {
  if (error) {
    console.error(error);
    return;
  }

  console.log(info.messageId);
});

transport.verify((error, ready) => {
  if (error) {
    console.error(error);
    return;
  }

  console.log(ready); // true
});
```

## Formal verification

What happens if a test calls `mock.reset()` while a send is waiting for a
plugin? That send can finish, but it can't add a message to the new history
or use up a new one-time failure.

TLA+ explores how sends, retries, and resets can overlap. Lean proves rules
for result overrides, attachment handling, token reuse, pool limits, and test
message URLs. The proofs apply to the models. Conformance tests compare the
built library with predictions from Lean and replay observed events in TLA+.
One replay follows a single send through two token renewals and a pool retry,
then checks that the next queued result is still available.

From a source checkout, run `pnpm run formal:conformance` to compare the
library with Lean and replay the TLA+ traces. Run `pnpm run formal` to
include all four TLC model checks. The
[formal verification guide](https://github.com/0xdoublesharp/nodemailer-mock/blob/main/formal/README.md)
explains the prerequisites, scenarios, and limits of each check.

Run `pnpm run test:package` to compare the packaged mock with Nodemailer's
offline transports. The tests compare MIME bytes, JSON, envelopes, message IDs,
and refused addresses. CI repeats them across supported Nodemailer versions.

## Example tests

In an application test, replace `nodemailer` before loading the code that imports
it. The Jest, Mocha, and `node:test` examples use the CommonJS application module
below. The Vitest example supplies its own ESM module.

```javascript
// ./my-module.js
const nodemailer = require('nodemailer');

exports.sendEmail = async () => {
  const transport = nodemailer.createTransport();
  return transport.sendMail({
    from: 'sender@example.test',
    to: 'recipient@example.test',
    subject: 'Test message',
    text: 'Hello from a test',
  });
};
```

### Example using Jest

In a CommonJS [Jest](https://www.npmjs.com/package/jest) project, load
`nodemailer-mock` first so it can load its Nodemailer dependency. Register
the replacement with `jest.doMock()`, then load the application. Run this
example with `npx jest --runTestsByPath __tests__/my-test.js`.

```javascript
// ./__tests__/my-test.js
const { getMockFor } = require('nodemailer-mock');
const mailer = getMockFor();
const { mock } = mailer;

jest.doMock('nodemailer', () => mailer);
const { sendEmail } = require('../my-module');

beforeEach(() => mock.reset());

test('Sends an email using mocked Nodemailer', async () => {
  await sendEmail();
  expect(mock.getSentMail()).toHaveLength(1);
  expect(mock.getSentMail()[0].to).toBe('recipient@example.test');
});
```

Use the same setup when Jest is configured to transform TypeScript to CommonJS.
`getMockFor()` provides the types for the mock helpers.

```typescript
// ./__tests__/my-test.ts
import { beforeEach, expect, jest, test } from '@jest/globals';
import { getMockFor } from 'nodemailer-mock';

const mailer = getMockFor();
const { mock } = mailer;

jest.doMock('nodemailer', () => mailer);
const { sendEmail } = require('../my-module');

beforeEach(() => mock.reset());

test('Sends an email using mocked Nodemailer and TypeScript', async () => {
  await sendEmail();
  expect(mock.getSentMail()).toHaveLength(1);
  expect(mock.getSentMail()[0].to).toBe('recipient@example.test');
});
```

### Example using Mocha

This [Mocha](https://www.npmjs.com/package/mocha) example uses Node's internal
CommonJS loader hook to intercept `require('nodemailer')` for the suite. Restore
the loader and clear the application module's cache in teardown. Run it with
`npx mocha test/my-test.js`.

```javascript
// ./test/my-test.js
const assert = require('node:assert/strict');
const Module = require('node:module');
const { getMockFor } = require('nodemailer-mock');
const mailer = getMockFor();
const originalLoad = Module._load;
const applicationPath = require.resolve('../my-module');
let app;

describe('Tests that send email', () => {
  before(() => {
    Module._load = function (request, parent, isMain) {
      if (request === 'nodemailer') return mailer;
      return originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[applicationPath];
    app = require(applicationPath);
  });

  beforeEach(() => mailer.mock.reset());

  after(() => {
    Module._load = originalLoad;
    delete require.cache[applicationPath];
    mailer.mock.reset();
  });

  it('records a successful email', async () => {
    await app.sendEmail();
    const sentMail = mailer.mock.getSentMail();
    assert.equal(sentMail.length, 1);
    assert.equal(sentMail[0].to, 'recipient@example.test');
  });

  it('rejects a failed email without recording it', async () => {
    const error = new Error('My custom error');
    mailer.mock.setShouldFailOnce();
    mailer.mock.setFailResponse(error);
    await assert.rejects(app.sendEmail(), (received) => received === error);
    assert.equal(mailer.mock.getSentMail().length, 0);
  });
});
```

### Example using Vitest

Create an ESM application module that imports Nodemailer.

```javascript
// ./mailer-test.mjs
import nodemailer from 'nodemailer';

export function sendEmail() {
  return nodemailer.createTransport().sendMail({
    from: 'sender@example.test',
    to: 'recipient@example.test',
    subject: 'Welcome',
  });
}
```

In the [Vitest](https://www.npmjs.com/package/vitest) test, register the mock
with `vi.mock()` before loading the application module. Run the example with
`npx vitest run test/vitest-example-javascript.test.mjs`.

```javascript
// ./test/vitest-example-javascript.test.mjs
import { beforeEach, expect, test, vi } from 'vitest';
import { mock } from 'nodemailer-mock';

vi.mock('nodemailer', () => import('nodemailer-mock'));
const { sendEmail } = await import('../mailer-test.mjs');

beforeEach(() => mock.reset());

test('records an email sent by the application', async () => {
  await sendEmail();

  const sent = mock.getSentMail();
  expect(sent).toHaveLength(1);
  expect(sent[0].to).toBe('recipient@example.test');
});
```

### Example using node:test

Use a current release of Node.js 22 or 24. Save this example for the
[`node:test` runner](https://nodejs.org/api/test.html) as `test/my-test.mjs` and run
`node --experimental-test-module-mocks --test test/my-test.mjs`.
The example registers both CommonJS and ESM entry points.

```javascript
import { describe, it, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const nodemailermock = await import("nodemailer-mock");
const namedExports = Object.fromEntries(
  Object.entries(nodemailermock).filter(
    ([name]) => !["default", "__esModule", "module.exports"].includes(name),
  ),
);
const moduleMockOptions = Number.parseInt(process.versions.node, 10) >= 24
  ? { exports: { ...namedExports, default: { ...namedExports } } }
  : { namedExports, defaultExport: { ...namedExports } };

// CommonJS and ESM can resolve to different entry points. Mock each one.
const require = createRequire(import.meta.url);
const entries = [
  import.meta.resolve("nodemailer"),
  pathToFileURL(require.resolve("nodemailer")).href,
];
for (const entry of new Set(entries)) {
  mock.module(entry, moduleMockOptions);
}

const myModule = await import("../my-module.js");

describe("Tests that send email", () => {
  beforeEach(() => {
    nodemailermock.mock.reset();
  });

  it("should send an email using nodemailer-mock", async () => {
    await myModule.sendEmail();

    const sentEmails = nodemailermock.mock.getSentMail();
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, "recipient@example.test");
  });
});
```

### Run the repository examples

From the [source checkout](https://github.com/0xdoublesharp/nodemailer-mock/tree/main/examples),
run `pnpm install --frozen-lockfile`, then `pnpm run examples`. To run a single
suite, use `pnpm run example:jest`, `pnpm run example:mocha`,
`pnpm run example:vitest`, or `pnpm run example:node-test`.
