-- Restore only. Run on the fenced destination after migrations, before API startup.
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '3s';
LOCK TABLE public.session, public.verification, public.receiver_proofs,
    public.endpoint_key_rotations IN ACCESS EXCLUSIVE MODE;
DELETE FROM public.session;
DELETE FROM public.verification;
-- A canceled preparation or superseded proof can be newer than the dump.
-- Active destinations and signing keys live in separate tables.
DELETE FROM public.receiver_proofs;
DELETE FROM public.endpoint_key_rotations;
DO $$
BEGIN
    IF EXISTS (SELECT FROM public.session) OR EXISTS (SELECT FROM public.verification)
       OR EXISTS (SELECT FROM public.receiver_proofs) OR EXISTS (SELECT FROM public.endpoint_key_rotations) THEN
        RAISE EXCEPTION 'Restored authentication or receiver setup state was not cleared';
    END IF;
END $$;
COMMIT;
