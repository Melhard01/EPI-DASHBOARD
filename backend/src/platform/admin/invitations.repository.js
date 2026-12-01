/**
 * Administrator invitations (platform_admin.admin_invitations).
 *
 * Two purposes:
 *   invite    creates a NEW admin account with the invited access when accepted
 *   activate  sets the password of an EXISTING account that has none; nothing else about
 *             that account (role, websites, status) is touched
 *
 * Only the SHA-256 hash of each token is stored. Every state change and its audit entry
 * share one transaction. Permission rules are enforced here, in the one place every caller
 * passes through, not only in the HTTP layer.
 */
import { AppError } from '../../shared/utils/AppError.js';
import { database } from '../../shared/database/index.js';
import { generateToken, hashToken } from '../../shared/security/invitationToken.js';
import { insertAudit } from './audit.repository.js';
import { validateInvitationPermissions } from './permissions.js';

const SELECT = `
  SELECT i.id, i.email, i.display_name, i.is_super_admin, i.applications, i.purpose, i.user_id, i.status, i.expires_at,
         i.invited_by, i.send_count, i.last_sent_at, i.created_at, i.accepted_at,
         u.email AS invited_by_email,
         CASE WHEN i.status = 'pending' AND i.expires_at <= now() THEN 'expired' ELSE i.status END AS effective_status
  FROM platform_admin.admin_invitations i
  LEFT JOIN platform_admin.admin_users u ON u.id = i.invited_by`;

const iso = (v) => (v ? v.toISOString() : null);

export function toInvitationDto(r) {
  return {
    id: r.id,
    email: r.email,
    purpose: r.purpose,
    displayName: r.display_name,
    isSuperAdmin: r.is_super_admin,
    applications: r.applications,
    status: r.effective_status,
    expiresAt: iso(r.expires_at),
    invitedBy: r.invited_by ? { id: r.invited_by, email: r.invited_by_email } : null,
    sendCount: r.send_count,
    lastSentAt: iso(r.last_sent_at),
    createdAt: iso(r.created_at),
    acceptedAt: iso(r.accepted_at),
  };
}

async function fetchDto(client, id) {
  const { rows } = await client.query(`${SELECT} WHERE i.id = $1`, [id]);
  return rows[0] ? toInvitationDto(rows[0]) : null;
}

const notFound = () => new AppError('Invitation not found', 404);
const stale = () => new AppError('This invitation is no longer valid. Ask for a new one.', 410);

/** An admin sees (and may resend/revoke) only invitations they sent; Super Admins see all. */
function assertVisible(actor, row) {
  if (!row || (!actor.isSuperAdmin && row.invited_by !== actor.id)) throw notFound();
}

/** Setting someone else's password by email link is account takeover for whoever owns that
 *  mailbox, so only Super Admins may start an activation. */
function assertMayActivate(actor) {
  if (!actor.isSuperAdmin) throw new AppError('Only Super Admins can send account activation invitations', 403);
}

/** The account an activation is for must still exist, be active, and have no password. */
async function loadActivatable(client, userId, { lock = false } = {}) {
  const { rows } = await client.query(
    `SELECT id, email, display_name, status, (password_hash IS NOT NULL) AS has_password, is_super_admin
       FROM platform_admin.admin_users WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`,
    [userId],
  );
  return rows[0] ?? null;
}

/**
 * @param {{email: string, displayName: string|null, isSuperAdmin: boolean, applications: string[]}} fields validated input
 * @param {{id: string, isSuperAdmin: boolean, applications: string[]}} inviter the authenticated admin
 * @returns {Promise<{ invitation: object, token: string }>} the token is returned ONCE, for the email
 */
