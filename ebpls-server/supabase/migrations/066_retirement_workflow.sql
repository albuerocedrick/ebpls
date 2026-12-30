BEGIN;

ALTER TABLE public.retirement_applications
    ADD COLUMN assessed_amount NUMERIC(15, 2) CHECK (assessed_amount > 0),
    DROP CONSTRAINT retirement_cessation_date_check,
    ADD CONSTRAINT retirement_cessation_date_check
        CHECK (cessation_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Manila')::date);

CREATE FUNCTION public.guard_retirement_submission() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    owner_id UUID;
    retired BOOLEAN;
BEGIN
    SELECT t.user_id, b.is_retired INTO owner_id, retired
    FROM public.businesses b JOIN public.taxpayers t ON t.taxpayer_id = b.taxpayer_id
    WHERE b.business_id = NEW.business_id
    FOR UPDATE OF b;

    IF NOT FOUND OR owner_id IS DISTINCT FROM NEW.submitted_by THEN
        RAISE EXCEPTION 'Only the business owner can submit a retirement.' USING ERRCODE = '42501';
    END IF;
    IF NEW.status <> 'Pending' OR NEW.acknowledged_at IS NOT NULL OR NEW.acknowledged_by IS NOT NULL
        OR NEW.assessed_amount IS NOT NULL OR NEW.assessment_id IS NOT NULL
        OR NEW.completed_at IS NOT NULL OR NEW.completed_by IS NOT NULL THEN
        RAISE EXCEPTION 'A new retirement request must be pending review.' USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM public.applications
        WHERE business_id = NEW.business_id AND status = 'Completed'
    ) THEN
        RAISE EXCEPTION 'Retirement requires a completed permit application.' USING ERRCODE = '23514';
    END IF;
    IF retired OR EXISTS (
        SELECT 1 FROM public.retirement_applications
        WHERE business_id = NEW.business_id AND status <> 'Completed'
    ) THEN
        RAISE EXCEPTION 'This business is retired or already has an active retirement request.' USING ERRCODE = '23505';
    END IF;
    RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.guard_retirement_submission() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER retirement_guard_submission BEFORE INSERT ON public.retirement_applications
    FOR EACH ROW EXECUTE FUNCTION public.guard_retirement_submission();

CREATE FUNCTION public.complete_business_retirement(p_id UUID, p_officer_id UUID)
RETURNS JSONB
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    retirement public.retirement_applications;
BEGIN
    UPDATE public.retirement_applications SET status = 'Completed',
        completed_by = p_officer_id, completed_at = NOW()
    WHERE id = p_id AND status = 'Paid'
    RETURNING * INTO retirement;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'This retirement request has changed. Refresh the queue and try again.' USING ERRCODE = '40001';
    END IF;

    UPDATE public.businesses SET is_retired = TRUE
    WHERE business_id = retirement.business_id AND NOT is_retired;
    RETURN to_jsonb(retirement);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.complete_business_retirement(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_business_retirement(UUID, UUID) TO service_role;

COMMIT;
