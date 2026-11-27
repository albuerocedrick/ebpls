BEGIN;

CREATE FUNCTION public.record_otc_payment(
    p_application_no VARCHAR, p_cashier UUID, p_amount NUMERIC,
    p_tender TEXT, p_check_number TEXT DEFAULT NULL, p_bank_name TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    v_app public.applications%ROWTYPE;
    v_assessment public.assessments%ROWTYPE;
    v_tx public.transactions%ROWTYPE;
    v_day TEXT := to_char(now() AT TIME ZONE 'UTC', 'YYYYMMDD');
    v_next TEXT;
    v_permit JSONB;
    v_rejected_proof JSONB;
    v_recipient RECORD;
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.users u JOIN public.roles r USING (role_id)
        WHERE u.user_id=p_cashier AND u.is_active AND r.role_name IN ('Treasury_Officer','Admin')
    ) THEN
        RAISE EXCEPTION 'Treasury authorization is required.' USING ERRCODE='42501';
    END IF;
    IF p_amount IS NULL OR p_amount NOT BETWEEN 0.01 AND 9999999999.99 OR p_amount <> round(p_amount,2)
       OR p_tender IS NULL OR p_tender NOT IN ('Cash','Manager Check')
       OR (p_tender='Manager Check' AND (
           coalesce(length(btrim(p_check_number)),0) NOT BETWEEN 1 AND 50
           OR coalesce(length(btrim(p_bank_name)),0) NOT BETWEEN 1 AND 100)) THEN
        RAISE EXCEPTION 'Enter a valid Cash or Manager Check payment.' USING ERRCODE='22023';
    END IF;
    p_check_number := CASE WHEN p_tender='Manager Check' THEN btrim(p_check_number) END;
    p_bank_name := CASE WHEN p_tender='Manager Check' THEN btrim(p_bank_name) END;

    SELECT * INTO v_app FROM public.applications WHERE application_no=p_application_no FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Application not found.' USING ERRCODE='P0002'; END IF;
    SELECT * INTO v_assessment FROM public.assessments WHERE application_no=p_application_no FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Assessment not found.' USING ERRCODE='P0002'; END IF;
    SELECT * INTO v_tx FROM public.transactions WHERE assessment_id=v_assessment.id FOR UPDATE;
    IF FOUND THEN
        IF v_app.status::text IN ('Paid','Completed') AND v_tx.or_number IS NOT NULL
           AND (v_tx.cashier_id,v_tx.tendered_type,v_tx.amount_tendered,v_tx.check_number,v_tx.bank_name)
               IS NOT DISTINCT FROM (p_cashier,p_tender,p_amount,p_check_number,p_bank_name) THEN
            RETURN jsonb_build_object('transaction',to_jsonb(v_tx),'already_recorded',true);
        END IF;
        IF v_tx.verification_status IS DISTINCT FROM 'Rejected' OR v_tx.or_number IS NOT NULL
           OR v_tx.tendered_type NOT IN ('GCash','Bank Transfer') THEN
            RAISE EXCEPTION 'A payment or pending proof already exists for this bill.' USING ERRCODE='23505';
        END IF;
        v_rejected_proof := jsonb_build_object('tendered_type',v_tx.tendered_type,
            'reference',v_tx.payment_reference_no,'proof_file_path',v_tx.proof_file_path,'rejection_reason',v_tx.rejection_reason);
    END IF;
    IF v_app.status::text <> 'For Payment' OR v_assessment.total_amount <= 0 THEN
        RAISE EXCEPTION 'The application is not ready for payment.' USING ERRCODE='22023';
    END IF;
    IF p_amount < v_assessment.total_amount THEN
        RAISE EXCEPTION 'Tendered amount is less than the current amount due. Refresh the assessment.' USING ERRCODE='22023';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('ebpls.otc.sequence'), v_day::integer);
    SELECT (coalesce(max(substring(or_number FROM ('^OTC-' || v_day || '-([0-9]{1,12})$'))::bigint),0)+1)::text
    INTO v_next FROM public.transactions WHERE or_number LIKE 'OTC-' || v_day || '-%';

    -- Replace a rejected online proof in the only transaction slot for this bill.
    -- Rejection details already remain in the audit trail.
    INSERT INTO public.transactions(
        assessment_id,or_number,amount_due,amount_tendered,change_amount,tendered_type,
        check_number,bank_name,cashier_id,paid_at,verification_status
    ) VALUES (
        v_assessment.id,'OTC-' || v_day || '-' || lpad(v_next,greatest(6,length(v_next)),'0'),
        v_assessment.total_amount,p_amount,p_amount-v_assessment.total_amount,p_tender,
        p_check_number,p_bank_name,p_cashier,now(),'Verified'
    )
    ON CONFLICT (assessment_id) DO UPDATE SET
        or_number=EXCLUDED.or_number,amount_due=EXCLUDED.amount_due,amount_tendered=EXCLUDED.amount_tendered,
        change_amount=EXCLUDED.change_amount,tendered_type=p_tender,check_number=p_check_number,
        bank_name=p_bank_name,cashier_id=p_cashier,paid_at=now(),verification_status='Verified',
        proof_file_path=NULL,payment_reference_no=NULL,rejection_reason=NULL,verified_by=NULL,verified_at=NULL,
        payment_date=EXCLUDED.payment_date
    WHERE transactions.transaction_id=v_tx.transaction_id
      AND transactions.verification_status='Rejected' AND transactions.or_number IS NULL
    RETURNING * INTO v_tx;
    IF NOT FOUND THEN RAISE EXCEPTION 'The bill already has a payment.' USING ERRCODE='23505'; END IF;

    UPDATE public.applications SET status='Paid',last_updated_by=p_cashier WHERE application_no=p_application_no;
    v_permit := public.issue_business_permit(p_application_no,p_cashier);
    UPDATE public.applications SET status='Completed',last_updated_by=p_cashier WHERE application_no=p_application_no;

    SELECT u.user_id,u.email,t.first_name,t.last_name,b.business_name INTO v_recipient
    FROM public.businesses b JOIN public.taxpayers t USING(taxpayer_id) JOIN public.users u ON u.user_id=t.user_id
    WHERE b.business_id=v_app.business_id;
    IF v_recipient.user_id IS NOT NULL THEN
        INSERT INTO public.notifications(user_id,application_no,type,title,message,action_url)
        VALUES(v_recipient.user_id,p_application_no,'PAYMENT_CONFIRMED','Payment Confirmed',
            'Your OTC payment is confirmed. Your Official Receipt and business permit are ready.',
            '/applicant/status?id=' || p_application_no);
    END IF;
    INSERT INTO public.audit_logs(user_id,action,entity_type,entity_id,old_value,new_value)
    VALUES(p_cashier,'OTC_PAYMENT_RECORDED','transactions',v_tx.transaction_id::text,v_rejected_proof,
        jsonb_build_object('application_no',p_application_no,'or_number',v_tx.or_number,'amount_due',v_tx.amount_due,
            'amount_tendered',v_tx.amount_tendered,'permit_no',v_permit->>'permit_no'));
    RETURN jsonb_build_object('transaction',to_jsonb(v_tx),'permit',v_permit,
        'recipient',to_jsonb(v_recipient),'already_recorded',false);