export async function createInvitation(fields, inviter, { expiryHours }) {
  validateInvitationPermissions(inviter, fields.isSuperAdmin, fields.applications);
  const token = generateToken();

  try {
    return await database.withTransaction(async (client) => {
      // Stale pending invitations no longer block a new one.
      await client.query(
        `UPDATE platform_admin.admin_invitations SET status = 'expired'
         WHERE email = $1 AND status = 'pending' AND expires_at <= now()`,
        [fields.email],
      );
      const existing = await client.query('SELECT 1 FROM platform_admin.admin_users WHERE email = $1', [fields.email]);
      if (existing.rowCount > 0) throw new AppError('An administrator with this email already exists', 409);

      const { rows } = await client.query(
        `INSERT INTO platform_admin.admin_invitations
           (email, display_name, is_super_admin, applications, token_hash, expires_at, invited_by)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(hours => $6), $7)
         RETURNING id`,
        [fields.email, fields.displayName, fields.isSuperAdmin, fields.applications, hashToken(token), expiryHours, inviter.id],
      );
      const id = rows[0].id;
      await insertAudit(client, {
        actorId: inviter.id,
        action: 'admin_invitation.created',
        details: { invitationId: id, purpose: 'invite', email: fields.email, isSuperAdmin: fields.isSuperAdmin, applications: fields.applications },
      });
      return { invitation: await fetchDto(client, id), token };
    });
  } catch (err) {
    if (err.code === '23505') {
      throw new AppError('An invitation for this email is already pending. Resend or revoke it instead.', 409);
    }
    throw err;
  }
}

/**
 * Invites an EXISTING administrator who has no password to set one. Super Admins only.
 * The account itself is not modified until the recipient completes the link.
 */
export async function createActivationInvitation(userId, inviter, { expiryHours }) {
  assertMayActivate(inviter);
  const token = generateToken();
  try {
    return await database.withTransaction(async (client) => {
      const user = await loadActivatable(client, userId, { lock: true });
      if (!user) throw new AppError('Admin user not found', 404);
      if (user.status !== 'active') throw new AppError('This account is disabled. Enable it before sending an activation email.', 409);
      if (user.has_password) throw new AppError('This administrator already has a password', 409);

      await client.query(
        `UPDATE platform_admin.admin_invitations SET status = 'expired'
         WHERE email = $1 AND status = 'pending' AND expires_at <= now()`,
        [user.email],
      );
      const { rows } = await client.query(
        `INSERT INTO platform_admin.admin_invitations
           (email, purpose, user_id, token_hash, expires_at, invited_by)
         VALUES ($1, 'activate', $2, $3, now() + make_interval(hours => $4), $5)
         RETURNING id`,
        [user.email, user.id, hashToken(token), expiryHours, inviter.id],
      );
      const id = rows[0].id;
      await insertAudit(client, {
        actorId: inviter.id,
        action: 'admin_invitation.created',
        targetUserId: user.id,
        details: { invitationId: id, purpose: 'activate', email: user.email },
      });
      return { invitation: await fetchDto(client, id), token };
    });
  } catch (err) {
    if (err.code === '23505') {
      throw new AppError('An invitation for this email is already pending. Resend or revoke it instead.', 409);
    }
    throw err;
  }
}

export async function listInvitations(actor, { status = 'pending' } = {}) {
  const params = [];
  const where = [];
  if (!actor.isSuperAdmin) {
    params.push(actor.id);
    where.push(`i.invited_by = $${params.length}`);
  }
  if (status === 'pending') where.push(`i.status = 'pending' AND i.expires_at > now()`);
  const { rows } = await database.query(
    `${SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY i.created_at DESC, i.id DESC LIMIT 200`,
    params,
  );
  return rows.map(toInvitationDto);
}

