/**
 * Invitation email. Every dynamic value is HTML-escaped; the link carries the
 * token in the URL fragment so it is never sent to any server in a request line,
 * log or Referer header.
 */
const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function invitationLink(dashboardUrl, token) {
  return `${dashboardUrl.replace(/\/+$/, '')}/accept-invitation#token=${encodeURIComponent(token)}`;
}

/**
 * @param {{ purpose?: 'invite'|'activate', link: string, inviterName: string, isSuperAdmin: boolean, websiteNames: string[], expiresAt: Date }} input
 */
export function renderInvitationEmail({ purpose = 'invite', link, inviterName, isSuperAdmin, websiteNames, expiresAt }) {
  if (purpose === 'activate') return renderActivationEmail({ link, inviterName, expiresAt });
  const access = isSuperAdmin
    ? 'Super Admin: full access to every website, administrator management and the audit log'
    : `Website access: ${websiteNames.join(', ')}`;
  const expires = expiresAt.toUTCString();

  const text = [
    'You have been invited to the EPI Dashboard.',
    '',
    `${inviterName} invited you as an administrator.`,
    access,
    '',
    'Set your name and password to activate your account:',
    link,
    '',
    `This link works once and expires on ${expires} (24 hours).`,
    'If you were not expecting this invitation, ignore this email: nothing happens unless the link is used.',
  ].join('\n');

  const html = `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f4f1fb;font-family:Arial,Helvetica,sans-serif;color:#111">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center">
    <table role="presentation" width="520" cellspacing="0" cellpadding="0" style="max-width:520px;background:#fff;border-radius:12px;padding:32px">
      <tr><td>
        <h1 style="margin:0 0 16px;font-size:20px">You have been invited to the EPI Dashboard</h1>
        <p style="margin:0 0 16px;line-height:1.5">${escapeHtml(inviterName)} invited you as an administrator.</p>
        <p style="margin:0 0 24px;padding:12px 16px;background:#f4f1fb;border-radius:8px;line-height:1.5"><strong>${escapeHtml(access)}</strong></p>
        <p style="margin:0 0 24px"><a href="${escapeHtml(link)}" style="display:inline-block;padding:12px 20px;background:#111;color:#fff;text-decoration:none;border-radius:8px">Set your password and activate your account</a></p>
        <p style="margin:0 0 8px;font-size:13px;color:#555">If the button does not work, copy this link into your browser:</p>
        <p style="margin:0 0 24px;font-size:12px;word-break:break-all;color:#555">${escapeHtml(link)}</p>
        <p style="margin:0;font-size:13px;color:#555;line-height:1.5">This link works once and expires on ${escapeHtml(expires)} (24 hours). If you were not expecting this invitation, ignore this email: nothing happens unless the link is used.</p>
      </td></tr>
    </table>
  </td></tr></table>
</body></html>`;

  return { subject: 'You have been invited to the EPI Dashboard', text, html };
}

/** For an EXISTING administrator who has no password yet: nothing about their access changes. */
function renderActivationEmail({ link, inviterName, expiresAt }) {
  const expires = expiresAt.toUTCString();
  const text = [
    'Set your password for the EPI Dashboard.',
    '',
    `${inviterName} asked you to finish setting up your existing administrator account.`,
    'Your access does not change.',
    '',
    'Choose your password here:',
    link,
    '',
    `This link works once and expires on ${expires} (24 hours).`,
    'If you were not expecting this email, ignore it: nothing happens unless the link is used.',
  ].join('\n');

  const html = `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f4f1fb;font-family:Arial,Helvetica,sans-serif;color:#111">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center">
    <table role="presentation" width="520" cellspacing="0" cellpadding="0" style="max-width:520px;background:#fff;border-radius:12px;padding:32px">
      <tr><td>
        <h1 style="margin:0 0 16px;font-size:20px">Set your password for the EPI Dashboard</h1>
        <p style="margin:0 0 16px;line-height:1.5">${escapeHtml(inviterName)} asked you to finish setting up your existing administrator account. Your access does not change.</p>
        <p style="margin:0 0 24px"><a href="${escapeHtml(link)}" style="display:inline-block;padding:12px 20px;background:#111;color:#fff;text-decoration:none;border-radius:8px">Choose your password</a></p>
        <p style="margin:0 0 8px;font-size:13px;color:#555">If the button does not work, copy this link into your browser:</p>
        <p style="margin:0 0 24px;font-size:12px;word-break:break-all;color:#555">${escapeHtml(link)}</p>
        <p style="margin:0;font-size:13px;color:#555;line-height:1.5">This link works once and expires on ${escapeHtml(expires)} (24 hours). If you were not expecting this email, ignore it: nothing happens unless the link is used.</p>
      </td></tr>
    </table>
  </td></tr></table>
</body></html>`;

  return { subject: 'Set your password for the EPI Dashboard', text, html };
}
