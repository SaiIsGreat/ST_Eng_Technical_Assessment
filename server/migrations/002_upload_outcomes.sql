-- Rows whose exact change is already waiting in a pending conflict (re-uploading
-- the same edited file shouldn't stack up duplicate conflict cards).
ALTER TABLE uploads ADD COLUMN already_pending INTEGER NOT NULL DEFAULT 0;
-- Why a processing upload failed (database error, server crash mid-import).
ALTER TABLE uploads ADD COLUMN failure_message TEXT;
-- errors holds a report object, not a list.
ALTER TABLE uploads ALTER COLUMN errors SET DEFAULT '{}';
