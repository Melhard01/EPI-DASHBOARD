/**
 * Administrator invitations, end to end over HTTP against the ISOLATED test
 * database (TEST_DATABASE_URL, never DATABASE_URL). The mailer is a recorder:
 * no email is ever sent.
 *
 *   NODE_ENV=test node --env-file-if-exists=.env --test --test-concurrency=1 tests/invitations.test.js
 *
 * Skipped unless TEST_DATABASE_URL is set. Removes the users and invitations it
 * creates (audit rows are append-only by design and stay in the test database).
 */
import { test, describe, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

const enabled = Boolean(process.env.TEST_DATABASE_URL) && process.env.NODE_ENV === 'test';

describe('administrator invitations', { skip: !enabled && 'needs NODE_ENV=test and TEST_DATABASE_URL' }, () => {
  const RUN = randomBytes(4).toString('hex');
  const ORIGIN = 'https://admin.example.com';
  const SECRET = process.env.JWT_SECRET ?? 'test-secret-must-be-32-characters1';
  const PASSWORD = 'correct horse battery';
  const mail = (name) => `itest-inv-${RUN}-${name}@example.com`;

  let server;
  let base;
  let database;
  let hashToken;
  let generateJWT;
  let renderInvitationEmail;
  let createInvitationHandlers;
  let AppError;
  const sent = [];
  let mailerFails = false;
  const users = {};
  const mailer = {
    enabled: true,
    async send(message) {
      if (mailerFails) throw new Error('Email delivery failed');
      sent.push(message);
    },
  };

  const tokenOf = (message) => /#token=([A-Za-z0-9_-]{43})/.exec(message.text)?.[1];
  const lastToken = () => tokenOf(sent.at(-1));

  async function call(method, path, { as, body, origin = ORIGIN } = {}) {
    const headers = { 'content-type': 'application/json' };
    if (origin) headers.origin = origin;
    if (as) headers.authorization = `Bearer ${generateJWT({ email: as.email }, SECRET, 1)}`;
    const res = await fetch(`${base}/api/v1/admin${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
  const invite = (as, body) => call('POST', '/invitations', { as, body });
  const validate = (token) => call('POST', '/invitations/validate', { body: { token } });
  const accept = (token, extra = {}) =>
    call('POST', '/invitations/accept', { body: { token, displayName: 'New Admin', password: PASSWORD, ...extra } });
  const rowOf = async (email) => (await database.query('SELECT * FROM platform_admin.admin_invitations WHERE email = $1 ORDER BY created_at DESC', [email])).rows[0];
  const auditFor = async (invitationId) =>
    (await database.query(
      `SELECT action, actor_id, details FROM platform_admin.audit_log WHERE details->>'invitationId' = $1 ORDER BY id`, [invitationId],
    )).rows;

  async function seedAdmin(name, { isSuperAdmin = false, applications = [], password = true, displayName = name, status = 'active' } = {}) {
    const { hashPassword } = await import('../src/shared/security/passwordHash.js');
    const email = mail(name);
    const { rows } = await database.query(
      `INSERT INTO platform_admin.admin_users (email, display_name, is_super_admin, status, password_hash)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [email, displayName, isSuperAdmin, status, password ? await hashPassword(PASSWORD) : null],
    );
    for (const application of applications) {
      await database.query('INSERT INTO platform_admin.admin_app_access (user_id, application) VALUES ($1, $2)', [rows[0].id, application]);
    }
    return (users[name] = { id: rows[0].id, email });
  }
  const userRow = async (email) => (await database.query('SELECT *, (password_hash IS NOT NULL) AS has_password FROM platform_admin.admin_users WHERE email = $1', [email])).rows[0];
  const activate = (as, user) => call('POST', `/users/${user.id}/activation-invitation`, { as, body: {} });

  before(async () => {
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});
    const { createApp } = await import('../src/app.js');
    ({ database } = await import('../src/shared/database/index.js'));
    ({ hashToken } = await import('../src/shared/security/invitationToken.js'));
    ({ generateJWT } = await import('../src/shared/security/jwtToken.js'));
    ({ renderInvitationEmail } = await import('../src/shared/email/invitationEmail.js'));
    ({ createInvitationHandlers } = await import('../src/platform/admin/invitations.controller.js'));
    ({ AppError } = await import('../src/shared/utils/AppError.js'));
    const { createCorsPolicy } = await import('../src/shared/security/cors.js');
    const { runMigrations, PLATFORM_MIGRATIONS } = await import('../src/shared/database/migrator.js');
    const { applications } = await import('../src/applications/index.js');
    await runMigrations([
      PLATFORM_MIGRATIONS,
      ...applications.map(({ migrationKey, migrationsDir }) => ({ slug: migrationKey, migrationsDir })),
    ]);

    await seedAdmin('super', { isSuperAdmin: true });
    await seedAdmin('epiwell-admin', { applications: ['epiwell'] });
    await seedAdmin('all-sites-admin', { applications: ['epineon', 'qaegis', 'epiwell'] });
    await seedAdmin('no-apps-admin');

    server = createApp({
      rateLimitStore: null,
      jwtSecret: SECRET,
      corsPolicy: createCorsPolicy({ adminOrigins: [ORIGIN] }),
      mailer,
      dashboardUrl: 'https://dashboard.example.com',
    }).listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await database.query('DELETE FROM platform_admin.admin_invitations WHERE email LIKE $1', [`itest-inv-${RUN}-%`]);
    await database.query('DELETE FROM platform_admin.admin_users WHERE email LIKE $1', [`itest-inv-${RUN}-%`]);
    await new Promise((resolve) => server.close(resolve));
    await database.close();
    mock.restoreAll();
  });

  // ------------------------------------------------------------------ lifecycle
  describe('invite -> email -> accept', () => {
    const target = mail('lifecycle');
    let token;
    let invitationId;

    test('a Super Admin invites; the email goes to the invitee with the permissions and a single-use link', async () => {
      const res = await invite(users.super, { email: target.toUpperCase(), displayName: 'Ada', isSuperAdmin: false, applications: ['epiwell', 'qaegis'] });
      assert.equal(res.status, 201);
      assert.equal(res.body.data.emailSent, true);
      invitationId = res.body.data.invitation.id;
      assert.equal(res.body.data.invitation.email, target, 'email is normalized to lower case');
      assert.deepEqual(res.body.data.invitation.applications, ['epiwell', 'qaegis']);

      const message = sent.at(-1);
      assert.equal(message.to, target);
      assert.match(message.text, /Website access: Epi Well, QAegis/);
      assert.match(message.text, /^https:\/\/dashboard\.example\.com\/accept-invitation#token=/m);
      token = tokenOf(message);
      assert.ok(token);
      // Nothing secret comes back over the API.
      assert.ok(!JSON.stringify(res.body).includes(token));
      assert.ok(!JSON.stringify(res.body).includes('token_hash'));
    });

    test('only the SHA-256 hash is stored, and the invitation expires in 24 hours', async () => {
      const row = await rowOf(target);
      assert.equal(row.token_hash, hashToken(token));
      assert.notEqual(row.token_hash, token);
      assert.ok(!JSON.stringify(row).includes(token));
      const hours = (row.expires_at - row.created_at) / 3_600_000;
      assert.ok(hours > 23.9 && hours <= 24.01, `expiry window was ${hours}h`);
    });

    test('the public check shows what will be granted, and rejects garbage', async () => {
      const ok = await validate(token);
      assert.equal(ok.status, 200);
      assert.equal(ok.body.data.email, target);
      assert.deepEqual(ok.body.data.applications.map((a) => a.slug), ['epiwell', 'qaegis']);
      assert.equal((await validate('x'.repeat(43))).status, 404);
      assert.equal((await validate('short')).status, 404);
      assert.equal((await call('POST', '/invitations/validate', { body: {} })).status, 400);
    });

    test('accepting creates an ACTIVE account with exactly the invited access; the client cannot override email or role', async () => {
      const smuggle = await accept(token, { email: 'attacker@example.com', isSuperAdmin: true });
      assert.equal(smuggle.status, 400, 'unexpected fields are refused');
      assert.equal((await rowOf(target)).status, 'pending', 'a refused request consumes nothing');

      const res = await accept(token);
      assert.equal(res.status, 201);
      const { rows } = await database.query(
        `SELECT u.id, u.status, u.is_super_admin, u.display_name, u.password_hash,
                COALESCE(array_agg(a.application ORDER BY a.application) FILTER (WHERE a.application IS NOT NULL), '{}') AS apps
           FROM platform_admin.admin_users u LEFT JOIN platform_admin.admin_app_access a ON a.user_id = u.id
          WHERE u.email = $1 GROUP BY u.id`, [target],
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0].status, 'active');
      assert.equal(rows[0].is_super_admin, false);
      assert.equal(rows[0].display_name, 'New Admin');
      assert.deepEqual(rows[0].apps, ['epiwell', 'qaegis']);
      assert.match(rows[0].password_hash, /^\$2[aby]\$/, 'bcrypt hash, never the password');
      assert.ok(!rows[0].password_hash.includes(PASSWORD));
    });

    test('the new administrator can sign in with the chosen password', async () => {
      const login = await call('POST', '/login', { body: { email: target, password: PASSWORD } });
      assert.equal(login.status, 200);
      assert.ok(login.body.data.token);
      const me = await call('GET', '/me', { as: { email: target } });
      assert.deepEqual(me.body.data.applications.map((a) => a.slug), ['epiwell', 'qaegis']);
    });

    test('the token is single use', async () => {
      assert.equal((await accept(token)).status, 410);
      assert.equal((await validate(token)).status, 410);
      assert.equal((await rowOf(target)).status, 'accepted');
      const accounts = await database.query('SELECT count(*)::int n FROM platform_admin.admin_users WHERE email = $1', [target]);
      assert.equal(accounts.rows[0].n, 1);
    });

    test('invitation, acceptance and their actors are audited, with no secrets', async () => {
      const entries = await auditFor(invitationId);
      assert.deepEqual(entries.map((e) => e.action), ['admin_invitation.created', 'admin_invitation.accepted']);
      assert.equal(entries[0].actor_id, users.super.id);
      const created = (await database.query('SELECT id FROM platform_admin.admin_users WHERE email = $1', [target])).rows[0].id;
      assert.equal(entries[1].actor_id, created, 'acceptance is attributed to the new account');
      const blob = JSON.stringify(entries);
      assert.ok(!blob.includes(token) && !blob.includes(hashToken(token)) && !blob.includes(PASSWORD));
    });
  });

  // ----------------------------------------------------------- token rejection
  describe('expired, revoked and replaced tokens', () => {
    test('an expired token is rejected, and does not block a fresh invitation', async () => {
      const email = mail('expired');
      await invite(users.super, { email, isSuperAdmin: false, applications: ['epiwell'] });
      const old = lastToken();
      await database.query(`UPDATE platform_admin.admin_invitations SET expires_at = now() - interval '1 minute' WHERE email = $1`, [email]);
      assert.equal((await validate(old)).status, 410);
      assert.equal((await accept(old)).status, 410);
      const again = await invite(users.super, { email, isSuperAdmin: false, applications: ['epiwell'] });
      assert.equal(again.status, 201, 'a stale pending invitation must not block a new one');
      assert.equal((await validate(lastToken())).status, 200);
      assert.equal((await validate(old)).status, 410, 'the expired link stays dead');
    });

    test('a revoked token is rejected and cannot be resent', async () => {
      const email = mail('revoked');
      const created = await invite(users.super, { email, isSuperAdmin: false, applications: ['qaegis'] });
      const token = lastToken();
      const id = created.body.data.invitation.id;
      assert.equal((await call('DELETE', `/invitations/${id}`, { as: users.super })).status, 200);
      assert.equal((await validate(token)).status, 410);
      assert.equal((await accept(token)).status, 410);
      assert.equal((await call('POST', `/invitations/${id}/resend`, { as: users.super })).status, 409);
      assert.equal((await call('DELETE', `/invitations/${id}`, { as: users.super })).status, 200, 'revoking twice is harmless');
      assert.deepEqual((await auditFor(id)).map((e) => e.action), ['admin_invitation.created', 'admin_invitation.revoked']);
    });

    test('resending rotates the token: the old link dies, the new one works, and it is audited', async () => {
      const email = mail('resend');
      const created = await invite(users.super, { email, isSuperAdmin: false, applications: ['epineon'] });
      const first = lastToken();
      const id = created.body.data.invitation.id;
      const sentBefore = sent.length;

      const res = await call('POST', `/invitations/${id}/resend`, { as: users.super });
      assert.equal(res.status, 200);
      assert.equal(sent.length, sentBefore + 1);
      assert.equal(res.body.data.invitation.sendCount, 2);
      const second = lastToken();
      assert.notEqual(first, second);
      assert.equal((await validate(first)).status, 404, 'the replaced token no longer exists');
      assert.equal((await accept(second)).status, 201);
      assert.deepEqual((await auditFor(id)).map((e) => e.action), ['admin_invitation.created', 'admin_invitation.resent', 'admin_invitation.accepted']);
    });

    test('an accepted invitation cannot be revoked or resent', async () => {
      const email = mail('done');
      const created = await invite(users.super, { email, isSuperAdmin: false, applications: ['epiwell'] });
      await accept(lastToken());
      const id = created.body.data.invitation.id;
      assert.equal((await call('DELETE', `/invitations/${id}`, { as: users.super })).status, 409);
      assert.equal((await call('POST', `/invitations/${id}/resend`, { as: users.super })).status, 409);
    });
  });

  // -------------------------------------------------------------- duplicates
  describe('duplicates', () => {
    test('a second invitation for the same address is refused while one is pending', async () => {
      const email = mail('dup');
      assert.equal((await invite(users.super, { email, isSuperAdmin: false, applications: ['epiwell'] })).status, 201);
      assert.equal((await invite(users.super, { email, isSuperAdmin: false, applications: ['qaegis'] })).status, 409);
      const pending = await database.query(`SELECT count(*)::int n FROM platform_admin.admin_invitations WHERE email = $1 AND status = 'pending'`, [email]);
      assert.equal(pending.rows[0].n, 1);
    });

    test('an address that already has an account cannot be invited', async () => {
      const res = await invite(users.super, { email: users['epiwell-admin'].email, isSuperAdmin: false, applications: ['epiwell'] });
      assert.equal(res.status, 409);
    });

    test('concurrent acceptance of one token creates exactly one account', async () => {
      const email = mail('race');
      await invite(users.super, { email, isSuperAdmin: false, applications: ['epiwell'] });
      const token = lastToken();
      const results = await Promise.all([accept(token), accept(token), accept(token)]);
      assert.equal(results.filter((r) => r.status === 201).length, 1);
      assert.ok(results.filter((r) => r.status !== 201).every((r) => [409, 410].includes(r.status)));
      const n = await database.query('SELECT count(*)::int n FROM platform_admin.admin_users WHERE email = $1', [email]);
      assert.equal(n.rows[0].n, 1);
    });
  });

  // ------------------------------------------------------------- permissions
  describe('permission rules (enforced by the API, not the UI)', () => {
    test('only Super Admins can invite Super Admins', async () => {
      const email = mail('escalate-super');
      for (const as of [users['epiwell-admin'], users['all-sites-admin']]) {
        const res = await invite(as, { email, isSuperAdmin: true, applications: [] });
        assert.equal(res.status, 403);
      }
      assert.equal(await rowOf(email), undefined, 'nothing was stored');
      assert.equal((await invite(users.super, { email, isSuperAdmin: true, applications: [] })).status, 201);
    });

    test('a website admin cannot grant a website they do not hold', async () => {
      const email = mail('escalate-site');
      assert.equal((await invite(users['epiwell-admin'], { email, isSuperAdmin: false, applications: ['epiwell', 'epineon'] })).status, 403);
      assert.equal((await invite(users['epiwell-admin'], { email, isSuperAdmin: false, applications: ['qaegis'] })).status, 403);
      assert.equal((await invite(users['no-apps-admin'], { email, isSuperAdmin: false, applications: ['epiwell'] })).status, 403);
      assert.equal(await rowOf(email), undefined);
    });

    test('a website admin can invite within their own websites', async () => {
      const email = mail('within-scope');
      const res = await invite(users['epiwell-admin'], { email, isSuperAdmin: false, applications: ['epiwell'] });
      assert.equal(res.status, 201);
      assert.equal((await accept(lastToken())).status, 201);
      const me = await call('GET', '/me', { as: { email } });
      assert.deepEqual(me.body.data.applications.map((a) => a.slug), ['epiwell']);
    });

    test('access to all three websites does NOT make someone a Super Admin', async () => {
      const email = mail('all-three');
      const res = await invite(users.super, { email, isSuperAdmin: false, applications: ['epineon', 'qaegis', 'epiwell'] });
      assert.equal(res.status, 201);
      assert.equal(res.body.data.invitation.isSuperAdmin, false);
      await accept(lastToken());
      const me = await call('GET', '/me', { as: { email } });
      assert.equal(me.body.data.isSuperAdmin, false);
      assert.equal((await call('GET', '/users', { as: { email } })).status, 403, 'no administrator management');
      assert.equal((await call('GET', '/audit', { as: { email } })).status, 403, 'no audit log');
      assert.equal((await invite({ email }, { email: mail('by-all-three'), isSuperAdmin: true, applications: [] })).status, 403);
    });

    test('a Super Admin invitation grants Super Admin and ignores any website list', async () => {
      const email = mail('is-super');
      const res = await invite(users.super, { email, isSuperAdmin: true, applications: ['epiwell'] });
      assert.equal(res.status, 201);
      assert.deepEqual(res.body.data.invitation.applications, []);
      await accept(lastToken());
      const me = await call('GET', '/me', { as: { email } });
      assert.equal(me.body.data.isSuperAdmin, true);
      assert.equal(me.body.data.applications.length, 3);
    });

    test('admins see, resend and revoke only their own invitations; Super Admins see all', async () => {
      const mine = await invite(users['epiwell-admin'], { email: mail('own'), isSuperAdmin: false, applications: ['epiwell'] });
      const others = await invite(users.super, { email: mail('others'), isSuperAdmin: false, applications: ['epiwell'] });
      const listed = (await call('GET', '/invitations?status=all', { as: users['epiwell-admin'] })).body.data.items;
      assert.ok(listed.every((i) => i.invitedBy.id === users['epiwell-admin'].id));
      assert.ok(listed.some((i) => i.id === mine.body.data.invitation.id));
      assert.ok(!listed.some((i) => i.id === others.body.data.invitation.id));
      const otherId = others.body.data.invitation.id;
      assert.equal((await call('POST', `/invitations/${otherId}/resend`, { as: users['epiwell-admin'] })).status, 404);
      assert.equal((await call('DELETE', `/invitations/${otherId}`, { as: users['epiwell-admin'] })).status, 404);
      const all = (await call('GET', '/invitations?status=all', { as: users.super })).body.data.items;
      assert.ok(all.some((i) => i.id === otherId) && all.some((i) => i.id === mine.body.data.invitation.id));
    });

    test('an invitation dies with its inviter: disabled or demoted inviters cannot get anyone in', async () => {
      const email = mail('inviter-gone');
      const inviter = await seedAdmin('temp-inviter', { applications: ['epiwell', 'qaegis'] });
      await invite(inviter, { email, isSuperAdmin: false, applications: ['epiwell', 'qaegis'] });
      const token = lastToken();
      assert.equal((await validate(token)).status, 200);

      await database.query(`DELETE FROM platform_admin.admin_app_access WHERE user_id = $1 AND application = 'qaegis'`, [inviter.id]);
      assert.equal((await validate(token)).status, 410, 'inviter lost qaegis: cannot grant it any more');
      assert.equal((await accept(token)).status, 410);

      await database.query(`INSERT INTO platform_admin.admin_app_access (user_id, application) VALUES ($1, 'qaegis')`, [inviter.id]);
      assert.equal((await validate(token)).status, 200);
      await database.query(`UPDATE platform_admin.admin_users SET status = 'disabled' WHERE id = $1`, [inviter.id]);
      assert.equal((await accept(token)).status, 410, 'a disabled inviter cannot add administrators');
      assert.equal((await database.query('SELECT 1 FROM platform_admin.admin_users WHERE email = $1', [email])).rowCount, 0);
    });

    test('every invitation endpoint requires authentication, except the two token endpoints', async () => {
      const id = '00000000-0000-4000-8000-000000000000';
      for (const [method, path] of [['GET', '/invitations'], ['POST', '/invitations'], ['POST', `/invitations/${id}/resend`], ['DELETE', `/invitations/${id}`]]) {
        const res = await call(method, path, { body: method === 'POST' ? {} : undefined });
        assert.equal(res.status, 401, `${method} ${path}`);
      }
    });

    test('the dashboard-origin rule covers the invitation endpoints', async () => {
      const body = { email: mail('origin'), isSuperAdmin: false, applications: ['epiwell'] };
      assert.equal((await call('POST', '/invitations', { as: users.super, body, origin: 'https://evil.example.com' })).status, 403);
      assert.equal((await call('POST', '/invitations', { as: users.super, body, origin: null })).status, 403);
      assert.equal((await call('POST', '/invitations/accept', { body: { token: 'x'.repeat(43), displayName: 'A', password: PASSWORD }, origin: 'https://evil.example.com' })).status, 403);
      assert.equal(await rowOf(body.email), undefined);
    });
  });

  // -------------------------------------------------------------- validation
  describe('input validation', () => {
    test('bad invitations are rejected before anything is stored', async () => {
      const bad = [
        { email: 'not-an-email', isSuperAdmin: false, applications: ['epiwell'] },
        { email: mail('v1'), isSuperAdmin: false, applications: [] },
        { email: mail('v2'), isSuperAdmin: false, applications: ['nope'] },
        { email: mail('v3'), isSuperAdmin: false, applications: ['epiwell', 'epiwell'] },
        { email: mail('v4'), isSuperAdmin: 'yes', applications: ['epiwell'] },
        { email: mail('v5'), isSuperAdmin: false, applications: ['epiwell'], displayName: 'x'.repeat(121) },
        { email: mail('v6'), isSuperAdmin: false, applications: ['epiwell'], extra: 1 },
      ];
      for (const body of bad) assert.equal((await invite(users.super, body)).status, 400, JSON.stringify(body));
      assert.equal(await rowOf(mail('v1')), undefined);
    });

    test('password and name rules on acceptance', async () => {
      const email = mail('pw');
      await invite(users.super, { email, isSuperAdmin: false, applications: ['epiwell'] });
      const token = lastToken();
      assert.equal((await accept(token, { password: 'short' })).status, 400);
      assert.equal((await accept(token, { password: 'x'.repeat(73) })).status, 400, 'over bcrypt\'s 72-byte limit');
      assert.equal((await accept(token, { password: email })).status, 400, 'not the email address');
      assert.equal((await accept(token, { displayName: '' })).status, 400);
      assert.equal((await accept(token, { displayName: 'bad\u0007name' })).status, 400);
      assert.equal((await rowOf(email)).status, 'pending', 'rejected attempts leave the invitation usable');
      assert.equal((await accept(token)).status, 201);
    });
  });

  // ---------------------------------------------------------------- delivery
  describe('email delivery', () => {
    test('an SMTP failure keeps the invitation and says so; Resend recovers', async () => {
      const email = mail('smtp-down');
      mailerFails = true;
      const res = await invite(users.super, { email, isSuperAdmin: false, applications: ['epiwell'] });
      mailerFails = false;
      assert.equal(res.status, 201);
      assert.equal(res.body.data.emailSent, false);
      assert.match(res.body.message, /could not be sent/);
      assert.ok(!JSON.stringify(res.body).includes('SMTP'));
      const retry = await call('POST', `/invitations/${res.body.data.invitation.id}/resend`, { as: users.super });
      assert.equal(retry.body.data.emailSent, true);
      assert.equal(sent.at(-1).to, email);
    });

    test('in production, missing SMTP refuses with 503 and stores nothing', async () => {
      const email = mail('no-smtp');
      const handlers = createInvitationHandlers({
        slugs: ['epiwell'], bySlug: new Map([['epiwell', { name: 'Epi Well' }]]),
        mailer: { enabled: false }, dashboardUrl: null, expiryHours: 24, isProduction: true,
      });
      const req = { admin: { ...users.super, isSuperAdmin: true, applications: ['epiwell'] }, body: { email, isSuperAdmin: false, applications: ['epiwell'] } };
      await assert.rejects(() => handlers.create(req, {}), (err) => err instanceof AppError && err.statusCode === 503);
      assert.equal(await rowOf(email), undefined);
    });

    test('the email escapes everything it renders', () => {
      const { html, text } = renderInvitationEmail({
        link: 'https://d.example.com/accept-invitation#token=abc"><script>',
        inviterName: '<img src=x onerror=alert(1)>',
        isSuperAdmin: false,
        websiteNames: ['A&B <b>'],
        expiresAt: new Date('2030-01-01T00:00:00Z'),
      });
      assert.ok(!html.includes('<script>') && !html.includes('<img') && !html.includes('<b>'));
      assert.ok(html.includes('&lt;img') && html.includes('A&amp;B &lt;b&gt;'));
      assert.ok(text.includes('24 hours'));
    });
  });

  // ------------------------------------------------ existing admins without a password
  describe('activating existing administrators who have no password', () => {
    test('the user list says who has no password', async () => {
      const legacy = await seedAdmin('legacy', { applications: ['epiwell', 'qaegis'], password: false });
      const items = (await call('GET', '/users', { as: users.super })).body.data.items;
      assert.equal(items.find((u) => u.id === legacy.id).hasPassword, false);
      assert.equal(items.find((u) => u.id === users.super.id).hasPassword, true);
      assert.ok(!JSON.stringify(items).includes('password_hash') && !JSON.stringify(items).includes('$2b$'));
      const login = await call('POST', '/login', { body: { email: legacy.email, password: PASSWORD } });
      assert.equal(login.status, 403, 'cannot sign in before activation');
    });

    test('only Super Admins can send an activation (a mailbox owner could otherwise take over any account)', async () => {
      const legacy = users.legacy;
      const before = sent.length;
      assert.equal((await activate(users['epiwell-admin'], legacy)).status, 403);
      assert.equal((await activate(users['all-sites-admin'], legacy)).status, 403);
      assert.equal((await call('POST', `/users/${legacy.id}/activation-invitation`, { body: {} })).status, 401);
      assert.equal(sent.length, before);
      assert.equal(await rowOf(legacy.email), undefined);
    });

    test('a Super Admin sends one: the email says nothing is granted, the account is not touched yet', async () => {
      const legacy = users.legacy;
      const res = await activate(users.super, legacy);
      assert.equal(res.status, 201);
      assert.equal(res.body.data.emailSent, true);
      assert.equal(res.body.data.invitation.purpose, 'activate');
      assert.equal(sent.at(-1).to, legacy.email);
      assert.match(sent.at(-1).text, /Your access does not change/);
      assert.ok(!/Website access|Super Admin:/.test(sent.at(-1).text), 'no access is offered');
      const row = await rowOf(legacy.email);
      assert.equal(row.purpose, 'activate');
      assert.equal(row.user_id, legacy.id);
      assert.equal(row.is_super_admin, false);
      assert.deepEqual(row.applications, []);
      assert.equal(row.token_hash, hashToken(lastToken()));
      assert.equal((await userRow(legacy.email)).has_password, false, 'nothing changes until the link is used');
      assert.equal((await activate(users.super, legacy)).status, 409, 'one live invitation per address');
    });

    test('the link shows the account and is activated by choosing a password; role, websites, name and status stay as they were', async () => {
      const legacy = users.legacy;
      const token = lastToken();
      const check = await validate(token);
      assert.equal(check.status, 200);
      assert.equal(check.body.data.purpose, 'activate');
      assert.equal(check.body.data.email, legacy.email);
      assert.equal(check.body.data.displayName, 'legacy');

      const before = await userRow(legacy.email);
      const accessBefore = (await database.query('SELECT application FROM platform_admin.admin_app_access WHERE user_id = $1 ORDER BY 1', [legacy.id])).rows;
      const res = await accept(token, { displayName: 'Someone Else' });
      assert.equal(res.status, 201);
      assert.match(res.body.message, /Password set/);
      const after = await userRow(legacy.email);
      assert.equal(after.has_password, true);
      assert.match(after.password_hash, /^\$2[aby]\$/);
      for (const field of ['id', 'email', 'display_name', 'is_super_admin', 'status', 'created_by', 'created_at']) {
        assert.deepEqual(after[field], before[field], `${field} must not change`);
      }
      assert.equal(after.display_name, 'legacy', 'an existing name is kept');
      assert.deepEqual((await database.query('SELECT application FROM platform_admin.admin_app_access WHERE user_id = $1 ORDER BY 1', [legacy.id])).rows, accessBefore);
      assert.equal((await database.query('SELECT count(*)::int n FROM platform_admin.admin_users WHERE email = $1', [legacy.email])).rows[0].n, 1, 'no duplicate account');
    });

    test('they can sign in afterwards with exactly their old access, and the link is single use', async () => {
      const legacy = users.legacy;
      const login = await call('POST', '/login', { body: { email: legacy.email, password: PASSWORD } });
      assert.equal(login.status, 200);
      const me = await call('GET', '/me', { as: legacy });
      assert.deepEqual(me.body.data.applications.map((a) => a.slug).sort(), ['epiwell', 'qaegis']);
      assert.equal(me.body.data.isSuperAdmin, false);
      assert.equal((await accept(lastToken())).status, 410);
      assert.equal((await validate(lastToken())).status, 410);
    });

    test('activation is audited against the account, with no secrets', async () => {
      const legacy = users.legacy;
      const created = (await database.query(
        `SELECT id FROM platform_admin.admin_invitations WHERE email = $1 ORDER BY created_at DESC LIMIT 1`, [legacy.email])).rows[0].id;
      const entries = await auditFor(created);
      assert.deepEqual(entries.map((e) => e.action), ['admin_invitation.created', 'admin_invitation.accepted']);
      assert.ok(entries.every((e) => e.details.purpose === 'activate'));
      assert.equal(entries[0].actor_id, users.super.id);
      assert.equal(entries[1].actor_id, legacy.id);
      const rows = (await database.query('SELECT target_user_id FROM platform_admin.audit_log WHERE details->>\'invitationId\' = $1', [created])).rows;
      assert.ok(rows.every((r) => r.target_user_id === legacy.id));
      assert.ok(!JSON.stringify(entries).includes(lastToken()) && !JSON.stringify(entries).includes(PASSWORD));
    });

    test('an account that already has a password, a disabled one, or an unknown one cannot be activated', async () => {
      assert.equal((await activate(users.super, users['epiwell-admin'])).status, 409, 'has a password');
      const off = await seedAdmin('legacy-off', { applications: ['epiwell'], password: false, status: 'disabled' });
      assert.equal((await activate(users.super, off)).status, 409, 'disabled');
      assert.equal((await activate(users.super, { id: '00000000-0000-4000-8000-000000000000' })).status, 404);
      assert.equal((await call('POST', '/users/not-a-uuid/activation-invitation', { as: users.super, body: {} })).status, 400);
      assert.equal(await rowOf(off.email), undefined);
    });

    test('a nameless account gets the name its owner chooses', async () => {
      const nameless = await seedAdmin('nameless', { applications: ['qaegis'], password: false, displayName: null });
      await activate(users.super, nameless);
      const token = lastToken();
      assert.equal((await validate(token)).body.data.displayName, null);
      assert.equal((await accept(token, { displayName: 'Chosen Name' })).status, 201);
      assert.equal((await userRow(nameless.email)).display_name, 'Chosen Name');
    });

    test('expired, revoked and resent activations follow the same rules as invitations', async () => {
      const a = await seedAdmin('legacy-states', { applications: ['epineon'], password: false });
      const created = await activate(users.super, a);
      const id = created.body.data.invitation.id;
      const first = lastToken();
      assert.equal((await call('POST', `/invitations/${id}/resend`, { as: users['epiwell-admin'] })).status, 404, 'not theirs');
      assert.equal((await call('POST', `/invitations/${id}/resend`, { as: users.super })).status, 200);
      const second = lastToken();
      assert.notEqual(first, second);
      assert.equal((await validate(first)).status, 404, 'the replaced link is dead');

      await database.query(`UPDATE platform_admin.admin_invitations SET expires_at = now() - interval '1 minute' WHERE id = $1`, [id]);
      assert.equal((await accept(second)).status, 410, 'expired');
      assert.equal((await call('POST', `/invitations/${id}/resend`, { as: users.super })).status, 200, 'an expired activation can be renewed');
      const third = lastToken();
      assert.equal((await call('DELETE', `/invitations/${id}`, { as: users.super })).status, 200);
      assert.equal((await accept(third)).status, 410, 'revoked');
      assert.equal((await userRow(a.email)).has_password, false);
    });

    test('if the account gets a password another way first, the link no longer works and overwrites nothing', async () => {
      const a = await seedAdmin('legacy-race', { applications: ['epiwell'], password: false });
      await activate(users.super, a);
      const token = lastToken();
      await database.query(`UPDATE platform_admin.admin_users SET password_hash = '$2b$12$' || repeat('x', 53) WHERE id = $1`, [a.id]);
      const hash = (await userRow(a.email)).password_hash;
      assert.equal((await accept(token)).status, 410);
      assert.equal((await userRow(a.email)).password_hash, hash, 'the existing password is untouched');
    });

    test('an activation dies if its sender stops being a Super Admin or the account is disabled', async () => {
      const sender = await seedAdmin('temp-super', { isSuperAdmin: true });
      const a = await seedAdmin('legacy-sender', { applications: ['epiwell'], password: false });
      await activate(sender, a);
      const token = lastToken();
      assert.equal((await validate(token)).status, 200);
      await database.query('UPDATE platform_admin.admin_users SET is_super_admin = false WHERE id = $1', [sender.id]);
      assert.equal((await validate(token)).status, 410, 'sender demoted');
      await database.query('UPDATE platform_admin.admin_users SET is_super_admin = true WHERE id = $1', [sender.id]);
      assert.equal((await validate(token)).status, 200);
      await database.query(`UPDATE platform_admin.admin_users SET status = 'disabled' WHERE id = $1`, [a.id]);
      assert.equal((await accept(token)).status, 410, 'account disabled');
      assert.equal((await userRow(a.email)).has_password, false);
    });

    test('activating a Super Admin keeps them a Super Admin; activating a website admin never makes them one', async () => {
      const boss = await seedAdmin('legacy-boss', { isSuperAdmin: true, password: false });
      await activate(users.super, boss);
      await accept(lastToken());
      assert.equal((await call('GET', '/me', { as: boss })).body.data.isSuperAdmin, true);
      const site = await seedAdmin('legacy-site', { applications: ['epineon', 'qaegis', 'epiwell'], password: false });
      await activate(users.super, site);
      await accept(lastToken());
      assert.equal((await userRow(site.email)).is_super_admin, false);
    });
  });

  // ------------------------------------------------------ account creation is invitation-only
  describe('POST /users no longer creates administrators', () => {
    const body = (name) => ({ email: mail(name), displayName: 'Direct', isSuperAdmin: true, applications: [] });
    const accounts = async () => (await database.query('SELECT count(*)::int n FROM platform_admin.admin_users')).rows[0].n;

    test('even a Super Admin gets 410 pointing at invitations, and nothing is created', async () => {
      const before = await accounts();
      const res = await call('POST', '/users', { as: users.super, body: body('bypass') });
      assert.equal(res.status, 410);
      assert.match(res.body.message, /invitation/i);
      assert.equal(await accounts(), before);
      assert.equal(await userRow(mail('bypass')), undefined);
    });

    test('website admins and anonymous callers are refused before that', async () => {
      assert.equal((await call('POST', '/users', { as: users['all-sites-admin'], body: body('bypass2') })).status, 403);
      assert.equal((await call('POST', '/users', { body: body('bypass3') })).status, 401);
      assert.equal((await call('POST', '/users', { as: users.super, body: body('bypass4'), origin: 'https://evil.example.com' })).status, 403);
      assert.equal(await userRow(mail('bypass2')), undefined);
    });

    test('the other administrator operations keep working, for Super Admins only', async () => {
      const victim = await seedAdmin('manage-me', { applications: ['epiwell'] });
      assert.equal((await call('GET', '/users', { as: users.super })).status, 200);
      assert.equal((await call('GET', '/users', { as: users['all-sites-admin'] })).status, 403);
      const patch = await call('PATCH', `/users/${victim.id}`, { as: users.super, body: { displayName: 'Renamed', applications: ['epiwell', 'qaegis'] } });
      assert.equal(patch.status, 200);
      assert.deepEqual(patch.body.data.applications, ['epiwell', 'qaegis']);
      assert.equal((await call('PATCH', `/users/${victim.id}`, { as: users['all-sites-admin'], body: { isSuperAdmin: true } })).status, 403);
      assert.equal((await call('PATCH', `/users/${victim.id}`, { as: users.super, body: { email: 'x@example.com' } })).status, 400, 'email cannot be changed');
      assert.equal((await call('DELETE', `/users/${victim.id}`, { as: users['all-sites-admin'] })).status, 403);
      assert.equal((await call('DELETE', `/users/${users.super.id}`, { as: users.super })).status, 409, 'cannot delete yourself');
      assert.equal((await call('DELETE', `/users/${victim.id}`, { as: users.super })).status, 204);
      assert.equal(await userRow(victim.email), undefined);
    });
  });

  // ------------------------------------------------------------ rate limiting
  describe('public endpoints are rate limited', () => {
    test('repeated token guesses get 429', async () => {
      const { createApp } = await import('../src/app.js');
      const { MemoryRateLimitStore } = await import('../src/shared/security/rateLimitStores.js');
      const { createCorsPolicy } = await import('../src/shared/security/cors.js');
      const limited = createApp({
        rateLimitStore: new MemoryRateLimitStore(),
        rateLimitSecret: 'r'.repeat(32),
        jwtSecret: SECRET,
        corsPolicy: createCorsPolicy({ adminOrigins: [ORIGIN] }),
        mailer,
        dashboardUrl: 'https://dashboard.example.com',
      }).listen(0);
      await new Promise((resolve) => limited.once('listening', resolve));
      try {
        const statuses = [];
        for (let i = 0; i < 65; i += 1) {
          const res = await fetch(`http://127.0.0.1:${limited.address().port}/api/v1/admin/invitations/validate`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: ORIGIN },
            body: JSON.stringify({ token: randomBytes(32).toString('base64url') }),
          });
          statuses.push(res.status);
        }
        assert.ok(statuses.slice(0, 60).every((s) => s === 404));
        assert.ok(statuses.slice(60).every((s) => s === 429), `statuses: ${statuses.slice(58).join(',')}`);
      } finally {
        await new Promise((resolve) => limited.close(resolve));
      }
    });
  });
});
