-- Reverses migration 006 (admin invitations). NEVER applied automatically: the migrator only
-- reads ../migrations. Run by hand if 006 must be undone:
--   psql "$DATABASE_URL" -f src/shared/database/rollbacks/006_drop_admin_invitations.sql
--
-- Safe: 006 only created this table (its indexes and trigger go with it) and nothing else
-- references it. admin_users, admin_app_access and audit_log are not touched. Audit entries
-- already written about invitations stay, because the audit log is append-only by design.
BEGIN;
DROP TABLE IF EXISTS platform_admin.admin_invitations;
DELETE FROM public.schema_migrations
 WHERE application = 'platform' AND name = '006_create_admin_invitations.sql';
COMMIT;
