-- Restore only. Run on the fenced destination after migrations, before API startup.
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '3s';
LOCK TABLE public.session, public.verification IN ACCESS EXCLUSIVE MODE;
DELETE FROM public.session;
DELETE FROM public.verification;
DO $$
BEGIN
    IF EXISTS (SELECT FROM public.session) OR EXISTS (SELECT FROM public.verification) THEN
        RAISE EXCEPTION 'Restored authentication state was not cleared';
    END IF;
END $$;
COMMIT;
