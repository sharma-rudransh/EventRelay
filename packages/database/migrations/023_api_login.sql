-- Lock the actor's membership during signing and activation without giving
-- the API permission to update membership roles or move them between tenants.
ALTER TABLE memberships ADD COLUMN api_lock boolean GENERATED ALWAYS AS (true) VIRTUAL;

CREATE TABLE api_login_identity (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    cluster_id bigint NOT NULL,
    database_oid oid NOT NULL,
    login_oid oid NOT NULL
);
