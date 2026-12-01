-- Administrator invitations.
--
-- An invitation is a single-use, expiring grant created by an active admin. Only the
-- SHA-256 hash of the secret token is stored; the token itself exists only in the
-- email link. This table holds no passwords. Two purposes:
--   invite    accepting creates a NEW admin account with the invited access
--   activate  accepting sets the password of an EXISTING account that has none; it
--             changes nothing else (role, websites and status are untouched)
-- (see src/platform/admin/invitations.repository.js)
--
-- Purely additive: it creates one new table and its indexes and trigger, and does not
-- touch admin_users, admin_app_access or audit_log. Reverse with
-- src/shared/database/rollbacks/006_drop_admin_invitations.sql.
--
-- status: pending -> accepted | revoked | expired (expired is also derived from expires_at).

CREATE TABLE IF NOT EXISTS platform_admin.admin_invitations (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  email            text        NOT NULL
                   CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254
                          AND email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  display_name     text        CHECK (display_name IS NULL OR length(display_name) BETWEEN 1 AND 120),
  is_super_admin   boolean     NOT NULL DEFAULT false,
  applications     text[]      NOT NULL DEFAULT '{}'
                   CHECK (cardinality(applications) <= 50
                          AND (cardinality(applications) = 0
                               OR array_to_string(applications, ',') ~ '^[a-z0-9]+(-[a-z0-9]+)*(,[a-z0-9]+(-[a-z0-9]+)*)*$')),
  purpose          text        NOT NULL DEFAULT 'invite' CHECK (purpose IN ('invite', 'activate')),
  -- The existing account an 'activate' invitation is for (never set for 'invite').
  user_id          uuid        REFERENCES platform_admin.admin_users (id) ON DELETE CASCADE,
  token_hash       text        NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  status           text        NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  expires_at       timestamptz NOT NULL,
  invited_by       uuid        REFERENCES platform_admin.admin_users (id) ON DELETE SET NULL,
  send_count       integer     NOT NULL DEFAULT 1 CHECK (send_count >= 1),
  last_sent_at     timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  accepted_at      timestamptz,
  accepted_user_id uuid        REFERENCES platform_admin.admin_users (id) ON DELETE SET NULL,
  revoked_at       timestamptz,
  revoked_by       uuid        REFERENCES platform_admin.admin_users (id) ON DELETE SET NULL,
  CHECK ((purpose = 'activate') = (user_id IS NOT NULL)),
  -- 'invite': a Super Admin invitation carries no per-website grants (they have all of them)...
  CHECK (purpose = 'activate' OR NOT is_super_admin OR cardinality(applications) = 0),
  -- ...and any other invitation must grant at least one website.
  CHECK (purpose = 'activate' OR is_super_admin OR cardinality(applications) >= 1),
  -- 'activate' grants nothing.
  CHECK (purpose = 'invite' OR (NOT is_super_admin AND cardinality(applications) = 0))
);

-- The secret is looked up by hash only.
CREATE UNIQUE INDEX IF NOT EXISTS admin_invitations_token_hash_key
  ON platform_admin.admin_invitations (token_hash);

-- At most one live invitation per address: prevents duplicate invitations.
CREATE UNIQUE INDEX IF NOT EXISTS admin_invitations_one_pending_per_email
  ON platform_admin.admin_invitations (email) WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS admin_invitations_invited_by_idx
  ON platform_admin.admin_invitations (invited_by, created_at DESC);

CREATE OR REPLACE TRIGGER admin_invitations_set_updated_at
  BEFORE UPDATE ON platform_admin.admin_invitations
  FOR EACH ROW EXECUTE FUNCTION platform_admin.set_updated_at();
