ALTER TYPE public.application_status ADD VALUE IF NOT EXISTS 'Cancelled';

ALTER TABLE public.applications
    ADD COLUMN cancelled_at TIMESTAMPTZ,
    ADD COLUMN cancelled_by UUID REFERENCES public.users(user_id) ON DELETE SET NULL,
    ADD COLUMN cancellation_reason TEXT,
    ADD CONSTRAINT cancelled_application_has_details CHECK (
        status::text <> 'Cancelled' OR (cancelled_at IS NOT NULL AND cancellation_reason IS NOT NULL)
    );

CREATE TABLE public.application_short_payments (
    application_no VARCHAR(20) PRIMARY KEY REFERENCES public.applications(application_no),
    transaction_id UUID NOT NULL REFERENCES public.transactions(transaction_id),
    proof_revision INTEGER NOT NULL,
    amount_received NUMERIC(12,2) NOT NULL CHECK (amount_received > 0),
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    requested_at TIMESTAMPTZ,
    requested_reason TEXT,
    resolved_at TIMESTAMPTZ,
    resolution_note TEXT,
    CHECK ((requested_at IS NULL) = (requested_reason IS NULL)),
    CHECK ((resolved_at IS NULL) = (resolution_note IS NULL))
);

ALTER TABLE public.application_short_payments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.application_short_payments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.application_short_payments TO service_role;

CREATE FUNCTION public.guard_application_cancellation_status() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF OLD.status::text = 'Cancelled' THEN
        RAISE EXCEPTION 'This application has been cancelled.' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM public.application_short_payments
               WHERE application_no = OLD.application_no AND resolved_at IS NULL) THEN
        RAISE EXCEPTION 'Treasury must reconcile the short payment first.' USING ERRCODE = '22023';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER guard_application_cancellation_status
    BEFORE UPDATE OF status ON public.applications
    FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
    EXECUTE FUNCTION public.guard_application_cancellation_status();

CREATE FUNCTION public.record_short_payment(p_transaction_id UUID, p_actor UUID, p_revision INTEGER,
    p_amount NUMERIC) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_app_no VARCHAR(20);
    v_status TEXT;
    v_amount_due NUMERIC;
    v_existing public.application_short_payments%ROWTYPE;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.users u JOIN public.roles r USING(role_id)
                   WHERE u.user_id = p_actor AND u.is_active AND r.role_name IN ('Treasury_Officer', 'Admin')) THEN
        RAISE EXCEPTION 'Treasury authorization is required.' USING ERRCODE = '42501';
    END IF;
    SELECT a.application_no INTO v_app_no
    FROM public.transactions t JOIN public.assessments a ON a.id = t.assessment_id
    WHERE t.transaction_id = p_transaction_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Payment proof not found.' USING ERRCODE = 'P0002'; END IF;
    SELECT status::text INTO STRICT v_status FROM public.applications WHERE application_no = v_app_no FOR UPDATE;
    SELECT * INTO v_existing FROM public.application_short_payments WHERE application_no = v_app_no;
    IF v_existing.transaction_id = p_transaction_id AND v_existing.proof_revision = p_revision THEN
        IF v_existing.amount_received = p_amount THEN RETURN; END IF;
        RAISE EXCEPTION 'This proof already has a recorded short payment.' USING ERRCODE = '22023';
    END IF;
    IF v_status <> 'PaymentVerificationPending' OR p_revision IS NULL OR p_revision < 1 THEN
        RAISE EXCEPTION 'This payment proof is no longer pending.' USING ERRCODE = '22023';
    END IF;
    SELECT total_amount INTO STRICT v_amount_due FROM public.assessments WHERE application_no = v_app_no FOR UPDATE;
    IF p_amount IS NULL OR p_amount <= 0 OR p_amount >= v_amount_due OR p_amount <> round(p_amount, 2) THEN
        RAISE EXCEPTION 'Enter the received amount in pesos and centavos. It must be below the assessed total.' USING ERRCODE = '22023';
    END IF;

    PERFORM public.decide_online_payment_proof(p_transaction_id, p_actor, 'Rejected',
        'Treasury confirmed a short payment. Open the status tracker to see your balance and options.', p_revision);
    INSERT INTO public.application_short_payments(application_no, transaction_id, proof_revision, amount_received)
    VALUES(v_app_no, p_transaction_id, p_revision, p_amount)
    ON CONFLICT (application_no) DO UPDATE SET transaction_id = EXCLUDED.transaction_id,
        proof_revision = EXCLUDED.proof_revision, amount_received = EXCLUDED.amount_received,
        recorded_at = now(), requested_at = NULL, requested_reason = NULL, resolved_at = NULL, resolution_note = NULL;
    INSERT INTO public.audit_logs(user_id, action, entity_type, entity_id, new_value)
    VALUES(p_actor, 'SHORT_PAYMENT_RECORDED', 'applications', v_app_no,
        jsonb_build_object('transaction_id', p_transaction_id, 'proof_revision', p_revision,
                           'amount_received', p_amount, 'balance_due', v_amount_due - p_amount));
