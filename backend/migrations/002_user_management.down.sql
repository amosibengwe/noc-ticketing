-- 002_user_management.down.sql
-- Rollback for the user-management migration.
-- Stop the app and back up the database first. Roll back the code as well:
-- the current backend expects these columns.
--
--   docker compose down
--   docker compose exec --no-deps noc-desk cp /data/noc-desk.db /data/noc-desk.db.bak
--   (apply this file to /data/noc-desk.db)
--   git checkout <previous-commit>
--   docker compose up -d --build

DROP INDEX IF EXISTS idx_users_username;

-- Requires SQLite >= 3.35 (Node 22 bundles a newer version).
ALTER TABLE users DROP COLUMN username;
ALTER TABLE users DROP COLUMN account_status;
ALTER TABLE users DROP COLUMN must_change_password;
ALTER TABLE users DROP COLUMN last_shift_started_at;
ALTER TABLE users DROP COLUMN last_shift_ended_at;
