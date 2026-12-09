-- Existing grants start with a version too; no historical audit rows needed.
ALTER TABLE organizations ADD COLUMN roster_version uuid NOT NULL DEFAULT gen_random_uuid();
