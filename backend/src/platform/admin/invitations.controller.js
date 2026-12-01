/**
 * HTTP handlers for administrator invitations. Validation and delivery live here;
 * state changes and permission rules live in invitations.repository.js.
 *
 * Public (no session; the secret token is the credential): validate, accept.
 * Protected (any active admin, scoped by what THEY may grant): list, create, resend, revoke.
 */
import { AppError } from '../../shared/utils/AppError.js';
import { sendSuccess } from '../../shared/utils/response.js';
import { logger } from '../../shared/utils/logger.js';
import { hashPassword } from '../../shared/security/passwordHash.js';
import { isValidTokenFormat } from '../../shared/security/invitationToken.js';
import { invitationLink, renderInvitationEmail } from '../../shared/email/invitationEmail.js';
import { isUuid, param, parseQuery, requireBodyKeys } from './params.js';
import {
  acceptInvitation,
  createActivationInvitation,
  createInvitation,
  listInvitations,
  resendInvitation,
  revokeInvitation,
  validateInvitationToken,
} from './invitations.repository.js';

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const PASSWORD_MIN = 10;
const PASSWORD_MAX_BYTES = 72; // bcrypt ignores everything after 72 bytes

const invalid = (field, code, message) => new AppError('Validation failed', 400, [{ field, code, message }]);

function cleanDisplayName(value, { required }) {
  if (value === undefined || value === null || value === '') {
    if (required) throw invalid('displayName', 'required', 'Name is required');
    return null;
  }
  if (typeof value !== 'string' || value.trim() === '' || value.trim().length > 120 || CONTROL_CHARS.test(value)) {
    throw invalid('displayName', 'invalid_value', 'Must be 1-120 printable characters');
  }
  return value.trim();
}

