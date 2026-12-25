import { types } from 'node:util';
import type { MockSmtpError } from './messages';

/** Error-first callbacks need a truthy error, even for a Promise rejected with null. */
export function asError(value: unknown, message: string): Error {
  try {
    if (value instanceof Error || types.isNativeError(value)) return value;
  } catch {
    // A revoked proxy can throw during instanceof. Preserve it as the cause.
  }
  return new Error(message, { cause: value });
}

/**
 * Nodemailer reads an error's message, and version 11 adds refused recipients to its rejected list.
 * Return a stand-in when that would change a configured error or fail because the error is frozen.
 */
export function standInError(error: Error): Error | undefined {
  try {
    const { message, rejected } = error as MockSmtpError;
    return rejected ? new Error(message, { cause: error }) : undefined;
  } catch {
    return new Error('Send failed', { cause: error });
  }
}

/** User-supplied errors can expose code and command through getters that throw. */
export function matchesSmtpError(value: unknown, code: string, command?: string): boolean {
  const error = value as MockSmtpError | null | undefined;
  try {
    return error?.code === code && (command === undefined || error.command === command);
  } catch {
    return false;
  }
}
