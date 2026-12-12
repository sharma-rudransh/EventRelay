-- The cookie may outlive the server-side grant. A renewal must never move
-- that grant beyond seven elapsed days from the original sign-in.
CREATE FUNCTION cap_session_expiry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW."expiresAt" := least(NEW."expiresAt", NEW."createdAt" + interval '168 hours');
    RETURN NEW;
END $$;
CREATE TRIGGER session_expiry_ceiling BEFORE INSERT OR UPDATE ON session
    FOR EACH ROW EXECUTE FUNCTION cap_session_expiry();

-- Shorten existing sessions without extending an earlier expiry.
UPDATE session SET "expiresAt" = least("expiresAt", "updatedAt" + interval '24 hours')
WHERE "expiresAt" > least("createdAt" + interval '168 hours', "updatedAt" + interval '24 hours');
