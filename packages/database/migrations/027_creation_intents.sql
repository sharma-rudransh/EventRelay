-- Keep the original intent independent of later subscriptions, pauses and cutovers.
ALTER TABLE endpoints
    ADD COLUMN https_setup boolean NOT NULL DEFAULT false,
    ADD COLUMN creation_actor text,
    ADD COLUMN creation_request uuid,
    ADD COLUMN creation_type text,
    ADD CHECK (NOT https_setup OR NOT enabled OR current_revision > 1),
    ADD CHECK (num_nonnulls(creation_actor,creation_request,creation_type) IN (0,3));
CREATE UNIQUE INDEX endpoints_by_creation_request
    ON endpoints (organization_id,creation_actor,creation_request) WHERE creation_request IS NOT NULL;

ALTER TABLE organizations
    ADD COLUMN creation_actor text,
    ADD COLUMN creation_request uuid,
    ADD CHECK ((creation_actor IS NULL) = (creation_request IS NULL));
CREATE UNIQUE INDEX organizations_by_creation_request
    ON organizations (creation_actor,creation_request) WHERE creation_request IS NOT NULL;

-- Only upgrade an existing role registered to this installation. On fresh
-- clusters and restores the provisioner installs the same grants instead.
DO $$
BEGIN
    IF current_schema()='public' AND EXISTS (
        SELECT FROM api_login_identity WHERE login_oid=to_regrole('eventrelay_api')::oid
        AND database_oid=(SELECT oid FROM pg_database WHERE datname=current_database())
        AND cluster_id=(SELECT system_identifier FROM pg_control_system())
    ) THEN
        GRANT INSERT (enabled,https_setup,creation_actor,creation_request,creation_type)
            ON public.endpoints TO eventrelay_api;
        GRANT INSERT (creation_actor,creation_request) ON public.organizations TO eventrelay_api;
    END IF;
END $$;
