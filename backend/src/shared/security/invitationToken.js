/**
 * Invitation tokens: 256 bits from the OS CSPRNG, shown only in the email link.
 * Only the SHA-256 hash is stored, so a database leak cannot be turned into a
 * working invitation. The token has full entropy, so a plain hash (no salt or
 * stretching) is appropriate and lets the database look it up by equality.
 */
import { createHash, randomBytes } from 'node:crypto';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, base64url, no padding

export function generateToken() {
  return randomBytes(32).toString('base64url');
}

export function hashToken(token) {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Cheap shape check so garbage never reaches the database. */
export function isValidTokenFormat(value) {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}