export function createInvitationHandlers({ slugs, bySlug, mailer, dashboardUrl, expiryHours, isProduction }) {
  const websiteNames = (applications) => applications.map((slug) => bySlug.get(slug)?.name ?? slug);

  /** Checked BEFORE anything is stored or rotated, so a misconfigured server leaves no orphan invitation. */
  function ensureDeliverable() {
    if ((!mailer.enabled || !dashboardUrl) && isProduction) {
      throw new AppError('Invitation email is not configured on the server', 503);
    }
  }

  /** Awaited: the serverless function is frozen once the response is sent. Never throws. */
  async function deliver({ invitation, token, actor }) {
    const link = dashboardUrl ? invitationLink(dashboardUrl, token) : null;
    if (!mailer.enabled || !link) {
      // Development only (production is refused earlier): the link goes to the local log.
      logger.info('invitation email skipped: SMTP not configured', { invitationId: invitation.id, link });
      return false;
    }
    try {
      await mailer.send({
        to: invitation.email,
        ...renderInvitationEmail({
          purpose: invitation.purpose,
          link,
          inviterName: actor.displayName || actor.email,
          isSuperAdmin: invitation.isSuperAdmin,
          websiteNames: websiteNames(invitation.applications),
          expiresAt: new Date(invitation.expiresAt),
        }),
      });
      return true;
    } catch {
      return false; // mailer already logged the reason code
    }
  }

  const idOf = (req) => {
    if (!isUuid(req.params.id)) throw new AppError('Invalid invitation ID', 400);
    return req.params.id.toLowerCase();
  };

  return {
    // ---------------------------------------------------------------- protected
    async list(req, res) {
      const q = parseQuery(req.query, { status: param.oneOf(['pending', 'all'], 'pending') });
      const items = await listInvitations(req.admin, { status: q.status });
      return sendSuccess(res, { message: 'Invitations retrieved', data: { data: { items } } });
    },

    async create(req, res) {
      const body = requireBodyKeys(req.body, ['email', 'displayName', 'isSuperAdmin', 'applications'], { requireOne: false });

      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (!EMAIL_PATTERN.test(email) || email.length > 254) throw invalid('email', 'invalid_email', 'Must be a valid email address');

      const isSuperAdmin = body.isSuperAdmin ?? false;
      if (typeof isSuperAdmin !== 'boolean') throw invalid('isSuperAdmin', 'invalid_type', 'Must be true or false');

      const requested = body.applications ?? [];
      if (!Array.isArray(requested) || requested.some((s) => !slugs.includes(s)) || new Set(requested).size !== requested.length) {
        throw invalid('applications', 'invalid_value', `Must be a list of: ${slugs.join(', ')}`);
      }
      // A Super Admin already has every website; granting all three sites never makes someone Super Admin.
      const applications = isSuperAdmin ? [] : [...requested];
      if (!isSuperAdmin && applications.length === 0) {
        throw invalid('applications', 'required', 'Grant at least one website or Super Admin');
      }

      ensureDeliverable();
      const { invitation, token } = await createInvitation(
        { email, displayName: cleanDisplayName(body.displayName, { required: false }), isSuperAdmin, applications },
        req.admin,
        { expiryHours },
      );
      const emailSent = await deliver({ invitation, token, actor: req.admin });
      return sendSuccess(res, {
        statusCode: 201,
        message: emailSent ? 'Invitation sent' : 'Invitation created, but the email could not be sent. Use Resend to try again.',
        data: { data: { invitation, emailSent } },
      });
    },

    /** Super Admin only (enforced in the router and the repository): password-setup link for an existing admin. */
    async activate(req, res) {
      if (!isUuid(req.params.id)) throw new AppError('Invalid user ID', 400);
      requireBodyKeys(req.body ?? {}, [], { requireOne: false });
      ensureDeliverable();
      const { invitation, token } = await createActivationInvitation(req.params.id.toLowerCase(), req.admin, { expiryHours });
      const emailSent = await deliver({ invitation, token, actor: req.admin });
      return sendSuccess(res, {
        statusCode: 201,
        message: emailSent ? 'Activation email sent' : 'Activation created, but the email could not be sent. Use Resend to try again.',
        data: { data: { invitation, emailSent } },
      });
    },

    async resend(req, res) {
      const id = idOf(req);
      ensureDeliverable();
      const { invitation, token } = await resendInvitation(id, req.admin, { expiryHours });
      const emailSent = await deliver({ invitation, token, actor: req.admin });
      return sendSuccess(res, {
        message: emailSent ? 'Invitation resent' : 'The invitation was renewed, but the email could not be sent. Try again.',
        data: { data: { invitation, emailSent } },
      });
    },

    async revoke(req, res) {
      const invitation = await revokeInvitation(idOf(req), req.admin);
      return sendSuccess(res, { message: 'Invitation revoked', data: { data: { invitation } } });
    },

    // ------------------------------------------------------------------- public
    async validate(req, res) {
      const body = requireBodyKeys(req.body, ['token']);
      if (!isValidTokenFormat(body.token)) throw new AppError('Invitation not found', 404);
      const invitation = await validateInvitationToken(body.token);
      return sendSuccess(res, {
        message: 'Invitation is valid',
        data: {
          data: {
            purpose: invitation.purpose,
            email: invitation.email,
            displayName: invitation.displayName,
            isSuperAdmin: invitation.isSuperAdmin,
            applications: invitation.applications.map((slug) => ({ slug, name: bySlug.get(slug)?.name ?? slug })),
            expiresAt: invitation.expiresAt,
          },
        },
      });
    },

    async accept(req, res) {
      const body = requireBodyKeys(req.body, ['token', 'displayName', 'password'], { requireOne: false });
      if (!isValidTokenFormat(body.token)) throw new AppError('Invitation not found', 404);
      const password = body.password;
      if (typeof password !== 'string' || password.length < PASSWORD_MIN) {
        throw invalid('password', 'too_short', `Password must be at least ${PASSWORD_MIN} characters`);
      }
      if (Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_BYTES) {
        throw invalid('password', 'too_long', `Password must be at most ${PASSWORD_MAX_BYTES} bytes`);
      }

      // Cheap read-only check first: bcrypt is deliberately slow, so bad tokens must not reach it.
      const invitation = await validateInvitationToken(body.token);
      // A new account needs a name; an existing one keeps the name it has.
      const displayName = cleanDisplayName(body.displayName, { required: invitation.purpose === 'invite' });
      if (password.toLowerCase() === invitation.email) {
        throw invalid('password', 'weak', 'Password must not be your email address');
      }
      const user = await acceptInvitation(
        body.token,
        { displayName, passwordHash: await hashPassword(password) },
        { knownApplications: slugs },
      );
      return sendSuccess(res, {
        statusCode: 201,
        message: invitation.purpose === 'activate' ? 'Password set. You can now sign in.' : 'Account created. You can now sign in.',
        data: { data: { email: user.email, displayName: user.displayName } },
      });
    },
  };
}