END $$;

CREATE FUNCTION public.cancel_application(p_application_no VARCHAR, p_actor UUID, p_reason TEXT,
    p_expected_action TEXT) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_status TEXT;
    v_short public.application_short_payments%ROWTYPE;
    v_reason TEXT := nullif(btrim(p_reason), '');
BEGIN
    IF v_reason IS NULL OR length(v_reason) NOT BETWEEN 3 AND 500 THEN
        RAISE EXCEPTION 'Enter a reason of 3 to 500 characters.' USING ERRCODE = '22023';
    END IF;
    IF p_expected_action IS NULL OR p_expected_action NOT IN ('cancel', 'request') THEN
        RAISE EXCEPTION 'Refresh the application before continuing.' USING ERRCODE = '22023';
    END IF;
    SELECT a.status::text INTO v_status FROM public.applications a
    JOIN public.businesses b USING(business_id) JOIN public.taxpayers t USING(taxpayer_id)
    JOIN public.users u ON u.user_id = t.user_id JOIN public.roles r USING(role_id)
    WHERE a.application_no = p_application_no AND u.user_id = p_actor AND u.is_active AND r.role_name = 'Applicant'
    FOR UPDATE OF a;
    IF NOT FOUND THEN RAISE EXCEPTION 'Application not found.' USING ERRCODE = 'P0002'; END IF;
    IF v_status = 'Cancelled' THEN RETURN 'Cancelled'; END IF;
    IF v_status NOT IN ('Pending','Under Review','Returned','Verified','For Assessment','Assessed','For Payment')
       OR EXISTS (SELECT 1 FROM public.permits WHERE application_no = p_application_no)
       OR EXISTS (SELECT 1 FROM public.assessments a JOIN public.transactions t ON t.assessment_id = a.id
                  WHERE a.application_no = p_application_no AND (t.or_number IS NOT NULL OR t.paid_at IS NOT NULL
                  OR t.verification_status IN ('Verified', 'Pending'))) THEN
        RAISE EXCEPTION 'This application cannot be cancelled at its current stage.' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_short FROM public.application_short_payments
    WHERE application_no = p_application_no AND resolved_at IS NULL;
    IF FOUND THEN
        IF v_short.requested_at IS NOT NULL THEN RETURN 'Requested'; END IF;
        IF p_expected_action <> 'request' THEN
            RAISE EXCEPTION 'Treasury recorded a short payment. Refresh to request cancellation.' USING ERRCODE = '22023';
        END IF;
        UPDATE public.application_short_payments SET requested_at = now(), requested_reason = v_reason
        WHERE application_no = p_application_no;
        INSERT INTO public.audit_logs(user_id, action, entity_type, entity_id, new_value)
        VALUES(p_actor, 'APPLICATION_CANCELLATION_REQUESTED', 'applications', p_application_no,
               jsonb_build_object('reason', v_reason, 'amount_received', v_short.amount_received));
        RETURN 'Requested';
    END IF;
    IF p_expected_action <> 'cancel' THEN
        RAISE EXCEPTION 'Treasury resolved the short payment. Refresh before cancelling.' USING ERRCODE = '22023';
    END IF;
    UPDATE public.applications SET status = 'Cancelled', cancelled_at = now(), cancelled_by = p_actor,
        cancellation_reason = v_reason, last_updated_by = p_actor WHERE application_no = p_application_no;
    INSERT INTO public.audit_logs(user_id, action, entity_type, entity_id, old_value, new_value)
    VALUES(p_actor, 'APPLICATION_CANCELLED', 'applications', p_application_no,
           jsonb_build_object('status', v_status), jsonb_build_object('status', 'Cancelled', 'reason', v_reason));
    RETURN 'Cancelled';
END $$;

