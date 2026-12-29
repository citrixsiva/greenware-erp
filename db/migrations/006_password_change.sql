-- =====================================================================
-- PASSWORDS — first-sign-in change, and audit actions for it
--
-- Every account the seed created shares one password, and until now there
-- was no way to change it. This migration:
--   1. adds the three audit actions the change-password and admin reset
--      routes write;
--   2. flags every local credential that has never been changed, so its
--      owner must choose a new password at the next sign-in.
--
-- The credential stays in gw.settings under `auth.local.<user id>` as JSON
-- ({ hash, v, mustChange, changedAt }) — that is where login already reads
-- it, and gw.settings is never listed or editable through the admin API.
--
-- Safe to re-run: a credential that has been changed carries `changedAt` and
-- is never flagged again.
-- =====================================================================

ALTER TYPE gw.audit_action ADD VALUE IF NOT EXISTS 'password_changed';
ALTER TYPE gw.audit_action ADD VALUE IF NOT EXISTS 'password_change_failed';
ALTER TYPE gw.audit_action ADD VALUE IF NOT EXISTS 'password_reset';

UPDATE gw.settings
   SET value = value || '{"mustChange": true}'::jsonb
 WHERE key LIKE 'auth.local.%'
   AND NOT (value ? 'changedAt')
   AND NOT COALESCE((value->>'mustChange')::boolean, false);
