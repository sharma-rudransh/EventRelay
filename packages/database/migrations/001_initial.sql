CREATE TABLE organizations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL CHECK (btrim(name) <> '')
);

CREATE TABLE endpoints (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL REFERENCES organizations(id),
    url text NOT NULL CHECK (btrim(url) <> ''),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX endpoints_by_organization ON endpoints (organization_id);

CREATE TABLE events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL REFERENCES organizations(id),
    type text NOT NULL CHECK (btrim(type) <> '' AND char_length(type) <= 128),
    data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX events_by_organization ON events (organization_id);
