/**
 * Checks that the configured mailbox accepts SMTP logins, WITHOUT sending any email.
 *
 *   npm run smtp:check
 *
 * Reads SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM from the environment
 * (or .env). Prints the host, port and user, never the password.
 */
import nodemailer from 'nodemailer';
import { env } from '../src/shared/config/env.js';

if (!env.smtp) {
  console.error('SMTP is not configured. Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS and SMTP_FROM first.');
  process.exit(1);
}

const { host, port, user, pass, from } = env.smtp;
console.log(`Connecting to ${host}:${port} as ${user} (from: ${from}) ...`);
const transport = nodemailer.createTransport({
  host, port, secure: port === 465, requireTLS: port !== 465, auth: { user, pass },
  connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 10_000,
});
try {
  await transport.verify();
  console.log('OK: the server accepted the login. Nothing was sent.');
} catch (err) {
  console.error(`FAILED: ${err.code ?? 'error'}${err.responseCode ? ` (${err.responseCode})` : ''}: ${err.response ?? err.message}`);
  if (err.responseCode === 535 || err.code === 'EAUTH') {
    console.error('The mailbox rejected the username/password. Check SMTP_USER/SMTP_PASS and that this mailbox is hosted on SMTP_HOST.');
  }
  process.exitCode = 1;
} finally {
  transport.close();
}
