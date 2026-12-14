import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

export function temporaryRoot() {
  const configured = process.env.NODEMAILER_MOCK_TEMP || process.env.RUNNER_TEMP;
  const root = resolve(configured || tmpdir());
  mkdirSync(root, { recursive: true });
  return root;
}
