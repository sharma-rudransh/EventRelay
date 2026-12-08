-- IDs are historical facts; removing membership must not erase its audit trail.
CREATE TABLE membership_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    actor_id text NOT NULL,
    target_id text NOT NULL,
    action text NOT NULL CHECK (action IN ('added', 'removed')),
    role text NOT NULL CHECK (role IN ('owner', 'member')),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX membership_audit_by_org ON membership_audit (organization_id, id);
