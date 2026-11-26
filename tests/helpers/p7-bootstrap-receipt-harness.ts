// Child process used by tests/p7-bootstrap-int.test.ts under a real pty.
// It runs the production receipt reader with its default /dev/tty wiring.
import { readDisplayedPasswordConfirmationFromTty } from '../../scripts/bootstrap-admin.js';

const [expectedSuffix, timeoutMs] = process.argv.slice(2);
if (!expectedSuffix || !timeoutMs) throw new Error('usage: harness <suffix> <timeout-ms>');
const prompts: string[] = [];
const ok = await readDisplayedPasswordConfirmationFromTty(
  expectedSuffix,
  Number(timeoutMs),
  () => {
    prompts.push('prompt');
    process.stdout.write('PROMPT\n');
  }
);
process.stdout.write(`RESULT:${ok ? 'true' : 'false'}:prompts=${prompts.length}\n`);
process.exit(ok ? 0 : 7);
