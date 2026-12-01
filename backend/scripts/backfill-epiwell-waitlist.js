/**
 * One-off backfill of historical Epi Well waitlist signups (exported from Supabase)
 * into epiwell.waitlist_submissions.
 *
 *   npm run epiwell:backfill -- signups.csv            dry run (default, writes nothing)
 *   npm run epiwell:backfill -- signups.csv --apply    write, in ONE transaction
 *
 * CSV: header row with an `email` column and, optionally, `created_at` (kept so the
 * dashboard shows the real signup time). Other columns are ignored.
 * Same rules as the live form: trimmed, lower-cased, <= 254 chars, disposable domains refused.
 * Safe to re-run: the unique index on lower(email) makes existing addresses a no-op.
 */
import { readFileSync } from 'node:fs';
import { database } from '../src/shared/database/index.js';
import { BLOCKED_EMAIL_DOMAINS } from '../src/applications/epiwell/forms/waitlist.form.js';

const EMAIL = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.[a-zA-Z]{2,}$/;

const file = process.argv[2];
const apply = process.argv.includes('--apply');
if (!file || file.startsWith('--')) {
  console.error('Usage: npm run epiwell:backfill -- <signups.csv> [--apply]');
  process.exit(1);
}
if (!database.isConfigured()) {
  console.error('DATABASE_URL is not set.');
  process.exit(1);
}

/** Minimal RFC 4180 reader: quoted fields, doubled quotes, CRLF. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i += 1; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field); field = '';
      if (row.some((v) => v !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((v) => v !== '')) rows.push(row);
  return rows;
}

const [header, ...lines] = parseCsv(readFileSync(file, 'utf8').replace(/^﻿/, ''));
const col = (name) => header.findIndex((h) => h.trim().toLowerCase() === name);
const emailCol = col('email');
const createdCol = col('created_at');
if (emailCol < 0) {
  console.error('The CSV needs an "email" column in its header row.');
  process.exit(1);
}

const stats = { rows: lines.length, invalid: [], disposable: [], duplicateInFile: 0, badDate: 0 };
const unique = new Map(); // email -> earliest created_at (Date | null)
for (const line of lines) {
  const email = (line[emailCol] ?? '').trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email)) { stats.invalid.push(email); continue; }
  if (BLOCKED_EMAIL_DOMAINS.includes(email.split('@')[1])) { stats.disposable.push(email); continue; }
  let created = null;
  const raw = createdCol >= 0 ? (line[createdCol] ?? '').trim() : '';
  if (raw) {
    const d = new Date(raw);
    if (Number.isNaN(d.getTime()) || d > new Date()) stats.badDate += 1; else created = d;
  }
  if (unique.has(email)) {
    stats.duplicateInFile += 1;
    const prev = unique.get(email);
    if (created && (!prev || created < prev)) unique.set(email, created);
  } else unique.set(email, created);
}

try {
  const result = await database.withTransaction(async (client) => {
    const emails = [...unique.keys()];
    const existing = new Set(
      (await client.query('SELECT lower(email) AS e FROM epiwell.waitlist_submissions WHERE lower(email) = ANY($1)', [emails])).rows.map((r) => r.e),
    );
    const toInsert = emails.filter((e) => !existing.has(e));
    let inserted = 0;
    if (apply) {
      for (const email of toInsert) {
        const created = unique.get(email);
        const { rowCount } = await client.query(
          `INSERT INTO epiwell.waitlist_submissions (email, created_at, updated_at)
           VALUES ($1, COALESCE($2::timestamptz, now()), COALESCE($2::timestamptz, now()))
           ON CONFLICT (lower(email)) DO NOTHING`,
          [email, created],
        );
        inserted += rowCount;
      }
    }
    return { alreadyInNeon: existing.size, toInsert: toInsert.length, inserted };
  });

  console.log(JSON.stringify({
    mode: apply ? 'APPLY' : 'DRY RUN (nothing written)',
    csvRows: stats.rows,
    invalidEmail: stats.invalid.length,
    disposableDomain: stats.disposable.length,
    duplicatesInsideFile: stats.duplicateInFile,
    unparseableOrFutureDates: stats.badDate,
    uniqueValid: unique.size,
    alreadyInNeon: result.alreadyInNeon,
    newToInsert: result.toInsert,
    inserted: result.inserted,
  }, null, 2));
  if (stats.invalid.length) console.log('Invalid rows (not imported):', stats.invalid.slice(0, 20));
  if (stats.disposable.length) console.log('Disposable-domain rows (not imported):', stats.disposable.slice(0, 20));
} finally {
  await database.close?.();
}
