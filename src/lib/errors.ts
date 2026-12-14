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

/** User-supplied errors can expose code and command through getters that throw. */
export function matchesSmtpError(value: unknown, code: string, command?: string): boolean {
  const error = value as MockSmtpError | null | undefined;
  try {
    return error?.code === code && (command === undefined || error.command === command);
  } catch {
    return false;
  }
}
