BEGIN;

ALTER TABLE public.applications
    ADD COLUMN public_tracking_code UUID NOT NULL DEFAULT gen_random_uuid(),
    ADD CONSTRAINT applications_public_tracking_code_key UNIQUE (public_tracking_code);

COMMENT ON COLUMN public.applications.public_tracking_code IS
    'Random reference for public status lookup. Full application details still require ownership.';

COMMIT;
