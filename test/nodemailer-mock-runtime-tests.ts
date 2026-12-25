import { strict as assert } from 'node:assert';
import { mock as nodeMock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import * as nodemailer from 'nodemailer';
import MailMessage from 'nodemailer/lib/mailer/mail-message';
import { getMockFor, MockSentMessageInfo, MockSmtpError, NodemailerMockTransport } from '../src/nodemailer-mock';
import { messages } from '../src/lib/messages';

describe('runtime isolation and response simulation', () => {
  for (const simulation of [false, true]) {
    it(`supports legacy transport constructor handlers with simulation ${simulation}`, async () => {
      const instance = getMockFor();
      const sent: unknown[] = [];
      let closes = 0;
      const transport = new NodemailerMockTransport(instance, {
        beginSend: () => ({ generation: 0 }),
        createInfo: () => messages.info(),
        configureInfo: (info) => info,
        failureInfo: (info) => info,
        addSentMail: (mail) => { sent.push(mail); },
        incrementCloseCallCount: () => { closes++; },
      }, simulation ? { pool: true } : undefined, undefined, simulation ? { simulateDelivery: true } : undefined);
      if (simulation) {
        instance.mock.setFailResponse(Object.assign(new Error('disconnected'), { code: 'ECONNECTION', command: 'CONN' }));
        instance.mock.setShouldFailOnce(true);
      }
      const email = { data: { subject: 'direct transport' } } as MailMessage<MockSentMessageInfo>;
      const info = await new Promise<MockSentMessageInfo>((resolve, reject) => {
        transport.send(email, (error, result) => error ? reject(error) : resolve(result));
      });
      assert.equal(info.response, messages.success_response);
      assert.deepEqual(sent, [email.data]);
      assert.equal(await transport.verify(), true);
      transport.close();
      assert.equal(closes, 1);
    });

    it(`isolates frozen custom transport results with simulation ${simulation}`, async () => {
      const instance = getMockFor();
      const base = Object.freeze(messages.info());
      const transport = new NodemailerMockTransport(instance, {
        beginSend: () => ({ generation: 0 }),
        createInfo: () => base,
        configureInfo: (info) => info,
        failureInfo: () => base,
        addSentMail: () => {},
        incrementCloseCallCount: () => {},
      }, {}, undefined, { simulateDelivery: simulation });
      const send = () => new Promise<[Error | null, MockSentMessageInfo]>((resolve) =>
        transport.send({ data: {} } as MailMessage<MockSentMessageInfo>, (error, info) => resolve([error, info])));
      const [error, result] = await send();
      assert.equal(error, null);
      assert.notEqual(result, base);
      assert.deepEqual(result.ehlo, simulation ? [] : undefined);
      instance.mock.setShouldFailOnce();
      const [failure, failed] = await send();
      assert.equal(failure, instance.mock.getFailResponse());
      assert.equal(failed.response, failure);
      assert.equal(base.response, messages.success_response);
    });
  }

  it('isolates default errors across instances, public defaults, and reset', () => {
    const first = getMockFor();
    const second = getMockFor();
    const original = first.mock.getFailResponse();
    Object.assign(original, { message: 'changed', code: 'X', cause: 'changed' });
    assert.equal(second.mock.getFailResponse().message, 'nodemailer-mock failure');
    first.mock.reset();
    assert.notEqual(first.mock.getFailResponse(), original);
    assert.equal(first.mock.getFailResponse().message, 'nodemailer-mock failure');
    assert.equal('code' in first.mock.getFailResponse(), false);
    assert.equal('cause' in first.mock.getFailResponse(), false);
    const saved = messages.fail_response.message;
    try {
      messages.fail_response.message = 'public mutation';
      assert.equal(getMockFor().mock.getFailResponse().message, 'nodemailer-mock failure');
    } finally { messages.fail_response.message = saved; }
  });

  it('preserves a supplied failure identity until reset', async () => {
    const instance = getMockFor();
    const error = new Error('custom');
    instance.mock.setFailResponse(error);
    instance.mock.setShouldFail(true);
    await assert.rejects(instance.createTransport().sendMail({}), (actual) => actual === error);
    instance.mock.reset();
    assert.notEqual(instance.mock.getFailResponse(), error);
  });

  it('preserves errors from a different JavaScript realm for both promises and callbacks', async () => {
    const instance = getMockFor();
    const transport = instance.createTransport();
    const failure = runInNewContext('new Error("from another realm")');
    instance.mock.queueResult({ error: failure });
    await assert.rejects(transport.sendMail({}), (error) => error === failure);
    instance.mock.setShouldFailCheck(() => { throw failure; });
    const [error, info] = await new Promise<[Error | null, MockSentMessageInfo]>((resolve) =>
      transport.sendMail({}, (error, info) => resolve([error, info])));
    assert.equal(error, failure);
    assert.equal(info.response, failure);
    assert.deepEqual(instance.mock.getSentMail(), []);
  });

  for (const fail of [false, true]) {
    it(`leaves a new one-shot failure intact when a check resets the mock and returns ${fail}`, async () => {
      const instance = getMockFor();
      const transport = instance.createTransport();
      const original = instance.mock.getFailResponse();
      instance.mock.setShouldFailCheck(() => {
        instance.mock.reset();
        instance.mock.setShouldFailOnce();
        return fail;
      });
      const pending = transport.sendMail({});
      if (fail) await assert.rejects(pending, (error) => error === original);
      else await pending;
      assert.equal(instance.mock.isShouldFailOnce(), true);
      await assert.rejects(transport.sendMail({}), (error) => error === instance.mock.getFailResponse());
      assert.deepEqual(instance.mock.getSentMail(), []);
    });
  }

  for (const step of ['compile', 'stream']) {
    for (const callback of [false, true]) {
      it(`fences reset across delayed ${step} plugins with ${callback ? 'callbacks' : 'promises'}`, async () => {
        const instance = getMockFor(nodemailer);
        const transport = instance.createTransport();
        let resume!: () => void;
        instance.mock.setUnmockedUsePlugins(true);
        transport.use(step, (_mail, done) => { resume = done; });
        const pending = callback
          ? new Promise((resolve, reject) => transport.sendMail({ subject: 'old' }, (error, info) =>
            error ? reject(error) : resolve(info)))
          : transport.sendMail({ subject: 'old' });
        assert.equal(typeof resume, 'function');
        instance.mock.reset();
        resume();
        await pending;
        assert.deepEqual(instance.mock.getSentMail(), []);
        await transport.sendMail({ subject: 'new' });
        assert.deepEqual(instance.mock.getSentMail().map((mail) => mail.subject), ['new']);
      });
    }
  }

  it('fences direct transport sends across the completion microtask', async () => {
    const instance = getMockFor();
    const transport = instance.createTransport();
    const email = { data: { subject: 'old direct' } } as MailMessage<MockSentMessageInfo>;
    const pending = new Promise((resolve, reject) => transport.transporter.send(email, (error, info) =>
      error ? reject(error) : resolve(info)));
    instance.mock.reset();
    await pending;
    assert.deepEqual(instance.mock.getSentMail(), []);
  });

  it('clears retained listeners and local state only with explicit full cleanup', async () => {
    const instance = getMockFor();
    const transport = instance.createTransport();
    let idle = 0;
    transport.on('idle', () => idle++);
    transport.close();
    transport.mock.setIdle(true);
    instance.mock.reset();
    assert.equal(transport.mock.getCloseCallCount(), 1);
    assert.equal(transport.isIdle(), true);
    assert.equal(instance.mock.getTransporters().length, 1);
    instance.mock.scheduleIsIdle(true, 5);
    instance.mock.reset({ clearTransporters: true });
    assert.deepEqual(instance.mock.getTransporters(), []);
    assert.equal(transport.mock.getCloseCallCount(), 0);
    assert.equal(transport.isIdle(), false);
    transport.mock.setIdle(true);
    await delay(15);
    assert.equal(idle, 1);
    await transport.sendMail({ subject: 'reused' });
    assert.equal(instance.mock.getSentMail()[0].subject, 'reused');
  });

  it('builds opt-in realistic results from compiled recipients and message ID', async () => {
    const instance = getMockFor(nodemailer, { responseMode: 'realistic' });
    const transport = instance.createTransport({}, { from: 'Sender <from@example.com>' });
    instance.mock.setUnmockedUsePlugins(true);
    transport.use('compile', (mail, done) => { mail.data.cc = 'cc@example.com'; done(); });
    const info = await transport.sendMail({ to: 'To <to@example.com>', bcc: 'bcc@example.com', messageId: '<chosen@test>' });
    assert.deepEqual(info.envelope, { from: 'from@example.com', to: ['to@example.com', 'cc@example.com', 'bcc@example.com'] });
    assert.deepEqual(info.accepted, info.envelope.to);
    assert.deepEqual(info.rejected, []);
    assert.deepEqual(info.pending, []);
    assert.equal(info.messageId, '<chosen@test>');
  });

  it('preserves legacy fields by default and accepts deterministic IDs', async () => {
    const instance = getMockFor(undefined, { messageIdGenerator: () => 'deterministic' });
    const info = await instance.createTransport().sendMail({});
    assert.deepEqual(info, { ...messages.info(), messageId: 'deterministic' });
    instance.mock.reset();
    assert.equal((await instance.createTransport().sendMail({})).messageId, 'deterministic');
  });

  it('creates a single legacy result and skips fallback IDs for compiled realistic messages', async () => {
    const fallback = nodeMock.method(messages, 'info');
    try {
      const legacy = await getMockFor().createTransport().sendMail({});
      assert.match(legacy.messageId, /^[0-9a-f]{48}$/);
      assert.equal(fallback.mock.callCount(), 1);
      const realistic = getMockFor(undefined, { responseMode: 'realistic' });
      const info = await realistic.createTransport().sendMail({ messageId: '<fixed@test>' });
      assert.equal(info.messageId, '<fixed@test>');
      assert.equal(fallback.mock.callCount(), 1);
    } finally {
      fallback.mock.restore();
    }
  });

  it('reports a failed envelope read once without trying to build another result', async () => {
    const instance = getMockFor(undefined, { responseMode: 'realistic' });
    const transport = instance.createTransport();
    const failure = new Error('envelope unavailable');
    let reads = 0;
    instance.mock.setUnmockedUsePlugins(true);
    transport.use('stream', (mail, done) => {
      mail.message.getEnvelope = () => { reads++; throw failure; };
      done();
    });
    await assert.rejects(transport.sendMail({}), (error) => error === failure);
    assert.equal(reads, 1);
    assert.deepEqual(instance.mock.getSentMail(), []);
  });

  it('keeps the legacy fallback for unrecognized JavaScript response modes', async () => {
    const instance = getMockFor(undefined, { responseMode: 'unknown' as 'legacy' });
    assert.equal((await instance.createTransport().sendMail({})).envelope, 'envelope');
  });

  it('allows an explicit undefined to clear optional result fields for one send', async () => {
    const instance = getMockFor();
    const transport = instance.createTransport();
    instance.mock.setSentMessageInfo({ message: 'fixture', ehlo: ['DSN'], messageTime: 42 });
    instance.mock.queueResult({ info: { message: undefined, ehlo: undefined, messageTime: undefined } });
    const first = await transport.sendMail({});
    assert.equal(first.message, undefined);
    assert.equal(first.ehlo, undefined);
    assert.equal(first.messageTime, undefined);
    const second = await transport.sendMail({});
    assert.equal(second.message, 'fixture');
    assert.deepEqual(second.ehlo, ['DSN']);
    assert.equal(second.messageTime, 42);
  });

  it('treats undefined overrides of required fields as omitted in delivery simulation', async () => {
    const instance = getMockFor(undefined, { responseMode: 'realistic', simulateDelivery: true });
    instance.mock.setSentMessageInfo({ accepted: undefined, response: 'configured', pending: undefined,
      envelope: undefined });
    instance.mock.queueResult({ info: { rejected: undefined, response: undefined, messageId: undefined } });
    const info = await instance.createTransport().sendMail({ to: 'to@test', messageId: '<fixed@test>' });
    assert.deepEqual(info.accepted, ['to@test']);
    assert.deepEqual(info.rejected, []);
    assert.deepEqual(info.pending, []);
    assert.deepEqual(info.envelope.to, ['to@test']);
    assert.equal(info.response, 'configured');
    assert.equal(info.messageId, '<fixed@test>');
  });

  it('wraps a thrown value even when checking its prototype would throw', async () => {
    const instance = getMockFor();
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    instance.mock.setShouldFailCheck(() => { throw proxy; });
    await assert.rejects(instance.createTransport().sendMail({}),
      (error) => error instanceof Error && error.cause === proxy);
  });

  it('applies persistent and FIFO overrides without mutating supplied options', async () => {
    const instance = getMockFor(undefined, { responseMode: 'realistic', messageIdGenerator: () => 'fixed' });
    const transport = instance.createTransport();
    const configured = Object.freeze({ accepted: Object.freeze(['configured']) as unknown as string[], response: 'saved' });
    instance.mock.setSentMessageInfo(configured);
    instance.mock.queueResult({ info: { accepted: ['queued'], messageId: 'queued-id' } });
    const first = await transport.sendMail({});
    assert.deepEqual(first.accepted, ['queued']);
    assert.equal(first.messageId, 'queued-id');
    assert.equal(first.response, 'saved');
    const second = await transport.sendMail({});
    second.accepted.push('mutated');
    assert.deepEqual((await transport.sendMail({})).accepted, ['configured']);
    instance.mock.queueResult({ error: new Error('discarded') });
    instance.mock.reset();
    const reset = await transport.sendMail({});
    assert.deepEqual(reset.envelope, { from: '', to: [] });
    assert.deepEqual(reset.accepted, []);
    assert.equal(reset.response, 'nodemailer-mock success');
    assert.equal(reset.messageId, 'fixed');
  });

  it('reserves outcomes in invocation order despite plugin completion order', async () => {
    const instance = getMockFor();
    const transport = instance.createTransport();
    const callbacks: (() => void)[] = [];
    instance.mock.setUnmockedUsePlugins(true);
    transport.use('compile', (_mail, done) => { callbacks.push(done); });
    instance.mock.queueResult({ info: { response: 'first' } });
    instance.mock.queueResult({ info: { response: 'second' } });
    const first = transport.sendMail({});
    const second = transport.sendMail({});
    callbacks[1]();
    assert.equal((await second).response, 'second');
    callbacks[0]();
    assert.equal((await first).response, 'first');
  });

  it('queue outcomes bypass checks and preserve fail-once and Error identity', async () => {
    const instance = getMockFor();
    const transport = instance.createTransport();
    const error = new Error('queued');
    instance.mock.queueResult({});
    instance.mock.queueResult({ error });
    assert.equal(await transport.verify(), true);
    instance.mock.setShouldFailOnce();
    instance.mock.setShouldFailCheck(() => { throw new Error('check should be bypassed'); });
    await transport.sendMail({});
    await assert.rejects(transport.sendMail({}), (actual) => actual === error);
    assert.equal(instance.mock.isShouldFailOnce(), true);
    instance.mock.setShouldFailCheck(null);
    await assert.rejects(transport.sendMail({}), (actual) => actual === instance.mock.getFailResponse());
    await transport.sendMail({});
  });

  it('returns realistic fields on callback failures while preserving the queued Error', async () => {
    const instance = getMockFor(undefined, { responseMode: 'realistic', messageIdGenerator: () => 'failed-id' });
    const error = new Error('failed');
    instance.mock.queueResult({ error });
    await new Promise<void>((resolve, reject) => instance.createTransport().sendMail({ to: 'to@example.com' },
      (actual, info) => {
        try {
          assert.equal(actual, error);
          assert.equal(info.response, error);
          assert.deepEqual(info.envelope, { from: '', to: ['to@example.com'] });
          assert.equal(info.messageId, 'failed-id');
          resolve();
        } catch (failure) { reject(failure); }
      }));
  });


  it('settles generator failures once through promises and callbacks', async () => {
    let calls = 0;
    const error = new Error('generator');
    const instance = getMockFor(undefined, { messageIdGenerator: () => { calls++; throw error; } });
    const transport = instance.createTransport();
    await assert.rejects(transport.sendMail({}), (actual) => actual === error);
    assert.equal(calls, 1);
    await new Promise<void>((resolve, reject) => transport.sendMail({}, (actual) => {
      try { assert.equal(actual, error); resolve(); } catch (failure) { reject(failure); }
    }));
    assert.equal(calls, 2);
    assert.deepEqual(instance.mock.getSentMail(), []);
  });

  it('copies configured and queued envelope and recipient arrays', async () => {
    const instance = getMockFor(undefined, { responseMode: 'realistic' });
    const configured = { envelope: { from: 'configured', to: ['configured'] }, rejected: ['rejected'], pending: ['pending'] };
    instance.mock.setSentMessageInfo(configured);
    configured.envelope.to.push('later');
    configured.rejected.push('later');
    const queued = { info: { envelope: { from: 'queued', to: ['queued'] }, pending: ['queued'] } };
    instance.mock.queueResult(queued);
    queued.info.envelope.to.push('later');
    queued.info.pending.push('later');
    const transport = instance.createTransport();
    const first = await transport.sendMail({});
    assert.deepEqual(first.envelope, { from: 'queued', to: ['queued'] });
    assert.deepEqual(first.pending, ['queued']);
    const second = await transport.sendMail({});
    assert.deepEqual(second.envelope, { from: 'configured', to: ['configured'] });
    assert.deepEqual(second.rejected, ['rejected']);
    second.envelope.to.push('mutated result');
    assert.deepEqual((await transport.sendMail({})).envelope.to, ['configured']);
  });

  it('provides an empty realistic envelope for direct uncompiled sends', async () => {
    const instance = getMockFor(undefined, { responseMode: 'realistic' });
    const transport = instance.createTransport();
    const info = await new Promise((resolve, reject) => transport.transporter.send(
      { data: {} } as MailMessage, (error, result) => error ? reject(error) : resolve(result)));
    assert.deepEqual((info as { envelope: unknown }).envelope, { from: '', to: [] });
  });

  it('honors explicit envelope and stream plugin message IDs', async () => {
    const instance = getMockFor(undefined, { responseMode: 'realistic' });
    const transport = instance.createTransport();
    instance.mock.setUnmockedUsePlugins(true);
    transport.use('stream', (mail, done) => {
      mail.message?.setHeader('Message-ID', '<stream@test>');
      done();
    });
    const info = await transport.sendMail({
      to: 'ignored@test', envelope: { from: 'bounce@test', to: ['actual@test'] },
    });
    assert.deepEqual(info.envelope, { from: 'bounce@test', to: ['actual@test'] });
    assert.deepEqual(info.accepted, ['actual@test']);
    assert.equal(info.messageId, '<stream@test>');
  });


  it('preserves a selected send error even if the ID generator throws', async () => {
    const error = new Error('selected');
    const instance = getMockFor(undefined, { messageIdGenerator: () => { throw new Error('generator'); } });
    instance.mock.queueResult({ error });
    await assert.rejects(instance.createTransport().sendMail({}), (actual) => actual === error);
  });

  it('orders queued, persistent, and base response overrides', async () => {
    const instance = getMockFor();
    const transport = instance.createTransport();
    instance.mock.setSuccessResponse('base');
    assert.equal(instance.mock.getSuccessResponse(), 'base');
    assert.equal((await transport.sendMail({})).response, 'base');
    instance.mock.setSentMessageInfo({ response: 'persistent' });
    instance.mock.queueResult({ info: { response: 'queued' } });
    assert.equal((await transport.sendMail({})).response, 'queued');
    assert.equal((await transport.sendMail({})).response, 'persistent');
    assert.equal(instance.mock.getSuccessResponse(), 'base');
  });

  describe('addresses refused by Nodemailer', () => {
    const partial = { from: 'sender@example.test', to: ['valid@example.test', 'refused@example.test Name'] };
    const throwing = (field: string) => () => Object.defineProperty(new Error('unreadable'), field, {
      get() { throw new Error('getter'); },
    });
    const configured: [string, () => Error][] = [
      ['shared', () => Object.assign(new Error('configured'), { rejected: ['configured@example.test'] })],
      ['frozen', () => Object.freeze(Object.assign(new Error('frozen'), { rejected: ['frozen@example.test'] }))],
      ['list-throwing', throwing('rejected')],
      ['message-throwing', throwing('message')],
    ];
    for (const [name, create] of configured) {
      it(`returns a ${name} configured error unchanged through promises and callbacks`, async () => {
        const error = create();
        const keys = Reflect.ownKeys(error);
        const instance = getMockFor(undefined, { responseMode: 'realistic' });
        const transport = instance.createTransport();
        instance.mock.setFailResponse(error);
        instance.mock.setShouldFail(true);
        const promised = () => assert.rejects(transport.sendMail(partial), (actual) => actual === error);
        const called = () => new Promise<void>((resolve, reject) => transport.sendMail(partial, (actual, info) => {
          try {
            assert.equal(actual, error);
            assert.equal(info?.response ?? error, error);
            resolve();
          } catch (failure) { reject(failure); }
        }));
        await promised();
        await called();
        instance.mock.queueResult({ error });
        await promised();
        instance.mock.setShouldFailCheck(() => { throw error; });
        await promised();
        assert.deepEqual(Reflect.ownKeys(error), keys);
        if (!name.endsWith('throwing')) {
          assert.deepEqual((error as MockSmtpError).rejected, [`${name === 'shared' ? 'configured' : name}@example.test`]);
        }
        assert.equal(instance.mock.getSentMail().length, 0);
      });
    }

    it('reports refused recipients next to accepted ones', async () => {
      const instance = getMockFor(undefined, { responseMode: 'realistic' });
      const info = await instance.createTransport().sendMail(partial);
      assert.deepEqual(info.accepted, ['valid@example.test']);
      assert.deepEqual(info.rejected, ['refused@example.test Name']);
      assert.equal(info.rejectedErrors?.[0].recipient, 'refused@example.test Name');
      assert.equal(instance.mock.getSentMail().length, 1);
    });

    it('adds refused recipients to a simulated rejection of every other recipient', async () => {
      const instance = getMockFor(undefined, { responseMode: 'realistic', simulateDelivery: true });
      instance.mock.queueResult({ info: { accepted: [], rejected: ['valid@example.test'] } });
      await assert.rejects(instance.createTransport().sendMail(partial), {
        code: 'EENVELOPE', rejected: ['valid@example.test', 'refused@example.test Name'],
      });
    });

    it('fails without recording a message or using a one-time failure when no address is valid', async () => {
      const instance = getMockFor();
      const transport = instance.createTransport();
      instance.mock.setShouldFailOnce();
      for (const invalid of [{ from: 'a@example.test@example.org' }, { to: 'refused@example.test Name' }]) {
        await assert.rejects(transport.sendMail({ ...partial, ...invalid }), { code: 'EENVELOPE' });
      }
      assert.equal(instance.mock.isShouldFailOnce(), true);
      assert.deepEqual(instance.mock.getSentMail(), []);
    });
  });
});
