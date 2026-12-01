import { describe, test, expect, beforeEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { renderApp } from './utils/render.jsx';
import { INVITE_TOKENS } from './msw/fakeBackend.js';

const PASSWORD = 'a long enough password';
const openLink = (token) => window.history.replaceState(null, '', `/accept-invitation${token ? `#token=${token}` : ''}`);
const render = () => renderApp({ route: '/accept-invitation' });

beforeEach(() => window.history.replaceState(null, '', '/'));

describe('accepting an invitation', () => {
  test('a link without a token explains itself and offers sign-in', async () => {
    openLink(null);
    render();
    expect(await screen.findByRole('heading', { name: 'Invitation link incomplete' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Go to sign in' })).toBeInTheDocument();
  });

  test('checks the token with no session credentials, hides it from the address bar, and shows what will be granted', async () => {
    openLink(INVITE_TOKENS.valid);
    const { backend } = render();
    expect(await screen.findByRole('heading', { name: 'Create your administrator account' })).toBeInTheDocument();
    expect(screen.getByText('new.admin@example.com')).toBeInTheDocument();
    expect(screen.getByText('QAegis, Epi Well')).toBeInTheDocument();
    const check = backend.lastRequest('/invitations/validate');
    expect(check.body).toEqual({ token: INVITE_TOKENS.valid });
    expect(check.authorization).toBeNull();
    expect(window.location.hash).toBe('');
    expect(window.location.href).not.toContain(INVITE_TOKENS.valid);
  });

  test.each([
    ['expired', 'This invitation has expired'],
    ['used', 'This invitation has already been used'],
  ])('a %s invitation shows the server\'s reason and no form', async (kind, message) => {
    openLink(INVITE_TOKENS[kind]);
    render();
    expect(await screen.findByRole('heading', { name: 'This invitation cannot be used' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(message);
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
  });

  test('an unknown token is "not found"', async () => {
    openLink('Z'.repeat(43));
    render();
    expect(await screen.findByRole('alert')).toHaveTextContent('Invitation not found');
  });

  test('password rules are checked before anything is sent', async () => {
    openLink(INVITE_TOKENS.valid);
    const { user, backend } = render();
    await screen.findByRole('heading', { name: 'Create your administrator account' });
    await user.type(screen.getByLabelText('Your name'), 'Ada Admin');
    await user.type(screen.getByLabelText('Password'), 'short');
    await user.type(screen.getByLabelText('Confirm password'), 'short');
    await user.click(screen.getByRole('button', { name: 'Activate account' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('at least 10 characters');

    await user.clear(screen.getByLabelText('Password'));
    await user.clear(screen.getByLabelText('Confirm password'));
    await user.type(screen.getByLabelText('Password'), PASSWORD);
    await user.type(screen.getByLabelText('Confirm password'), `${PASSWORD}x`);
    await user.click(screen.getByRole('button', { name: 'Activate account' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('do not match');
    expect(backend.requests('/invitations/accept')).toHaveLength(0);
  });

  test('sets the name and password, activates, and leads to sign-in', async () => {
    openLink(INVITE_TOKENS.valid);
    const { user, backend, location } = render();
    await screen.findByRole('heading', { name: 'Create your administrator account' });
    await user.type(screen.getByLabelText('Your name'), 'Ada Admin');
    await user.type(screen.getByLabelText('Password'), PASSWORD);
    await user.type(screen.getByLabelText('Confirm password'), PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Activate account' }));

    expect(await screen.findByRole('heading', { name: 'Account activated' })).toBeInTheDocument();
    const accept = backend.lastRequest('/invitations/accept');
    // The email, role and websites are NOT sent: the server takes them from the invitation.
    expect(accept.body).toEqual({ token: INVITE_TOKENS.valid, displayName: 'Ada Admin', password: PASSWORD });
    expect(accept.authorization).toBeNull();
    expect(screen.getByText('new.admin@example.com')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Go to sign in' }));
    await waitFor(() => expect(location()).toBe('/login'));
    expect(within(document.body).queryByText(PASSWORD)).not.toBeInTheDocument();
  });
});

describe('activating an existing account', () => {
  test('an existing admin with a name only chooses a password: no name field, access unchanged, name not sent', async () => {
    openLink(INVITE_TOKENS.activation);
    const { user, backend } = render();
    expect(await screen.findByRole('heading', { name: 'Set your password' })).toBeInTheDocument();
    expect(screen.getByText('legacy@example.com')).toBeInTheDocument();
    expect(screen.getByText('Unchanged')).toBeInTheDocument();
    expect(screen.queryByLabelText('Your name')).not.toBeInTheDocument();

    await user.type(screen.getByLabelText('Password'), PASSWORD);
    await user.type(screen.getByLabelText('Confirm password'), PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Activate account' }));
    expect(await screen.findByRole('heading', { name: 'Account activated' })).toBeInTheDocument();
    expect(backend.lastRequest('/invitations/accept').body).toEqual({ token: INVITE_TOKENS.activation, password: PASSWORD });
    expect(backend.lastRequest('/invitations/accept').authorization).toBeNull();
  });

  test('an account with no name is asked for one, optionally', async () => {
    openLink(INVITE_TOKENS.activationNameless);
    const { user, backend } = render();
    const name = await screen.findByLabelText('Your name');
    expect(name).not.toBeRequired();
    await user.type(name, 'Pat Chosen');
    await user.type(screen.getByLabelText('Password'), PASSWORD);
    await user.type(screen.getByLabelText('Confirm password'), PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Activate account' }));
    await screen.findByRole('heading', { name: 'Account activated' });
    expect(backend.lastRequest('/invitations/accept').body).toEqual({ token: INVITE_TOKENS.activationNameless, displayName: 'Pat Chosen', password: PASSWORD });
  });

  test('a new-account invitation still requires a name', async () => {
    openLink(INVITE_TOKENS.valid);
    render();
    expect(await screen.findByLabelText('Your name')).toBeRequired();
  });
});

