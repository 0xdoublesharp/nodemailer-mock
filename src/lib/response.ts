import MailMessage from 'nodemailer/lib/mailer/mail-message';
import { messages, MockInfo, MockResponseMode, RealisticMockSentMessageInfo } from './messages';

/** Copy mutable result fields at both configuration and delivery boundaries. */
export function copyInfo<Mode extends MockResponseMode>(info: Partial<MockInfo<Mode>>): Partial<MockInfo<Mode>> {
  const copy = { ...info };
  // An optional field can be explicitly cleared by a queued result. Required fields need a fallback.
  for (const field of ['accepted', 'rejected', 'pending', 'messageId', 'envelope', 'response'] as const) {
    if (copy[field] === undefined) delete copy[field];
  }
  for (const field of ['accepted', 'rejected', 'pending', 'ehlo'] as const) {
    if (copy[field]) copy[field] = [...copy[field]];
  }
  if (copy.rejectedErrors) copy.rejectedErrors = [...copy.rejectedErrors];
  if (Buffer.isBuffer(copy.message)) copy.message = Buffer.from(copy.message);
  else if (copy.message && typeof copy.message === 'object' &&
    typeof (copy.message as { pipe?: unknown }).pipe !== 'function') {
    copy.message = structuredClone(copy.message);
  }
  if (copy.envelope && typeof copy.envelope === 'object') {
    copy.envelope = { ...copy.envelope, to: [...copy.envelope.to] };
  }
  return copy;
}

export function createInfo<Mode extends MockResponseMode>(
  email: MailMessage<MockInfo<Mode>>,
  mode: MockResponseMode,
  response: string
): MockInfo<Mode> {
  if (mode !== 'realistic') {
    const info = messages.info();
    info.response = response;
    return info as MockInfo<Mode>;
  }
  const envelope = email.message?.getEnvelope() ?? { from: '', to: [] };
  const info: RealisticMockSentMessageInfo = {
    messageId: email.message?.messageId() ?? messages.info().messageId,
    envelope: { from: envelope.from || '', to: [...envelope.to] },
    accepted: [...envelope.to], rejected: [], pending: [], response,
  };
  return info as MockInfo<Mode>;
}
