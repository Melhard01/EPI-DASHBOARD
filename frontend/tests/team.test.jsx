import { describe, test, expect, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from './msw/server.js';
import { renderApp } from './utils/render.jsx';
import { BASE, createFakeBackend } from './msw/fakeBackend.js';

const USERS = `${BASE}/api/v1/admin/users`;
const table = async () => within(await screen.findByRole('table'));
const dialog = () => screen.findByRole('dialog');

describe('Team management', () => {
  test('lists administrators with their access, status and last activity', async () => {
    renderApp({ route: '/team' });
    const t = await table();
    expect(await t.findByText('Sam Super')).toBeInTheDocument();
    const superRow = t.getByText('Sam Super').closest('tr');
    expect(within(superRow).getByText('(you)')).toBeInTheDocument();
    expect(within(superRow).getByText('Super Admin')).toBeInTheDocument();
    const epineonRow = t.getByText('epineon@admin.test').closest('tr');
    expect(within(epineonRow).getByText('Epineon')).toBeInTheDocument();
    expect(within(epineonRow).getByText('Active')).toBeInTheDocument();
  });

  test('you cannot disable your own account from the list', async () => {
    renderApp({ route: '/team' });
    const t = await table();
    expect(await t.findByRole('button', { name: 'Disable super@admin.test' })).toBeDisabled();
    expect(t.getByRole('button', { name: 'Disable epineon@admin.test' })).toBeEnabled();
  });

  test('disables and re-enables an administrator', async () => {
    const { user, backend } = renderApp({ route: '/team' });
    const t = await table();
    await user.click(await t.findByRole('button', { name: 'Disable epineon@admin.test' }));
    await waitFor(() => expect(backend.lastWrite('/users').body).toEqual({ status: 'disabled' }));
    expect(await t.findByText('Disabled')).toBeInTheDocument();
    await user.click(t.getByRole('button', { name: 'Enable epineon@admin.test' }));
    await waitFor(() => expect(backend.lastWrite('/users').body).toEqual({ status: 'active' }));
    await waitFor(() => expect(t.queryByText('Disabled')).not.toBeInTheDocument());
  });

  test('shows an empty state when there are no administrators', async () => {
    const backend = createFakeBackend();
    server.use(...backend.handlers);
    server.use(http.get(USERS, () => HttpResponse.json({ status: 'success', message: 'ok', data: { items: [] } })));
    renderApp({ route: '/team', backend: { ...backend, handlers: [] } });
    expect(await screen.findByText('No administrators')).toBeInTheDocument();
  });

  test('shows an error with retry when the list cannot load', async () => {
    const backend = createFakeBackend();
    server.use(...backend.handlers);
    server.use(http.get(USERS, () => HttpResponse.json({ status: 'error', message: 'Internal Server Error' }, { status: 500 }), { once: true }));
    const { user } = renderApp({ route: '/team', backend: { ...backend, handlers: [] } });
    expect(await screen.findByText('Cannot load administrators')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('table')).toBeInTheDocument();
  });
});

describe('adding an administrator', () => {
  const openForm = async (user) => {
    await user.click(await screen.findByRole('button', { name: 'Add administrator' }));
    return within(await dialog());
  };

  test('invites a website admin: sends an invitation (no account yet), reports it, and lists it as pending', async () => {
    const { user, backend } = renderApp({ route: '/team' });
    const form = await openForm(user);
    await user.type(form.getByLabelText('Email'), 'New.Person@Example.com');
    await user.type(form.getByLabelText('Name (optional)'), 'New Person');
    await user.click(form.getByLabelText('QAegis'));
    await user.click(form.getByLabelText('Epi Well'));
    await user.click(form.getByRole('button', { name: 'Add administrator' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(backend.lastWrite('/invitations').body).toEqual({ email: 'New.Person@Example.com', displayName: 'New Person', isSuperAdmin: false, applications: ['qaegis', 'epiwell'] });
    expect(backend.requests('/users').filter((r) => r.method === 'POST')).toHaveLength(0);
    expect(await screen.findByRole('status')).toHaveTextContent('Invitation sent to new.person@example.com. It expires in 24 hours.');
    const pending = within((await screen.findByRole('heading', { name: 'Pending invitations' })).closest('section'));
    const row = (await pending.findByText('new.person@example.com')).closest('tr');
    expect(within(row).getByText('Pending')).toBeInTheDocument();
    expect(within(row).getByText('QAegis')).toBeInTheDocument();
    expect(within(row).getByText('Epi Well')).toBeInTheDocument();
  });

  test('a Super Admin invitation needs no website selection: the boxes are locked and none are sent', async () => {
    const { user, backend } = renderApp({ route: '/team' });
    const form = await openForm(user);
    await user.type(form.getByLabelText('Email'), 'boss@example.com');
    await user.click(form.getByLabelText(/Super Admin/));
    for (const name of ['Epineon', 'QAegis', 'Epi Well']) {
      expect(form.getByLabelText(name)).toBeDisabled();
      expect(form.getByLabelText(name)).toBeChecked();
    }
    await user.click(form.getByRole('button', { name: 'Add administrator' }));
    await waitFor(() => expect(backend.lastWrite('/invitations').body).toEqual({ email: 'boss@example.com', isSuperAdmin: true, applications: [] }));
  });

  test('granting all three websites does not tick Super Admin', async () => {
    const { user, backend } = renderApp({ route: '/team' });
    const form = await openForm(user);
    await user.type(form.getByLabelText('Email'), 'allsites@example.com');
    for (const name of ['Epineon', 'QAegis', 'Epi Well']) await user.click(form.getByLabelText(name));
    expect(form.getByLabelText(/Super Admin/)).not.toBeChecked();
    await user.click(form.getByRole('button', { name: 'Add administrator' }));
    await waitFor(() => expect(backend.lastWrite('/invitations').body).toEqual({ email: 'allsites@example.com', isSuperAdmin: false, applications: ['epineon', 'qaegis', 'epiwell'] }));
  });

  test('the SERVER\'s validation messages appear next to the fields (nothing is re-implemented here)', async () => {
    const { user } = renderApp({ route: '/team' });
    const form = await openForm(user);
    await user.type(form.getByLabelText('Email'), 'a@b.co');
    await user.click(form.getByRole('button', { name: 'Add administrator' })); // no website and not super admin
    expect(await form.findByText('Grant at least one website or Super Admin')).toBeInTheDocument();
    expect(form.getByRole('button', { name: 'Add administrator' })).toBeEnabled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  test('an address that already has an account shows the server\'s message and keeps the form open', async () => {
    const { user } = renderApp({ route: '/team' });
    const form = await openForm(user);
    await user.type(form.getByLabelText('Email'), 'EPINEON@admin.test');
    await user.click(form.getByLabelText('Epineon'));
    await user.click(form.getByRole('button', { name: 'Add administrator' }));
    expect(await form.findByRole('alert')).toHaveTextContent('An administrator with this email already exists');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  test('if the email cannot be sent, the invitation is kept and the warning says to Resend', async () => {
    const { user, backend } = renderApp({ route: '/team' });
    backend.setEmailDelivery(false);
    const form = await openForm(user);
    await user.type(form.getByLabelText('Email'), 'mailfail@example.com');
    await user.click(form.getByLabelText('Epi Well'));
    await user.click(form.getByRole('button', { name: 'Add administrator' }));
    const notice = await screen.findByRole('status');
    expect(notice).toHaveTextContent('was created, but the email could not be sent');
    expect(notice).toHaveTextContent('Resend');
    expect(await screen.findByText('mailfail@example.com')).toBeInTheDocument();
  });

  test('cancelling creates nothing', async () => {
    const { user, backend } = renderApp({ route: '/team' });
    const form = await openForm(user);
    await user.type(form.getByLabelText('Email'), 'nobody@example.com');
    await user.click(form.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(backend.requests('/users').filter((r) => r.method === 'POST')).toHaveLength(0);
    expect(backend.requests('/invitations').filter((r) => r.method === 'POST')).toHaveLength(0);
  });
});

describe('existing administrators without a password', () => {
  const setup = () => {
    const backend = createFakeBackend();
    const legacy = backend.state.users.find((u) => u.id === 'u-epineon');
    legacy.hasPassword = false;
    const off = backend.state.users.find((u) => u.id === 'u-qaegis');
    Object.assign(off, { hasPassword: false, status: 'disabled' });
    return backend;
  };

  test('shows "No password" and offers activation only for active accounts without one', async () => {
    renderApp({ route: '/team', backend: setup() });
    const t = await table();
    const legacyRow = (await t.findByText('epineon@admin.test')).closest('tr');
    expect(within(legacyRow).getByText('No password')).toBeInTheDocument();
    expect(within(legacyRow).getByRole('button', { name: 'Send activation email to epineon@admin.test' })).toBeEnabled();
    const disabledRow = t.getByText('qaegis@admin.test').closest('tr');
    expect(within(disabledRow).queryByRole('button', { name: /Send activation/ })).not.toBeInTheDocument();
    const superRow = t.getByText('Sam Super').closest('tr');
    expect(within(superRow).queryByText('No password')).not.toBeInTheDocument();
    expect(within(superRow).queryByRole('button', { name: /Send activation/ })).not.toBeInTheDocument();
  });

  test('sending an activation asks the server, reports it, and lists it as a password setup', async () => {
    const backend = setup();
    const { user } = renderApp({ route: '/team', backend });
    await user.click(await screen.findByRole('button', { name: 'Send activation email to epineon@admin.test' }));
    await waitFor(() => expect(backend.lastWrite('/users').path).toBe('/users/u-epineon/activation-invitation'));
    expect(await screen.findByRole('status')).toHaveTextContent('Activation email sent to epineon@admin.test. It expires in 24 hours.');
    const pending = within((await screen.findByRole('heading', { name: 'Pending invitations' })).closest('section'));
    const row = (await pending.findByText('epineon@admin.test')).closest('tr');
    expect(within(row).getByText('Password setup')).toBeInTheDocument();
    // Nothing was created or changed on the account itself.
    expect(backend.requests('/users').filter((r) => ['POST', 'PATCH', 'DELETE'].includes(r.method) && !r.path.endsWith('activation-invitation'))).toHaveLength(0);
  });

  test('a failed email is reported as a warning, not success', async () => {
    const backend = setup();
    backend.setEmailDelivery(false);
    const { user } = renderApp({ route: '/team', backend });
    await user.click(await screen.findByRole('button', { name: 'Send activation email to epineon@admin.test' }));
    expect(await screen.findByRole('status')).toHaveTextContent('could not be sent');
  });
});

describe('pending invitations', () => {
  const seed = (backend) => backend.state.invitations.push(
    { id: 'i-1', email: 'waiting@example.com', displayName: null, isSuperAdmin: false, applications: ['epiwell'], status: 'pending', expiresAt: new Date(Date.now() + 3_600_000).toISOString(), invitedBy: { id: 'u-super', email: 'super@admin.test' }, sendCount: 1 },
    { id: 'i-2', email: 'late@example.com', displayName: null, isSuperAdmin: true, applications: [], status: 'expired', expiresAt: new Date(Date.now() - 3_600_000).toISOString(), invitedBy: { id: 'u-super', email: 'super@admin.test' }, sendCount: 1 },
    { id: 'i-3', email: 'done@example.com', displayName: null, isSuperAdmin: false, applications: ['qaegis'], status: 'accepted', expiresAt: new Date(Date.now() + 3_600_000).toISOString(), invitedBy: { id: 'u-super', email: 'super@admin.test' }, sendCount: 1 },
  );
  test('lists open invitations (pending and expired) but not accepted ones', async () => {
    const backend = createFakeBackend();
    seed(backend);
    renderApp({ route: '/team', backend });
    const card = within((await screen.findByRole('heading', { name: 'Pending invitations' })).closest('section'));
    expect(await card.findByText('waiting@example.com')).toBeInTheDocument();
    expect(card.getByText('late@example.com')).toBeInTheDocument();
    expect(card.getByText('Expired')).toBeInTheDocument();
    expect(card.queryByText('done@example.com')).not.toBeInTheDocument();
  });

  test('Resend renews the invitation and reports it', async () => {
    const backend = createFakeBackend();
    seed(backend);
    const { user } = renderApp({ route: '/team', backend });
    await user.click(await screen.findByRole('button', { name: 'Resend invitation to waiting@example.com' }));
    await waitFor(() => expect(backend.lastWrite('/invitations').path).toBe('/invitations/i-1/resend'));
    expect(await screen.findByRole('status')).toHaveTextContent('Invitation resent to waiting@example.com. The previous link no longer works.');
  });

  test('Revoke asks first, then removes the invitation from the list', async () => {
    const backend = createFakeBackend();
    seed(backend);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    const { user } = renderApp({ route: '/team', backend });
    const button = await screen.findByRole('button', { name: 'Revoke invitation for waiting@example.com' });
    await user.click(button);
    expect(backend.requests('/invitations').filter((r) => r.method === 'DELETE')).toHaveLength(0);
    await user.click(button);
    await waitFor(() => expect(backend.lastWrite('/invitations').path).toBe('/invitations/i-1'));
    await waitFor(() => expect(screen.queryByText('waiting@example.com')).not.toBeInTheDocument());
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  test('with no open invitations the card is not shown', async () => {
    renderApp({ route: '/team' });
    await screen.findByRole('table');
    expect(screen.queryByRole('heading', { name: 'Pending invitations' })).not.toBeInTheDocument();
  });
});

describe('editing an administrator', () => {
  test('changes websites and status, sending the full new state', async () => {
    const { user, backend } = renderApp({ route: '/team' });
    const t = await table();
    await user.click(await t.findByRole('button', { name: 'Edit epineon@admin.test' }));
    const form = within(await dialog());
    expect(form.getByText('epineon@admin.test')).toBeInTheDocument();
    expect(form.getByLabelText('Epineon')).toBeChecked();
    await user.click(form.getByLabelText('QAegis'));
    await user.selectOptions(form.getByLabelText('Account status'), 'disabled');
    await user.click(form.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(backend.lastWrite('/users').body).toEqual({ displayName: null, isSuperAdmin: false, status: 'disabled', applications: ['epineon', 'qaegis'] });
  });

  test('the server refuses removing your own Super Admin access, and the message is shown', async () => {
    const { user } = renderApp({ route: '/team' });
    const t = await table();
    await user.click(await t.findByRole('button', { name: 'Edit super@admin.test' }));
    const form = within(await dialog());
    await user.click(form.getByLabelText(/Super Admin/)); // untick
    await user.click(form.getByRole('button', { name: 'Save changes' }));
    expect(await form.findByRole('alert')).toHaveTextContent('You cannot remove your own Super Admin access or disable yourself');
  });
});
