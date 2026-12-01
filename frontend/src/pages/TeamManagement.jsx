import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, UserCog } from 'lucide-react';
import { api } from '../api/endpoints.js';
import { useSession } from '../auth/SessionContext.js';
import Card from '../components/ui/Card.jsx';
import Button from '../components/ui/Button.jsx';
import { Modal } from '../components/ui/Overlay.jsx';
import { Checkbox, SelectInput, TextInput } from '../components/ui/Field.jsx';
import { EmptyState, ErrorState, InlineError, Skeleton } from '../components/ui/States.jsx';
import { Badge, NeutralBadge } from '../components/ui/Badge.jsx';
import { formatDateTime, timeAgo } from '../lib/format.js';

/**
 * Create / edit form. It sends what the user entered and shows what the SERVER
 * says is wrong (field errors and rule violations such as "cannot disable
 * yourself"); it does not re-implement the backend's rules.
 */
function UserFormModal({ user, applications, onClose, onInvited }) {
  const queryClient = useQueryClient();
  const isNew = !user;
  const [form, setForm] = useState({
    email: user?.email ?? '',
    displayName: user?.displayName ?? '',
    isSuperAdmin: user?.isSuperAdmin ?? false,
    status: user?.status ?? 'active',
    applications: user?.applications ?? [],
  });
  const set = (changes) => setForm((previous) => ({ ...previous, ...changes }));

  const save = useMutation({
    mutationFn: () => {
      const displayName = form.displayName.trim();
      if (isNew) {
        // New administrators are invited: they receive an email and set their own password.
        return api.invitations.create({
          email: form.email.trim(),
          ...(displayName ? { displayName } : {}),
          isSuperAdmin: form.isSuperAdmin,
          applications: form.isSuperAdmin ? [] : form.applications,
        });
      }
      return api.users.update(user.id, {
        displayName: displayName || null,
        isSuperAdmin: form.isSuperAdmin,
        status: form.status,
        applications: form.applications,
      });
    },
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['users'] });
      queryClient.invalidateQueries({ queryKey: ['invitations'] });
      if (isNew) onInvited?.(result);
      onClose();
    },
  });

  const fieldErrors = save.error?.fieldErrors ?? {};
  const generalError = save.error && Object.keys(fieldErrors).length === 0 ? save.error.message : null;

  const toggleApplication = (slug, checked) =>
    set({ applications: checked ? [...form.applications, slug] : form.applications.filter((s) => s !== slug) });

  return (
    <Modal
      open
      title={isNew ? 'Add administrator' : 'Edit administrator'}
      onClose={() => !save.isPending && onClose()}
      footer={
        <>
          <Button onClick={onClose} disabled={save.isPending}>Cancel</Button>
          <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>{isNew ? 'Add administrator' : 'Save changes'}</Button>
        </>
      }
    >
      <form
        id="user-form"
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        {/* Lets the Enter key submit the form (the visible button lives in the dialog footer). */}
        <button type="submit" tabIndex={-1} aria-hidden="true" className="sr-only">Submit</button>
        <InlineError>{generalError}</InlineError>
        {isNew ? (
          <TextInput label="Email" type="email" required autoComplete="off" value={form.email} onChange={(e) => set({ email: e.target.value })} error={fieldErrors.email} hint="Must be the email they sign in with." />
        ) : (
          <p className="text-sm"><span className="text-muted">Email: </span>{user.email}</p>
        )}
        <TextInput label="Name (optional)" value={form.displayName} maxLength={120} onChange={(e) => set({ displayName: e.target.value })} error={fieldErrors.displayName} />

        <fieldset className="space-y-3">
          <legend className="text-sm font-medium">Access</legend>
          <Checkbox
            label="Super Admin"
            description="Full access to every website, administrators and the audit log."
            checked={form.isSuperAdmin}
            onChange={(e) => set({ isSuperAdmin: e.target.checked })}
          />
          {fieldErrors.isSuperAdmin && <p role="alert" className="text-xs text-danger">{fieldErrors.isSuperAdmin}</p>}
          <div className="space-y-2 rounded-lg border border-line p-3">
            <p className="text-xs text-muted">{form.isSuperAdmin ? 'Super Admins can use every website.' : 'Websites this person can manage:'}</p>
            {applications.map((application) => (
              <Checkbox
                key={application.slug}
                label={application.name}
                checked={form.isSuperAdmin || form.applications.includes(application.slug)}
                disabled={form.isSuperAdmin}
                onChange={(e) => toggleApplication(application.slug, e.target.checked)}
              />
            ))}
          </div>
          {fieldErrors.applications && <p role="alert" className="text-xs text-danger">{fieldErrors.applications}</p>}
        </fieldset>

        {!isNew && (
          <SelectInput label="Account status" value={form.status} onChange={(e) => set({ status: e.target.value })} error={fieldErrors.status}>
            <option value="active">Active</option>
            <option value="disabled">Disabled (cannot sign in to the dashboard)</option>
          </SelectInput>
        )}
      </form>
    </Modal>
  );
}