CREATE FUNCTION public.resolve_short_payment(p_application_no VARCHAR, p_actor UUID,
    p_transaction_id UUID, p_revision INTEGER, p_cancel BOOLEAN, p_note TEXT) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_status TEXT;
    v_owner UUID;
    v_short public.application_short_payments%ROWTYPE;
    v_note TEXT := nullif(btrim(p_note), '');
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.users u JOIN public.roles r USING(role_id)
                   WHERE u.user_id = p_actor AND u.is_active AND r.role_name IN ('Treasury_Officer', 'Admin')) THEN
        RAISE EXCEPTION 'Treasury authorization is required.' USING ERRCODE = '42501';
    END IF;
    IF p_cancel IS NULL OR v_note IS NULL OR length(v_note) NOT BETWEEN 3 AND 500 THEN
        RAISE EXCEPTION 'Enter a reconciliation note of 3 to 500 characters.' USING ERRCODE = '22023';
    END IF;
    SELECT a.status::text, t.user_id INTO v_status, v_owner FROM public.applications a
    JOIN public.businesses b USING(business_id) JOIN public.taxpayers t USING(taxpayer_id)
    WHERE a.application_no = p_application_no FOR UPDATE OF a;
    IF NOT FOUND THEN RAISE EXCEPTION 'Application not found.' USING ERRCODE = 'P0002'; END IF;
    SELECT * INTO v_short FROM public.application_short_payments WHERE application_no = p_application_no;
    IF NOT FOUND OR (v_short.transaction_id, v_short.proof_revision) IS DISTINCT FROM (p_transaction_id, p_revision) THEN
        RAISE EXCEPTION 'This short payment has changed. Refresh before resolving it.' USING ERRCODE = '22023';
    END IF;
    IF v_short.resolved_at IS NOT NULL THEN
        IF p_cancel = (v_status = 'Cancelled') THEN RETURN; END IF;
        RAISE EXCEPTION 'This short payment was already resolved.' USING ERRCODE = '22023';
    END IF;
    IF v_status <> 'For Payment' OR p_cancel <> (v_short.requested_at IS NOT NULL) THEN
        RAISE EXCEPTION 'The cancellation request has changed. Refresh before resolving it.' USING ERRCODE = '22023';
    END IF;
    UPDATE public.application_short_payments SET resolved_at = now(), resolution_note = v_note WHERE application_no = p_application_no;
    IF p_cancel THEN
        UPDATE public.applications SET status = 'Cancelled', cancelled_at = now(), cancelled_by = p_actor,
            cancellation_reason = v_short.requested_reason, last_updated_by = p_actor WHERE application_no = p_application_no;
    END IF;
    INSERT INTO public.audit_logs(user_id, action, entity_type, entity_id, new_value)
    VALUES(p_actor, CASE WHEN p_cancel THEN 'APPLICATION_CANCELLED' ELSE 'SHORT_PAYMENT_RESOLVED' END,
        'applications', p_application_no, jsonb_build_object('amount_received', v_short.amount_received,
            'resolution', v_note, 'reason', v_short.requested_reason, 'transaction_id', v_short.transaction_id,
            'proof_revision', v_short.proof_revision));
    IF v_owner IS NOT NULL THEN
        INSERT INTO public.notifications(user_id, application_no, type, title, message, action_url)
        VALUES(v_owner, p_application_no,
            CASE WHEN p_cancel THEN 'APPLICATION_CANCELLED' ELSE 'SHORT_PAYMENT_RESOLVED' END,
            CASE WHEN p_cancel THEN 'Application cancelled' ELSE 'Short payment reconciled' END,
            CASE WHEN p_cancel THEN 'Treasury reconciled your payment and closed your application.'
                 ELSE 'Treasury reconciled the short payment. Check the current bill before paying again.' END,
            '/applicant/status?id=' || p_application_no);
    END IF;
END $$;

REVOKE ALL ON FUNCTION public.record_short_payment(UUID, UUID, INTEGER, NUMERIC),
    public.cancel_application(VARCHAR, UUID, TEXT, TEXT),
    public.resolve_short_payment(VARCHAR, UUID, UUID, INTEGER, BOOLEAN, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_short_payment(UUID, UUID, INTEGER, NUMERIC),
    public.cancel_application(VARCHAR, UUID, TEXT, TEXT),
    public.resolve_short_payment(VARCHAR, UUID, UUID, INTEGER, BOOLEAN, TEXT) TO service_role;