/** Rotates the token (the old link stops working) and restarts the 24-hour window. */
export async function resendInvitation(id, actor, { expiryHours }) {
  const token = generateToken();
  try {
    return await database.withTransaction(async (client) => {
      const { rows } = await client.query(
        'SELECT * FROM platform_admin.admin_invitations WHERE id = $1 FOR UPDATE', [id],
      );
      const row = rows[0];
      assertVisible(actor, row);
      if (row.status === 'accepted') throw new AppError('This invitation was already accepted', 409);
      if (row.status === 'revoked') throw new AppError('This invitation was revoked. Create a new one instead.', 409);

      if (row.purpose === 'activate') {
        assertMayActivate(actor);
        const user = await loadActivatable(client, row.user_id, { lock: true });
        if (!user || user.status !== 'active') throw new AppError('This account is no longer eligible for activation', 409);
        if (user.has_password) throw new AppError('This administrator already has a password', 409);
      } else {
        // The resender must still hold everything the invitation grants.
        validateInvitationPermissions(actor, row.is_super_admin, row.applications);
        const exists = await client.query('SELECT 1 FROM platform_admin.admin_users WHERE email = $1', [row.email]);
        if (exists.rowCount > 0) throw new AppError('An administrator with this email already exists', 409);
      }

      await client.query(
        `UPDATE platform_admin.admin_invitations
            SET token_hash = $2, status = 'pending', expires_at = now() + make_interval(hours => $3),
                send_count = send_count + 1, last_sent_at = now()
          WHERE id = $1`,
        [id, hashToken(token), expiryHours],
      );
      await insertAudit(client, {
        actorId: actor.id,
        action: 'admin_invitation.resent',
        targetUserId: row.user_id,
        details: { invitationId: id, purpose: row.purpose, email: row.email, isSuperAdmin: row.is_super_admin, applications: row.applications },
      });
      return { invitation: await fetchDto(client, id), token };
    });
  } catch (err) {
    if (err.code === '23505') throw new AppError('An invitation for this email is already pending.', 409);
    throw err;
  }
}

export async function revokeInvitation(id, actor) {
  return database.withTransaction(async (client) => {
    const { rows } = await client.query(
      'SELECT * FROM platform_admin.admin_invitations WHERE id = $1 FOR UPDATE', [id],
    );
    const row = rows[0];
    assertVisible(actor, row);
    if (row.status === 'accepted') throw new AppError('This invitation was already accepted and cannot be revoked', 409);
    if (row.status !== 'revoked') {
      await client.query(
        `UPDATE platform_admin.admin_invitations SET status = 'revoked', revoked_at = now(), revoked_by = $2 WHERE id = $1`,
        [id, actor.id],
      );
      await insertAudit(client, {
        actorId: actor.id,
        action: 'admin_invitation.revoked',
        targetUserId: row.user_id,
        details: { invitationId: id, purpose: row.purpose, email: row.email },
      });
    }
    return fetchDto(client, id);
  });
}

/** The inviter must still be an active admin who holds everything the invitation grants. */
async function inviterStillAllowed(client, row) {
  if (!row.invited_by) return false;
  const { rows } = await client.query(
    `SELECT u.status, u.is_super_admin,
            COALESCE(array_agg(a.application) FILTER (WHERE a.application IS NOT NULL), '{}') AS applications
       FROM platform_admin.admin_users u
       LEFT JOIN platform_admin.admin_app_access a ON a.user_id = u.id
      WHERE u.id = $1 GROUP BY u.id`,
    [row.invited_by],
  );
  const inviter = rows[0];
  if (!inviter || inviter.status !== 'active') return false;
  if (inviter.is_super_admin) return true;
  if (row.purpose === 'activate') return false; // only a Super Admin can start (and keep alive) an activation
  return !row.is_super_admin && row.applications.every((a) => inviter.applications.includes(a));
}

/** Throws a specific, token-holder-safe error unless the row can be accepted right now. */
async function assertAcceptable(client, row, { lock = false } = {}) {
  if (!row) throw new AppError('Invitation not found', 404);
  if (row.status === 'accepted') throw new AppError('This invitation has already been used', 410);
  if (row.status === 'revoked') throw new AppError('This invitation was revoked', 410);
  if (row.status === 'expired' || row.expires_at <= new Date()) throw new AppError('This invitation has expired', 410);
  if (!(await inviterStillAllowed(client, row))) throw stale();
  if (row.purpose === 'activate') {
    const user = await loadActivatable(client, row.user_id, { lock });
    if (!user || user.status !== 'active') throw stale();
    if (user.has_password) throw new AppError('This account is already activated', 410);
    return { user };
  }
  return { user: null };
}

