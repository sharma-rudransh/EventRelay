-- Only the provisioner records a role it created in this database.
CREATE TABLE queue_monitor_identity (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    cluster_id bigint NOT NULL,
    database_oid oid NOT NULL,
    login_oid oid NOT NULL
);
