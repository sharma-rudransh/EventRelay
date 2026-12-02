ALTER TABLE events ADD COLUMN idempotency_key text CHECK (length(idempotency_key) BETWEEN 1 AND 128),
    ADD UNIQUE (organization_id, idempotency_key), ADD UNIQUE (organization_id, id);
ALTER TABLE endpoints ADD COLUMN event_type text CHECK (length(event_type) BETWEEN 1 AND 128),
    ADD UNIQUE (organization_id, id);
CREATE INDEX endpoints_by_subscription ON endpoints (organization_id, event_type);

CREATE TABLE deliveries (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL,
    event_id uuid NOT NULL,
    endpoint_id uuid NOT NULL,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','processing','delivered','failed')),
    available_at timestamptz NOT NULL DEFAULT now(),
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    FOREIGN KEY (organization_id, event_id) REFERENCES events(organization_id, id) ON DELETE CASCADE,
    FOREIGN KEY (organization_id, endpoint_id) REFERENCES endpoints(organization_id, id),
    UNIQUE (event_id, endpoint_id)
);
CREATE INDEX deliveries_ready ON deliveries (available_at, id) WHERE state IN ('pending','processing');

CREATE TABLE delivery_attempts (
    delivery_id uuid NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
    number integer NOT NULL CHECK (number > 0),
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    outcome text CHECK (outcome IN ('delivered','failed','abandoned')),
    http_status integer CHECK (http_status BETWEEN 100 AND 599),
    CHECK ((outcome IS NULL) = (finished_at IS NULL)),
    PRIMARY KEY (delivery_id, number)
);
