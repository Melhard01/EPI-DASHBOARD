import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CheckCircle2 } from 'lucide-react';
import { api } from '../api/endpoints.js';
import Button from '../components/ui/Button.jsx';
import { TextInput } from '../components/ui/Field.jsx';
import { InlineError, Skeleton } from '../components/ui/States.jsx';
import { formatDateTime } from '../lib/format.js';

const PASSWORD_MIN = 10;

// The link is /accept-invitation#token=...: a fragment is never sent to any server. It is
// read once and removed from the address bar. Kept at module level because React StrictMode
// runs initializers twice, and the second run would otherwise find the fragment already gone.
let rememberedToken = null;
function readToken() {
  const fresh = new URLSearchParams(window.location.hash.replace(/^#/, '')).get('token')
    || new URLSearchParams(window.location.search).get('token');
  if (fresh) {
    rememberedToken = fresh;
    window.history.replaceState(null, '', window.location.pathname);
  }
  return rememberedToken ?? '';
}

function Shell({ title, subtitle, children }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-surface-2 px-4 py-8">
      <div className="w-full max-w-md rounded-2xl border border-line bg-surface p-6 shadow-sm sm:p-8">
        <div className="mb-6 text-center">
          <h1 className="text-xl font-semibold sm:text-2xl">{title}</h1>
          {subtitle && <p className="mt-2 text-sm text-muted">{subtitle}</p>}
        </div>
        {children}
      </div>
    </div>
  );
}

export default function AcceptInvitation() {
  const navigate = useNavigate();
  const [token] = useState(readToken);
  // The token lives in component state from here on; do not keep a second copy once the page is left.
  useEffect(() => () => { rememberedToken = null; }, []);
  const [form, setForm] = useState({ displayName: null, password: '', confirm: '' });
  const [localError, setLocalError] = useState(null);

  const check = useQuery({
    queryKey: ['invitation-check', token],
    queryFn: ({ signal }) => api.invitations.validate(token, signal),
    enabled: Boolean(token),
    retry: false,
    staleTime: Infinity,
  });

  const accept = useMutation({
    mutationFn: () => {
      const askedName = check.data?.purpose !== 'activate' || !check.data?.displayName;
      const name = (form.displayName ?? check.data?.displayName ?? '').trim();
      return api.invitations.accept({ token, ...(askedName && name ? { displayName: name } : {}), password: form.password });
    },
  });

  if (!token) {
    return (
      <Shell title="Invitation link incomplete" subtitle="Open the link from your invitation email again, exactly as it was sent.">
        <Button variant="primary" className="w-full" onClick={() => navigate('/login')}>Go to sign in</Button>
      </Shell>
    );
  }

  if (check.isPending) {
    return (
      <Shell title="Checking your invitation…">
        <div className="space-y-3" role="status" aria-label="Checking invitation"><Skeleton className="h-10" /><Skeleton className="h-24" /></div>
      </Shell>
    );
  }

  if (check.isError) {
    return (
      <Shell title="This invitation cannot be used" subtitle={check.error.isNetwork ? undefined : 'Ask the administrator who invited you to send a new one.'}>
        <InlineError>{check.error.message}</InlineError>
        <Button variant="primary" className="mt-4 w-full" onClick={() => navigate('/login')}>Go to sign in</Button>
      </Shell>
    );
  }

  if (accept.isSuccess) {
    return (
      <Shell title="Account activated">
        <div className="flex flex-col items-center gap-4 text-center">
          <CheckCircle2 className="h-10 w-10 text-emerald-600" aria-hidden="true" />
          <p className="text-sm">You can now sign in as <strong>{check.data.email}</strong> with the password you chose.</p>
          <Button variant="primary" className="w-full" onClick={() => navigate('/login')}>Go to sign in</Button>
        </div>
      </Shell>
    );
  }

  const invitation = check.data;
  // Activation: an existing account sets its password. Access is unchanged; the name is asked only if there is none.
  const activating = invitation.purpose === 'activate';
  const askName = !activating || !invitation.displayName;
  const fieldErrors = accept.error?.fieldErrors ?? {};
  const generalError = localError ?? (accept.error && Object.keys(fieldErrors).length === 0 ? accept.error.message : null);

  const submit = (event) => {
    event.preventDefault();
    setLocalError(null);
    if (form.password.length < PASSWORD_MIN) return setLocalError(`Password must be at least ${PASSWORD_MIN} characters.`);
    if (form.password !== form.confirm) return setLocalError('The two passwords do not match.');
    accept.mutate();
  };

  return (
    <Shell
      title={activating ? 'Set your password' : 'Create your administrator account'}
      subtitle={activating ? 'Choose a password to finish setting up your account.' : 'You were invited to the EPI Dashboard.'}
    >
      <div className="mb-5 rounded-lg bg-surface-2 p-4 text-sm">
        <p><span className="text-muted">Email: </span><strong>{invitation.email}</strong></p>
        <p className="mt-1">
          <span className="text-muted">Access: </span>
          {activating
            ? 'Unchanged'
            : invitation.isSuperAdmin
              ? 'Super Admin (every website, administrators and the audit log)'
              : invitation.applications.map((a) => a.name).join(', ')}
        </p>
        <p className="mt-1 text-xs text-muted">Valid until {formatDateTime(invitation.expiresAt)}. The link works once.</p>
      </div>

      <form onSubmit={submit} className="space-y-4">
        <InlineError>{generalError}</InlineError>
        {askName && (
          <TextInput
            label="Your name"
            required={!activating}
            maxLength={120}
            autoComplete="name"
            value={form.displayName ?? invitation.displayName ?? ''}
            onChange={(e) => setForm((f) => ({ ...f, displayName: e.target.value }))}
            error={fieldErrors.displayName}
            disabled={accept.isPending}
          />
        )}
        <TextInput
          label="Password"
          type="password"
          required
          autoComplete="new-password"
          value={form.password}
          onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))}
          hint={`At least ${PASSWORD_MIN} characters.`}
          error={fieldErrors.password}
          disabled={accept.isPending}
        />
        <TextInput
          label="Confirm password"
          type="password"
          required
          autoComplete="new-password"
          value={form.confirm}
          onChange={(e) => setForm((f) => ({ ...f, confirm: e.target.value }))}
          disabled={accept.isPending}
        />
        <Button type="submit" variant="primary" className="w-full" loading={accept.isPending} disabled={!form.password || !form.confirm}>
          Activate account
        </Button>
      </form>
    </Shell>
  );
}
