-- Run with API and workers stopped. Equal URLs are not endpoint identities.
CREATE TABLE destination_revisions (
    organization_id uuid NOT NULL,
    endpoint_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    url text NOT NULL CHECK (btrim(url) <> ''),
    PRIMARY KEY (organization_id, endpoint_id, revision),
    FOREIGN KEY (organization_id, endpoint_id) REFERENCES endpoints(organization_id,id) ON DELETE CASCADE
);
CREATE TABLE subscriptions (
    organization_id uuid NOT NULL,
    endpoint_id uuid NOT NULL,
    event_type text NOT NULL CHECK (length(event_type) BETWEEN 1 AND 128),
    PRIMARY KEY (organization_id, endpoint_id, event_type),
    FOREIGN KEY (organization_id, endpoint_id) REFERENCES endpoints(organization_id,id) ON DELETE CASCADE
);
INSERT INTO destination_revisions SELECT organization_id,id,1,url FROM endpoints;
INSERT INTO subscriptions SELECT organization_id,id,event_type FROM endpoints WHERE event_type IS NOT NULL;
ALTER TABLE endpoints DROP COLUMN url, DROP COLUMN event_type,
    ADD COLUMN current_revision integer NOT NULL DEFAULT 1,
    ADD COLUMN retired_at timestamptz,
    ADD COLUMN retirement_receipt jsonb,
    ADD CHECK ((retired_at IS NULL) = (retirement_receipt IS NULL)),
    ADD CHECK (retired_at IS NULL OR NOT enabled),
    ADD FOREIGN KEY (organization_id,id,current_revision)
        REFERENCES destination_revisions(organization_id,endpoint_id,revision) DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX active_endpoints ON endpoints(organization_id,id) WHERE retired_at IS NULL;
CREATE INDEX retired_endpoints ON endpoints(organization_id,id) WHERE retired_at IS NOT NULL;
ALTER TABLE deliveries DROP CONSTRAINT deliveries_state_check,
    ADD CHECK (state IN ('pending','processing','retry_wait','delivered','dead_letter','canceled')),
    ADD COLUMN destination_revision integer NOT NULL DEFAULT 1,
    ADD COLUMN stop_after_attempt boolean NOT NULL DEFAULT false,
    ADD FOREIGN KEY (organization_id,endpoint_id,destination_revision)
        REFERENCES destination_revisions(organization_id,endpoint_id,revision);
ALTER TABLE deliveries ALTER COLUMN destination_revision DROP DEFAULT;
CREATE INDEX endpoint_active_deliveries ON deliveries(organization_id,endpoint_id,id)
    WHERE state IN ('pending','processing','retry_wait');

CREATE FUNCTION reject_destination_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'destination revisions and queued recipients are immutable' USING ERRCODE='23514';
END $$;
CREATE TRIGGER immutable_revision BEFORE UPDATE ON destination_revisions
    FOR EACH ROW EXECUTE FUNCTION reject_destination_change();
CREATE TRIGGER pinned_delivery BEFORE UPDATE OF organization_id,endpoint_id,destination_revision ON deliveries
    FOR EACH ROW EXECUTE FUNCTION reject_destination_change();

-- Shared atomic insert for the API and controlled integration fixtures.
CREATE FUNCTION create_receiver(tenant uuid, destination text, subscription_type text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE ep uuid;
BEGIN
    INSERT INTO endpoints(organization_id) VALUES(tenant) RETURNING id INTO ep;
    INSERT INTO destination_revisions VALUES(tenant,ep,1,destination);
    IF subscription_type IS NOT NULL THEN
        INSERT INTO subscriptions VALUES(tenant,ep,subscription_type);
    END IF;
    RETURN ep;
END $$;
