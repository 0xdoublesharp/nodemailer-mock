import { Readable } from 'node:stream';
import MailMessage from 'nodemailer/lib/mailer/mail-message';
import StreamTransport from 'nodemailer/lib/stream-transport';
import JSONTransport from 'nodemailer/lib/json-transport';
import { AccessPolicy, assertContentAccess, assertMessageAccess, enforcedAccessPolicy,
  mergeAccessPolicy } from './access-policy';

export interface RenderOptions extends AccessPolicy {
  streamTransport?: boolean;
  jsonTransport?: boolean;
  buffer?: boolean;
  skipEncoding?: boolean;
  newline?: string;
  validateContent?: boolean;
}

export interface RenderResult {
  message?: Buffer | Readable | string | object;
  messageSize?: number;
}

// JSONTransport.normalize rewrites addresses, bodies and attachment objects in place.
function copyData<T>(value: T, copies = new WeakMap<object, object>()): T {
  if (Buffer.isBuffer(value)) return Buffer.from(value) as T;
  if (!value || typeof value !== 'object') return value;
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return value;
  if (copies.has(value)) return copies.get(value) as T;
  const copy = Array.isArray(value) ? [] : Object.create(prototype);
  copies.set(value, copy);
  for (const key of Object.keys(value)) {
    Object.defineProperty(copy, key, { value: copyData((value as Record<string, unknown>)[key], copies),
      enumerable: true, writable: true, configurable: true });
  }
  return copy as T;
}

async function validateRaw<T>(mail: MailMessage<T>): Promise<void> {
  const raw = mail.data.raw;
  if (raw === undefined || raw === null) return;
  assertContentAccess(mail.data, raw);
  const value = await new Promise<Buffer | string>((resolve, reject) => {
    mail.resolveContent(mail.data, 'raw', (error, result) => {
      if (error) reject(error);
      else resolve(result);
    });
  });
  mail.data.raw = Buffer.isBuffer(value) ? value : Buffer.from(value);
}

async function countBytes(stream: Readable): Promise<RenderResult> {
  let messageSize = 0;
  for await (const chunk of stream) messageSize += Buffer.byteLength(chunk);
  return { messageSize };
}

/** Render the existing compiled message using Nodemailer's offline transports. */
export async function renderMessage<T>(mail: MailMessage<T>, options: RenderOptions): Promise<RenderResult> {
  if (!options.streamTransport && !options.jsonTransport && !options.validateContent) return {};
  const policy = mergeAccessPolicy(options, mail.data);
  assertMessageAccess(policy, mail.data);
  mail.data = { ...mail.data, ...enforcedAccessPolicy(policy) };
  if (!options.streamTransport && options.jsonTransport) {
    const isolated = Object.assign(Object.create(Object.getPrototypeOf(mail)), mail,
      { data: copyData(mail.data) }) as MailMessage<T>;
    if (options.validateContent) await validateRaw(isolated);
    // Stringify here so serialization errors reject this send instead of escaping an asynchronous callback.
    const transport = new JSONTransport({ jsonTransport: true, skipEncoding: true });
    const info = await new Promise<JSONTransport.SentMessageInfo>((resolve, reject) => {
      transport.send(isolated as unknown as MailMessage<JSONTransport.SentMessageInfo>, (error, result) => {
        if (error) reject(error);
        else resolve(result!);
      });
    });
    if (options.skipEncoding) return { message: info.message };
    const message = JSON.stringify(info.message);
    return { message, messageSize: Buffer.byteLength(message) };
  }
  const transport = new StreamTransport({
    streamTransport: true, newline: options.newline,
    buffer: Boolean(options.streamTransport && (options.buffer || options.validateContent)),
  });
  return new Promise<RenderResult>((resolve, reject) => {
    transport.send(mail as unknown as MailMessage<StreamTransport.SentMessageInfo>, (error, result) => {
      if (error) return reject(error);
      const message = result!.message;
      if (Buffer.isBuffer(message)) {
        return resolve({ message: options.buffer ? message : Readable.from(message), messageSize: message.length });
      }
      // Begin consuming now. Newline transforms can forward errors before an awaiting caller resumes.
      resolve(options.streamTransport ? { message } : countBytes(message));
    });
  });
}