function Notice({ notice, onDismiss }) {
  if (!notice) return null;
  // White text on a solid, dark-enough background in both themes (amber-700 / emerald-700 reach ~5:1 contrast).
  const tone = notice.tone === 'warning' ? 'bg-amber-700 text-white' : 'bg-emerald-700 text-white';
  return (
    <div role="status" className={`flex items-start justify-between gap-3 rounded-lg px-4 py-3 text-sm ${tone}`}>
      <p className="text-white">{notice.text}</p>
      <button type="button" onClick={onDismiss} className="shrink-0 font-medium text-white underline" aria-label="Dismiss message">Dismiss</button>
    </div>
  );
}

function PendingInvitations({ applicationName, onNotice }) {
  const queryClient = useQueryClient();
  const invitations = useQuery({ queryKey: ['invitations'], queryFn: ({ signal }) => api.invitations.list('all', signal), retry: false });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['invitations'] });

  const resend = useMutation({
    mutationFn: (id) => api.invitations.resend(id),
    onSuccess: (result) => onNotice(result.emailSent
      ? { tone: 'success', text: `Invitation resent to ${result.invitation.email}. The previous link no longer works.` }
      : { tone: 'warning', text: `The invitation for ${result.invitation.email} was renewed, but the email could not be sent. Try Resend again.` }),
    onSettled: refresh,
  });
  const revoke = useMutation({
    mutationFn: (id) => api.invitations.revoke(id),
    onSuccess: (result) => onNotice({ tone: 'success', text: `Invitation for ${result.invitation.email} revoked.` }),
    onSettled: refresh,
  });

  // Accepted invitations are already administrators above; only open ones are listed here.
  const open = (invitations.data?.items ?? []).filter((i) => i.status === 'pending' || i.status === 'expired');
  if (invitations.isPending || (invitations.data && open.length === 0)) return null;

  const busy = resend.isPending || revoke.isPending;
  return (
    <Card title="Pending invitations" padded={false}>
      {invitations.isError && <ErrorState title="Cannot load invitations" error={invitations.error} onRetry={() => invitations.refetch()} />}
      <InlineError>{resend.error?.message || revoke.error?.message}</InlineError>
      {open.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[22rem] text-left text-xs sm:text-sm">
            <thead className="border-b border-line text-xs uppercase tracking-wide text-muted">
              <tr>
                <th scope="col" className="px-4 py-3 font-medium sm:px-5">Invited</th>
                <th scope="col" className="px-3 py-3 font-medium">Access</th>
                <th scope="col" className="hidden px-3 py-3 font-medium md:table-cell">Expires</th>
                <th scope="col" className="px-3 py-3 font-medium">Status</th>
                <th scope="col" className="px-4 py-3 text-right font-medium sm:px-5"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {open.map((invitation) => (
                <tr key={invitation.id}>
                  <td className="px-4 py-3 sm:px-5">
                    <p className="font-medium">{invitation.email}</p>
                    {invitation.invitedBy?.email && <p className="text-xs text-muted">by {invitation.invitedBy.email}</p>}
                  </td>
                  <td className="px-3 py-3">
                    {invitation.purpose === 'activate'
                      ? <NeutralBadge>Password setup</NeutralBadge>
                      : invitation.isSuperAdmin
                      ? <Badge className="bg-indigo-100 text-indigo-800 dark:bg-indigo-500/20 dark:text-indigo-300">Super Admin</Badge>
                      : <span className="flex flex-wrap gap-1">{invitation.applications.map((slug) => <NeutralBadge key={slug}>{applicationName(slug)}</NeutralBadge>)}</span>}
                  </td>
                  <td className="hidden px-3 py-3 text-muted md:table-cell">{formatDateTime(invitation.expiresAt)}</td>
                  <td className="px-3 py-3">
                    <Badge className={invitation.status === 'expired' ? 'bg-zinc-200 text-zinc-600 dark:bg-zinc-500/20 dark:text-zinc-400' : 'bg-amber-100 text-amber-900 dark:bg-amber-500/20 dark:text-amber-200'}>
                      {invitation.status === 'expired' ? 'Expired' : 'Pending'}
                    </Badge>
                  </td>
                  <td className="px-4 py-3 sm:px-5">
                    <div className="flex flex-wrap justify-end gap-2">
                      <Button size="sm" disabled={busy} onClick={() => resend.mutate(invitation.id)} aria-label={`Resend invitation to ${invitation.email}`}>Resend</Button>
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={busy}
                        onClick={() => confirm(`Revoke the invitation for "${invitation.email}"? The link will stop working.`) && revoke.mutate(invitation.id)}
                        aria-label={`Revoke invitation for ${invitation.email}`}
                      >
                        Revoke
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function AccessBadges({ user, applicationName }) {
  if (user.isSuperAdmin) return <Badge className="bg-indigo-100 text-indigo-800 dark:bg-indigo-500/20 dark:text-indigo-300">Super Admin</Badge>;
  if (user.applications.length === 0) return <span className="text-xs text-muted">No websites</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {user.applications.map((slug) => <NeutralBadge key={slug}>{applicationName(slug)}</NeutralBadge>)}
    </span>
  );
}

export default function TeamManagement() {
  const { admin: me, applications } = useSession();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(null); // null | 'new' | a user
  const [notice, setNotice] = useState(null);
  const users = useQuery({ queryKey: ['users'], queryFn: ({ signal }) => api.users.list(signal), retry: false });

  const toggleStatus = useMutation({
    mutationFn: ({ id, status }) => api.users.update(id, { status }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['users'] }),
  });

  const sendActivation = useMutation({
    mutationFn: (id) => api.users.sendActivation(id),
    onSuccess: ({ invitation, emailSent }) => setNotice(emailSent
      ? { tone: 'success', text: `Activation email sent to ${invitation.email}. It expires in 24 hours.` }
      : { tone: 'warning', text: `The activation for ${invitation.email} was created, but the email could not be sent. Use Resend under Pending invitations.` }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['invitations'] }),
  });

  const deleteAdmin = useMutation({
    mutationFn: (id) => api.users.delete(id),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['users'] }),
  });

  const applicationName = (slug) => applications.find((a) => a.slug === slug)?.name ?? slug;

  const handleDelete = (user) => {
    if (confirm(`Delete administrator "${user.displayName || user.email}"? This cannot be undone.`)) {
      deleteAdmin.mutate(user.id);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-lg sm:text-xl md:text-2xl font-semibold" style={{ color: '#000000' }}>Team management</h1>
          <p className="mt-1 text-xs sm:text-sm md:text-base" style={{ color: '#000000' }}>Who can sign in, and which websites each person can manage.</p>
        </div>
        <Button variant="primary" onClick={() => setEditing('new')}>
          <Plus className="h-4 w-4" aria-hidden="true" /> Add administrator
        </Button>
      </div>

      <Notice notice={notice} onDismiss={() => setNotice(null)} />
      <InlineError>{toggleStatus.error?.message || deleteAdmin.error?.message || sendActivation.error?.message}</InlineError>

      <Card padded={false}>
        {users.isPending && <div className="space-y-3 p-5" role="status" aria-label="Loading administrators">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-12" />)}</div>}
        {users.isError && <ErrorState title="Cannot load administrators" error={users.error} onRetry={() => users.refetch()} />}
        {users.data && users.data.items.length === 0 && <EmptyState icon={UserCog} title="No administrators" description="Add the first administrator to get started." />}
        {users.data && users.data.items.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[22rem] text-left text-xs sm:text-sm">
              <thead className="border-b border-line text-xs uppercase tracking-wide text-muted">
                <tr>
                  <th scope="col" className="px-4 py-3 font-medium sm:px-5">Administrator</th>
                  <th scope="col" className="px-3 py-3 font-medium">Access</th>
                  <th scope="col" className="hidden px-3 py-3 font-medium md:table-cell">Last active</th>
                  <th scope="col" className="px-3 py-3 font-medium">Status</th>
                  <th scope="col" className="px-4 py-3 text-right font-medium sm:px-5"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {users.data.items.map((user) => {
                  const isMe = user.id === me.id;
                  const disabled = user.status === 'disabled';
                  return (
                    <tr key={user.id}>
                      <td className="px-4 py-3 sm:px-5">
                        <p className="font-medium">{user.displayName || user.email}{isMe && <span className="ml-2 text-xs font-normal text-muted">(you)</span>}</p>
                        {user.displayName && <p className="text-xs text-muted">{user.email}</p>}
                      </td>
                      <td className="px-3 py-3"><AccessBadges user={user} applicationName={applicationName} /></td>
                      <td className="hidden px-3 py-3 text-muted md:table-cell">{user.lastSeenAt ? timeAgo(user.lastSeenAt) : 'Never'}</td>
                      <td className="px-3 py-3">
                        <Badge className={disabled ? 'bg-zinc-200 text-zinc-600 dark:bg-zinc-500/20 dark:text-zinc-400' : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'}>
                          {disabled ? 'Disabled' : 'Active'}
                        </Badge>
                        {user.hasPassword === false && (
                          <Badge className="ml-1 bg-amber-100 text-amber-900 dark:bg-amber-500/20 dark:text-amber-200">No password</Badge>
                        )}
                      </td>
                      <td className="px-4 py-3 sm:px-5">
                        <div className="flex flex-wrap justify-end gap-2">
                          <Button size="sm" onClick={() => setEditing(user)} aria-label={`Edit ${user.email}`}>Edit</Button>
                          {user.hasPassword === false && !disabled && (
                            <Button
                              size="sm"
                              disabled={sendActivation.isPending}
                              onClick={() => sendActivation.mutate(user.id)}
                              aria-label={`Send activation email to ${user.email}`}
                              title="Email a one-time link to choose a password"
                            >
                              Send activation
                            </Button>
                          )}
                          <Button
                            size="sm"
                            disabled={isMe || toggleStatus.isPending}
                            title={isMe ? 'You cannot disable your own account' : undefined}
                            onClick={() => toggleStatus.mutate({ id: user.id, status: disabled ? 'active' : 'disabled' })}
                            aria-label={`${disabled ? 'Enable' : 'Disable'} ${user.email}`}
                          >
                            {disabled ? 'Enable' : 'Disable'}
                          </Button>
                          <Button
                            size="sm"
                            disabled={isMe || deleteAdmin.isPending}
                            title={isMe ? 'You cannot delete your own account' : undefined}
                            onClick={() => handleDelete(user)}
                            variant="danger"
                            aria-label={`Delete ${user.email}`}
                          >
                            Delete
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <PendingInvitations applicationName={applicationName} onNotice={setNotice} />

      {editing && (
        <UserFormModal
          user={editing === 'new' ? null : editing}
          applications={applications}
          onClose={() => setEditing(null)}
          onInvited={({ invitation, emailSent }) => setNotice(emailSent
            ? { tone: 'success', text: `Invitation sent to ${invitation.email}. It expires in 24 hours.` }
            : { tone: 'warning', text: `The invitation for ${invitation.email} was created, but the email could not be sent. Use Resend to try again.` })}
        />
      )}
    </div>
  );
}