END $$;

CREATE FUNCTION public.queue_permit_expiry_alert(
    p_permit_no VARCHAR, p_reference_date TIMESTAMPTZ, p_tier INTEGER,
    p_title TEXT, p_message TEXT, p_action_url TEXT,
    p_subject TEXT, p_payload JSONB
) RETURNS JSONB
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    v_eligible RECORD;
    v_alert_id UUID;
    v_email_id UUID;
    v_event public.email_trigger_event;
BEGIN
    SELECT * INTO v_eligible
    FROM public.get_expiring_permits(p_reference_date) p
    WHERE p.permit_no=p_permit_no AND p.warning_tier=p_tier;
    IF NOT FOUND THEN RETURN NULL; END IF;

    v_event := CASE p_tier
        WHEN 30 THEN 'PERMIT_EXPIRY_WARNING_30'::public.email_trigger_event
        WHEN 15 THEN 'PERMIT_EXPIRY_WARNING_15'::public.email_trigger_event
        WHEN 7 THEN 'PERMIT_EXPIRY_WARNING_7'::public.email_trigger_event
        WHEN 0 THEN 'PERMIT_EXPIRED_UNRENEWED'::public.email_trigger_event
    END;
    IF v_event IS NULL THEN RAISE EXCEPTION 'Unsupported expiry tier.' USING ERRCODE='22023'; END IF;

    INSERT INTO public.permit_expiry_logs(permit_no,business_id,warning_tier,notification_channel)
    VALUES(p_permit_no,v_eligible.business_id,p_tier,
        CASE WHEN nullif(v_eligible.taxpayer_email,'') IS NULL THEN 'in_app' ELSE 'both' END)
    ON CONFLICT (permit_no,warning_tier) DO NOTHING RETURNING id INTO v_alert_id;
    IF v_alert_id IS NULL THEN RETURN NULL; END IF;

    INSERT INTO public.notifications(user_id,type,title,message,action_url)
    VALUES(v_eligible.taxpayer_user_id,
        CASE WHEN p_tier=0 THEN 'PERMIT_EXPIRED_UNRENEWED'
             WHEN p_tier IN (7,15) THEN 'PERMIT_EXPIRY_URGENT' ELSE 'PERMIT_EXPIRY_WARNING' END,
        p_title,p_message,p_action_url);
    IF nullif(v_eligible.taxpayer_email,'') IS NOT NULL THEN
        INSERT INTO public.email_notifications(trigger_event,recipient_email,recipient_name,subject,payload)
        VALUES(v_event,v_eligible.taxpayer_email,left(v_eligible.taxpayer_name,200),p_subject,p_payload)
        RETURNING id INTO v_email_id;
    END IF;
    INSERT INTO public.audit_logs(action,entity_type,entity_id,new_value)
    VALUES('EXPIRY_MONITOR_DISPATCHED','permits',p_permit_no,
        jsonb_build_object('warning_tier',p_tier,'business_id',v_eligible.business_id,'email_notification_id',v_email_id));
    RETURN jsonb_build_object('email_id',v_email_id,'recipient_email',v_eligible.taxpayer_email);
END $$;

REVOKE ALL ON FUNCTION public.record_otc_payment(VARCHAR,UUID,NUMERIC,TEXT,TEXT,TEXT),
    public.queue_permit_expiry_alert(VARCHAR,TIMESTAMPTZ,INTEGER,TEXT,TEXT,TEXT,TEXT,JSONB)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_otc_payment(VARCHAR,UUID,NUMERIC,TEXT,TEXT,TEXT),
    public.queue_permit_expiry_alert(VARCHAR,TIMESTAMPTZ,INTEGER,TEXT,TEXT,TEXT,TEXT,JSONB) TO service_role;

COMMIT;
