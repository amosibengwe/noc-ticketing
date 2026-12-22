-- 002_user_management.up.sql
-- Admin user-management migration. backend/db.js applies the same steps
-- automatically and idempotently at startup (migrateUserManagement).
--
-- Back up the database first:
--   docker compose exec noc-desk cp /data/noc-desk.db /data/noc-desk.db.bak

ALTER TABLE users ADD COLUMN username TEXT;
ALTER TABLE users ADD COLUMN account_status TEXT NOT NULL DEFAULT 'Active';
ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN last_shift_started_at TEXT;
ALTER TABLE users ADD COLUMN last_shift_ended_at TEXT;

UPDATE users
   SET account_status = CASE WHEN active = 1 THEN 'Active' ELSE 'Inactive' END
 WHERE account_status IS NULL OR account_status = '';

UPDATE users
   SET username = lower(substr(email, 1, instr(email, '@') - 1))
 WHERE username IS NULL OR username = '';

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username COLLATE NOCASE);