/** Read-only check used by the accept page before it shows the form. */
export async function validateInvitationToken(token) {
  return database.withTransaction(async (client) => {
    const { rows } = await client.query(
      'SELECT * FROM platform_admin.admin_invitations WHERE token_hash = $1', [hashToken(token)],
    );
    const row = rows[0];
    const { user } = await assertAcceptable(client, row);
    return {
      purpose: row.purpose,
      email: row.email,
      // For an activation the existing name is kept; the page asks only if there is none.
      displayName: user ? user.display_name : row.display_name,
      isSuperAdmin: user ? user.is_super_admin : row.is_super_admin,
      applications: row.applications,
      expiresAt: iso(row.expires_at),
    };
  });
}

/**
 * Completes an invitation, atomically. Email, role and websites come ONLY from the stored
 * invitation, never from the request.
 *   invite    creates the account
 *   activate  sets the password of the existing account (name only if it has none)
 * @param {string} passwordHash already-hashed password (bcrypt is slow: hashed before the lock)
 */
export async function acceptInvitation(token, { displayName, passwordHash }, { knownApplications }) {
  try {
    return await database.withTransaction(async (client) => {
      const { rows } = await client.query(
        'SELECT * FROM platform_admin.admin_invitations WHERE token_hash = $1 FOR UPDATE', [hashToken(token)],
      );
      const row = rows[0];
      const { user: existing } = await assertAcceptable(client, row, { lock: true });

      if (row.purpose === 'activate') {
        const { rows: updated } = await client.query(
          `UPDATE platform_admin.admin_users
              SET password_hash = $2, display_name = COALESCE(display_name, $3)
            WHERE id = $1 AND password_hash IS NULL AND status = 'active'
        RETURNING id, email, display_name, is_super_admin`,
          [existing.id, passwordHash, displayName],
        );
        if (updated.length !== 1) throw stale();
        await client.query(
          `UPDATE platform_admin.admin_invitations
              SET status = 'accepted', accepted_at = now(), accepted_user_id = $2 WHERE id = $1`,
          [row.id, existing.id],
        );
        await insertAudit(client, {
          actorId: existing.id,
          action: 'admin_invitation.accepted',
          targetUserId: existing.id,
          details: { invitationId: row.id, purpose: 'activate', invitedBy: row.invited_by },
        });
        return { id: existing.id, email: updated[0].email, displayName: updated[0].display_name, isSuperAdmin: updated[0].is_super_admin, applications: [] };
      }

      // Websites that no longer exist in this deployment are dropped; nothing left = nothing to grant.
      const applications = row.applications.filter((a) => knownApplications.includes(a));
      if (!row.is_super_admin && applications.length === 0) throw stale();

      const created = await client.query(
        `INSERT INTO platform_admin.admin_users (email, display_name, is_super_admin, status, created_by, password_hash)
         VALUES ($1, $2, $3, 'active', $4, $5) RETURNING id, email, display_name, is_super_admin`,
        [row.email, displayName, row.is_super_admin, row.invited_by, passwordHash],
      );
      const user = created.rows[0];
      for (const application of applications) {
        await client.query(
          'INSERT INTO platform_admin.admin_app_access (user_id, application, granted_by) VALUES ($1, $2, $3)',
          [user.id, application, row.invited_by],
        );
      }
      await client.query(
        `UPDATE platform_admin.admin_invitations
            SET status = 'accepted', accepted_at = now(), accepted_user_id = $2 WHERE id = $1`,
        [row.id, user.id],
      );
      await insertAudit(client, {
        actorId: user.id,
        action: 'admin_invitation.accepted',
        targetUserId: user.id,
        details: { invitationId: row.id, purpose: 'invite', invitedBy: row.invited_by, isSuperAdmin: row.is_super_admin, applications },
      });
      return { id: user.id, email: user.email, displayName: user.display_name, isSuperAdmin: user.is_super_admin, applications };
    });
  } catch (err) {
    if (err.code === '23505') throw new AppError('An administrator with this email already exists', 409);
    throw err;
  }
}
