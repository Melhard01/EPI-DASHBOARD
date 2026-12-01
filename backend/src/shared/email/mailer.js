/**
 * SMTP mailer (nodemailer). Credentials come only from backend environment
 * variables (SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM) and never
 * reach the frontend, the logs or API responses.
 *
 * send() is awaited by callers: on Vercel the function is frozen as soon as the
 * response is sent, so a fire-and-forget email would be lost.
 */
import nodemailer from 'nodemailer';
import { logger } from '../utils/logger.js';

const TIMEOUT_MS = 10_000;

/**
 * @param {{ host: string|null, port: number|null, user: string|null, pass: string|null, from: string|null } | null} config
 * @param {{ transport?: object }} [options] transport override for tests
 * @returns {{ enabled: boolean, verify: () => Promise<void>, send: (message: {to: string, subject: string, text: string, html: string}) => Promise<void> }}
 */
export function createMailer(config, { transport } = {}) {
  const enabled = Boolean(config?.host && config.user && config.pass && config.from);
  if (!enabled) {
    return Object.freeze({
      enabled: false,
      async verify() {
        throw new Error('SMTP is not configured');
      },
      async send() {
        throw new Error('SMTP is not configured');
      },
    });
  }

  const smtp = transport
    ?? nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.port === 465, // 465 = implicit TLS; 587 upgrades with STARTTLS
      requireTLS: config.port !== 465,
      auth: { user: config.user, pass: config.pass },
      connectionTimeout: TIMEOUT_MS,
      greetingTimeout: TIMEOUT_MS,
      socketTimeout: TIMEOUT_MS,
    });

  return Object.freeze({
    enabled: true,
    /** Connects and authenticates without sending anything. Throws with the SMTP reason. */
    async verify() {
      await smtp.verify();
    },
    async send({ to, subject, text, html }) {
      try {
        await smtp.sendMail({ from: config.from, to, subject, text, html });
      } catch (err) {
        // Log the SMTP reason code only: never the message, recipient or credentials.
        logger.error('smtp send failed', { code: err?.code ?? 'unknown', responseCode: err?.responseCode ?? null });
        throw new Error('Email delivery failed');
      }
    },
  });
}
