BEGIN;

-- Preserve compatibility while current forms are still in use. Only an explicit
-- acknowledgement gets a timestamp. Historical rows retain a NULL timestamp.
ALTER TABLE public.applications
    ADD COLUMN privacy_agreed BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN privacy_agreed_at TIMESTAMPTZ;

COMMENT ON COLUMN public.applications.privacy_agreed_at IS
    'Server timestamp of the first explicit privacy acknowledgement. NULL for legacy submissions without a recorded acknowledgement.';

-- The multi-branch submit_applicant_application forwards the original payload
-- to submit_single_location_application, which writes the application header.
CREATE OR REPLACE FUNCTION public.submit_single_location_application(p_taxpayer_id UUID, p_payload JSONB)
RETURNS VARCHAR(20) LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
    v_app_no VARCHAR(20) := nullif(p_payload->>'application_no', '');
    v_business_id UUID;
    v_status TEXT;
    v_year TEXT := to_char(now() AT TIME ZONE 'Asia/Manila', 'YYYY');
    v_sequence INTEGER;
    v_barangay public.barangays%ROWTYPE;
    v_is_rented BOOLEAN := (p_payload->>'tenancy_type') = 'Rented';
BEGIN
    IF p_payload ? 'privacy_agreed' AND p_payload->'privacy_agreed' IS DISTINCT FROM 'true'::jsonb THEN
        RAISE EXCEPTION 'Acknowledge the privacy notice before submitting.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_barangay FROM public.barangays
    WHERE name = p_payload->>'barangay' AND is_active;
    IF NOT FOUND THEN RAISE EXCEPTION 'Select an active Liliw barangay' USING ERRCODE = '22023'; END IF;

    IF v_app_no IS NOT NULL THEN
        SELECT a.business_id, a.status::text INTO v_business_id, v_status
        FROM public.applications a JOIN public.businesses b ON b.business_id = a.business_id
        WHERE a.application_no = v_app_no AND b.taxpayer_id = p_taxpayer_id
        FOR UPDATE OF a, b;
        IF NOT FOUND THEN RAISE EXCEPTION 'Application not found' USING ERRCODE = 'P0002'; END IF;
        IF v_status NOT IN ('Draft', 'Returned') THEN
            RAISE EXCEPTION 'Only draft or returned applications can be submitted' USING ERRCODE = '22023';
        END IF;
    ELSE
        PERFORM pg_advisory_xact_lock(hashtext('ebpls.application.number.' || v_year));
        SELECT coalesce(max(substring(application_no FROM '[0-9]+$')::integer), 0) + 1 INTO v_sequence
        FROM public.applications WHERE application_no LIKE 'APP-' || v_year || '-%';
        v_app_no := 'APP-' || v_year || '-' || lpad(v_sequence::text, greatest(5, length(v_sequence::text)), '0');
        INSERT INTO public.businesses (taxpayer_id, business_name, org_type_id)
        VALUES (p_taxpayer_id, p_payload->>'business_name', (p_payload->>'org_type_id')::integer)
        RETURNING business_id INTO v_business_id;
    END IF;

    UPDATE public.businesses SET
        business_name = p_payload->>'business_name',
        trade_name = p_payload->>'trade_name',
        org_type_id = (p_payload->>'org_type_id')::integer,
        dti_sec_cda_reg_no = p_payload->>'dti_sec_cda_reg_no',
        is_franchise = coalesce((p_payload->>'is_franchise')::boolean, false),
        franchisor_name = p_payload->>'franchisor_name',
        applicant_gender = nullif(btrim(coalesce(p_payload->>'applicant_gender', '')), ''),
        male_employees = coalesce(nullif(btrim(coalesce(p_payload->>'male_employees', '')), '')::integer, 0),
        female_employees = coalesce(nullif(btrim(coalesce(p_payload->>'female_employees', '')), '')::integer, 0),
        lgu_male_employees = coalesce(nullif(btrim(coalesce(p_payload->>'lgu_male_employees', '')), '')::integer, 0),
        lgu_female_employees = coalesce(nullif(btrim(coalesce(p_payload->>'lgu_female_employees', '')), '')::integer, 0),
        address_line1 = p_payload->>'address_line1',
        barangay = v_barangay.name,
        city = 'Liliw',
        province = 'Laguna',
        latitude = v_barangay.latitude,
        longitude = v_barangay.longitude,
        tenancy_type = p_payload->>'tenancy_type',
        is_renting = v_is_rented,
        monthly_rental = CASE WHEN v_is_rented THEN nullif(btrim(coalesce(p_payload->>'monthly_rental', '')), '')::numeric ELSE NULL END,
        lessor_name = CASE WHEN v_is_rented THEN nullif(btrim(coalesce(p_payload->>'lessor_name', '')), '') ELSE NULL END,
        lessor_address = CASE WHEN v_is_rented THEN nullif(btrim(coalesce(p_payload->>'lessor_address', '')), '') ELSE NULL END,
        lessor_contact = CASE WHEN v_is_rented THEN nullif(btrim(coalesce(p_payload->>'lessor_contact', '')), '') ELSE NULL END,
        lessor_email = CASE WHEN v_is_rented THEN nullif(btrim(coalesce(p_payload->>'lessor_email', '')), '') ELSE NULL END,
        stall_unit_numbers = CASE WHEN jsonb_typeof(p_payload->'stall_unit_numbers') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(p_payload->'stall_unit_numbers')) ELSE '{}'::text[] END
    WHERE business_id = v_business_id;

    INSERT INTO public.applications (application_no, business_id, type_id, status, submitted_at, return_remarks, location_mismatch, privacy_agreed_at)
    VALUES (v_app_no, v_business_id, (p_payload->>'type_id')::integer, 'Pending', now(), NULL, false,
        CASE WHEN p_payload->'privacy_agreed' = 'true'::jsonb THEN now() END)
    ON CONFLICT (application_no) DO UPDATE SET
        type_id = EXCLUDED.type_id,
        status = 'Pending',
        submitted_at = now(),
        return_remarks = NULL,
        location_mismatch = false,
        privacy_agreed = applications.privacy_agreed OR EXCLUDED.privacy_agreed_at IS NOT NULL,
        privacy_agreed_at = coalesce(applications.privacy_agreed_at, EXCLUDED.privacy_agreed_at);

    DELETE FROM public.application_activities WHERE application_no = v_app_no;
    INSERT INTO public.application_activities (application_no, activity_id, capitalization, gross_sales_prev_year, metric_count, psic_code)
    SELECT v_app_no, (a->>'activity_id')::integer, (a->>'capitalization')::numeric,
           coalesce((a->>'gross_sales_prev_year')::numeric, 0), (a->>'metric_count')::integer,
           coalesce(nullif(btrim(coalesce(a->>'psic_code', '')), ''), (SELECT ba.psic_code FROM public.business_activities ba WHERE ba.id = (a->>'activity_id')::integer))
    FROM jsonb_array_elements(p_payload->'activities') a;

    DELETE FROM public.doc_verifications WHERE application_no = v_app_no;
    INSERT INTO public.doc_verifications (application_no, requirement_id, status, file_path)
    SELECT v_app_no, (d->>'requirement_id')::integer, 'Pending', string_agg(d->>'file_path', ',' ORDER BY ord)
    FROM jsonb_array_elements(p_payload->'documents') WITH ORDINALITY AS files(d, ord)
    GROUP BY (d->>'requirement_id')::integer;

    DELETE FROM public.application_drafts WHERE taxpayer_id = p_taxpayer_id;
    RETURN v_app_no;
END $$;

CREATE OR REPLACE FUNCTION public.submit_renewal_application(p_taxpayer_id UUID, p_payload JSONB)
RETURNS VARCHAR(20) LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_biz public.businesses%ROWTYPE;
    v_app_no VARCHAR(20);
    v_year TEXT := to_char(now() AT TIME ZONE 'Asia/Manila', 'YYYY');
    v_sequence INTEGER;
    v_branch JSONB;
    v_branch_id UUID;
    v_barangay public.barangays%ROWTYPE;
    v_unselected_ids UUID[];
    v_is_rented BOOLEAN;
BEGIN
    IF p_payload ? 'privacy_agreed' AND p_payload->'privacy_agreed' IS DISTINCT FROM 'true'::jsonb THEN
        RAISE EXCEPTION 'Acknowledge the privacy notice before submitting.' USING ERRCODE = '22023';
    END IF;

    IF p_payload->>'business_id' IS NULL THEN
        RAISE EXCEPTION 'A business_id is required to file a renewal.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_biz FROM public.businesses
    WHERE business_id = (p_payload->>'business_id')::uuid AND taxpayer_id = p_taxpayer_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Business not found or not owned by taxpayer.' USING ERRCODE = 'P0002';
    END IF;

    IF v_biz.is_retired THEN
        RAISE EXCEPTION 'Cannot renew a retired business.' USING ERRCODE = '22023';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.permits p JOIN public.applications a USING (application_no)
        WHERE a.business_id = v_biz.business_id
    ) THEN
        RAISE EXCEPTION 'Only businesses with an issued permit can be renewed.' USING ERRCODE = '22023';
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.applications
        WHERE business_id = v_biz.business_id AND type_id = 2
          AND status::text NOT IN ('Completed', 'Returned')
    ) THEN
        RAISE EXCEPTION 'A renewal application is already in progress for this business.' USING ERRCODE = '22023';
    END IF;

    IF NOT (p_payload ? 'branches') OR jsonb_array_length(p_payload->'branches') < 1 THEN
        RAISE EXCEPTION 'At least one branch must be selected for renewal.' USING ERRCODE = '22023';
    END IF;

    IF p_payload ? 'applicant_gender' OR p_payload ? 'male_employees' OR p_payload ? 'female_employees' THEN
        UPDATE public.businesses SET
            applicant_gender = coalesce(nullif(btrim(coalesce(p_payload->>'applicant_gender', '')), ''), applicant_gender),
            male_employees = coalesce(nullif(btrim(coalesce(p_payload->>'male_employees', '')), '')::integer, male_employees),
            female_employees = coalesce(nullif(btrim(coalesce(p_payload->>'female_employees', '')), '')::integer, female_employees),
            lgu_male_employees = coalesce(nullif(btrim(coalesce(p_payload->>'lgu_male_employees', '')), '')::integer, lgu_male_employees),
            lgu_female_employees = coalesce(nullif(btrim(coalesce(p_payload->>'lgu_female_employees', '')), '')::integer, lgu_female_employees)
        WHERE business_id = v_biz.business_id;
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('ebpls.application.number.' || v_year));
    SELECT coalesce(max(substring(application_no FROM '[0-9]+$')::integer), 0) + 1 INTO v_sequence
    FROM public.applications WHERE application_no LIKE 'APP-' || v_year || '-%';
    v_app_no := 'APP-' || v_year || '-' || lpad(v_sequence::text, greatest(5, length(v_sequence::text)), '0');

    INSERT INTO public.applications (application_no, business_id, type_id, status, submitted_at, return_remarks, privacy_agreed_at)
    VALUES (v_app_no, v_biz.business_id, 2, 'Pending', now(), NULL,
        CASE WHEN p_payload->'privacy_agreed' = 'true'::jsonb THEN now() END);

    IF p_payload ? 'unselected_branch_ids' AND jsonb_array_length(p_payload->'unselected_branch_ids') > 0 THEN
        SELECT array_agg(value::text::uuid) INTO v_unselected_ids
        FROM jsonb_array_elements_text(p_payload->'unselected_branch_ids');

        UPDATE public.business_branches
        SET is_active = false
        WHERE business_id = v_biz.business_id AND branch_id = ANY(v_unselected_ids);
    END IF;

    FOR v_branch IN SELECT value FROM jsonb_array_elements(p_payload->'branches') LOOP
        v_is_rented := (v_branch->>'tenancy_type') = 'Rented';
        SELECT br.* INTO v_barangay FROM public.barangays br JOIN public.location_zones z ON z.id = br.zone_id
        WHERE br.name = v_branch->>'barangay' AND br.is_active AND z.is_active;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Select an active barangay and zone for every renewed branch' USING ERRCODE = '22023';
        END IF;

        IF v_branch->>'branch_id' IS NOT NULL THEN
            UPDATE public.business_branches
            SET branch_name = v_branch->>'branch_name',
                address_line1 = v_branch->>'address_line1',
                barangay = v_barangay.name,
                zone_id = v_barangay.zone_id,
                latitude = v_barangay.latitude,
                longitude = v_barangay.longitude,
                tenancy_type = v_branch->>'tenancy_type',
                monthly_rental = CASE WHEN v_is_rented THEN coalesce(nullif(btrim(coalesce(v_branch->>'monthly_rental', '')), '')::numeric, monthly_rental) ELSE NULL END,
                lessor_name = CASE WHEN v_is_rented THEN coalesce(nullif(btrim(coalesce(v_branch->>'lessor_name', '')), ''), lessor_name) ELSE NULL END,
                lessor_address = CASE WHEN v_is_rented THEN coalesce(nullif(btrim(coalesce(v_branch->>'lessor_address', '')), ''), lessor_address) ELSE NULL END,
                lessor_contact = CASE WHEN v_is_rented THEN coalesce(nullif(btrim(coalesce(v_branch->>'lessor_contact', '')), ''), lessor_contact) ELSE NULL END,
                lessor_email = CASE WHEN v_is_rented THEN coalesce(nullif(btrim(coalesce(v_branch->>'lessor_email', '')), ''), lessor_email) ELSE NULL END,
                stall_unit_numbers = CASE WHEN jsonb_typeof(v_branch->'stall_unit_numbers') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(v_branch->'stall_unit_numbers')) ELSE '{}'::text[] END,
                is_active = true
            WHERE branch_id = (v_branch->>'branch_id')::uuid AND business_id = v_biz.business_id
            RETURNING branch_id INTO v_branch_id;
        ELSE
            INSERT INTO public.business_branches(
                business_id, branch_key, branch_name, address_line1, barangay, zone_id,
                latitude, longitude, tenancy_type, monthly_rental, lessor_name, lessor_address, lessor_contact, lessor_email,
                stall_unit_numbers, is_main, is_active
            )
            VALUES(
                v_biz.business_id, coalesce(v_branch->>'branch_key', gen_random_uuid()::text),
                v_branch->>'branch_name', v_branch->>'address_line1', v_barangay.name, v_barangay.zone_id,
                v_barangay.latitude, v_barangay.longitude, v_branch->>'tenancy_type',
                CASE WHEN v_is_rented THEN nullif(btrim(coalesce(v_branch->>'monthly_rental', '')), '')::numeric ELSE NULL END,
                CASE WHEN v_is_rented THEN nullif(btrim(coalesce(v_branch->>'lessor_name', '')), '') ELSE NULL END,
                CASE WHEN v_is_rented THEN nullif(btrim(coalesce(v_branch->>'lessor_address', '')), '') ELSE NULL END,
                CASE WHEN v_is_rented THEN nullif(btrim(coalesce(v_branch->>'lessor_contact', '')), '') ELSE NULL END,
                CASE WHEN v_is_rented THEN nullif(btrim(coalesce(v_branch->>'lessor_email', '')), '') ELSE NULL END,
                CASE WHEN jsonb_typeof(v_branch->'stall_unit_numbers') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(v_branch->'stall_unit_numbers')) ELSE '{}'::text[] END,
                coalesce((v_branch->>'is_main')::boolean, false), true
            )
            RETURNING branch_id INTO v_branch_id;
        END IF;

        IF v_branch->>'branch_key' = 'main' OR coalesce((v_branch->>'is_main')::boolean, false) THEN
            UPDATE public.businesses b
            SET tenancy_type = bb.tenancy_type,
                is_renting = (bb.tenancy_type = 'Rented'),
                monthly_rental = bb.monthly_rental,
                lessor_name = bb.lessor_name,
                lessor_address = bb.lessor_address,
                lessor_contact = bb.lessor_contact,
                lessor_email = bb.lessor_email
            FROM public.business_branches bb
            WHERE b.business_id = v_biz.business_id AND bb.branch_id = v_branch_id;
        END IF;

        IF NOT (v_branch ? 'activities') OR jsonb_array_length(v_branch->'activities') < 1 THEN
            RAISE EXCEPTION 'Every renewed branch must have at least one active line of business' USING ERRCODE = '22023';
        END IF;

        INSERT INTO public.application_activities(application_no, activity_id, branch_id, capitalization, gross_sales_prev_year, metric_count, psic_code)
        SELECT v_app_no, (a->>'activity_id')::integer, v_branch_id,
               coalesce((a->>'capitalization')::numeric, 0),
               coalesce((a->>'gross_sales_prev_year')::numeric, 0),
               (a->>'metric_count')::integer,
               coalesce(nullif(btrim(coalesce(a->>'psic_code', '')), ''), (SELECT ba.psic_code FROM public.business_activities ba WHERE ba.id = (a->>'activity_id')::integer))
        FROM jsonb_array_elements(v_branch->'activities') a;
    END LOOP;

    IF p_payload ? 'documents' AND jsonb_array_length(p_payload->'documents') > 0 THEN
        INSERT INTO public.doc_verifications (application_no, requirement_id, status, file_path)
        SELECT v_app_no, (d->>'requirement_id')::integer, 'Pending', string_agg(d->>'file_path', ',' ORDER BY ord)
        FROM jsonb_array_elements(p_payload->'documents') WITH ORDINALITY AS files(d, ord)
        GROUP BY (d->>'requirement_id')::integer;

        INSERT INTO public.application_document_files(application_no, requirement_id, branch_id, file_path, position)
        SELECT v_app_no, (d->>'requirement_id')::integer, b.branch_id, d->>'file_path', ord::integer
        FROM jsonb_array_elements(p_payload->'documents') WITH ORDINALITY AS documents(d, ord)
        LEFT JOIN public.business_branches b ON b.business_id = v_biz.business_id AND (b.branch_key = d->>'branch_key' OR b.branch_id::text = d->>'branch_id');
    END IF;

    INSERT INTO public.audit_logs(user_id, action, entity_type, entity_id, new_value)
    VALUES(p_taxpayer_id, 'RENEWAL_APPLICATION_SUBMITTED', 'applications', v_app_no,
        jsonb_build_object('business_id', v_biz.business_id, 'bin', v_biz.bin, 'application_no', v_app_no, 'type_id', 2));

    RETURN v_app_no;
END $$;

ALTER TYPE public.email_trigger_event ADD VALUE IF NOT EXISTS 'PERMIT_EXPIRY_WARNING_60';
ALTER TYPE public.email_trigger_event ADD VALUE IF NOT EXISTS 'PERMIT_EXPIRY_WARNING_30';
ALTER TYPE public.email_trigger_event ADD VALUE IF NOT EXISTS 'PERMIT_EXPIRY_WARNING_15';
ALTER TYPE public.email_trigger_event ADD VALUE IF NOT EXISTS 'PERMIT_EXPIRY_WARNING_7';
ALTER TYPE public.email_trigger_event ADD VALUE IF NOT EXISTS 'PERMIT_EXPIRED_UNRENEWED';

ALTER TABLE public.permit_expiry_logs
    DROP CONSTRAINT permit_expiry_logs_warning_tier_check,
    ADD CONSTRAINT permit_expiry_logs_warning_tier_check CHECK (warning_tier IN (60, 30, 15, 7, 0));

CREATE OR REPLACE FUNCTION public.get_expiring_permits(p_reference_date TIMESTAMPTZ DEFAULT now())
RETURNS TABLE (
    permit_no VARCHAR(50),
    business_id UUID,
    bin VARCHAR(50),
    business_name VARCHAR(255),
    taxpayer_user_id UUID,
    taxpayer_name TEXT,
    taxpayer_email TEXT,
    expires_at TIMESTAMPTZ,
    days_remaining INTEGER,
    warning_tier INTEGER
) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
WITH latest_permits AS (
    SELECT DISTINCT ON (b.business_id)
        p.permit_no, b.business_id, b.bin, b.business_name,
        u.user_id AS taxpayer_user_id,
        (t.first_name || ' ' || t.last_name) AS taxpayer_name,
        u.email::text AS taxpayer_email,
        p.expires_at,
        (p.expires_at AT TIME ZONE 'Asia/Manila')::date
        - (p_reference_date AT TIME ZONE 'Asia/Manila')::date AS days_remaining
    FROM public.permits p
    JOIN public.applications a ON a.application_no = p.application_no
    JOIN public.businesses b ON b.business_id = a.business_id
    JOIN public.taxpayers t ON t.taxpayer_id = b.taxpayer_id
    JOIN public.users u ON u.user_id = t.user_id
    WHERE NOT b.is_retired AND p.issued_at <= p_reference_date
    -- A newer permit suppresses reminders for the previous permit even if
    -- the new expiry is outside the notification window.
    ORDER BY b.business_id, p.expires_at DESC, p.issued_at DESC, p.permit_no DESC
), classified AS (
    SELECT lp.*,
        CASE
            WHEN lp.expires_at < p_reference_date THEN 0
            WHEN lp.days_remaining <= 7 THEN 7
            WHEN lp.days_remaining <= 15 THEN 15
            WHEN lp.days_remaining <= 30 THEN 30
        END AS warning_tier
    FROM latest_permits lp
)
SELECT c.*
FROM classified c
WHERE c.warning_tier IS NOT NULL
  AND NOT EXISTS (
      SELECT 1 FROM public.permit_expiry_logs l
      WHERE l.permit_no = c.permit_no AND l.warning_tier = c.warning_tier
  );
$$;

-- These functions read private contact information or write the deduplication
-- log. Only the server uses them.
REVOKE ALL ON FUNCTION public.get_expiring_permits(TIMESTAMPTZ),
    public.log_permit_expiry_notification(VARCHAR,UUID,INTEGER,TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_expiring_permits(TIMESTAMPTZ),
    public.log_permit_expiry_notification(VARCHAR,UUID,INTEGER,TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.get_taxpayer_approved_businesses(p_taxpayer_id UUID)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
SELECT coalesce(jsonb_agg(
    jsonb_build_object(
        'business_id', b.business_id,
        'bin', b.bin,
        'business_name', b.business_name,
        'trade_name', b.trade_name,
        'org_type_id', b.org_type_id,
        'org_type_name', ot.name,
        'address_line1', b.address_line1,
        'barangay', b.barangay,
        'applicant_gender', b.applicant_gender,
        'male_employees', b.male_employees,
        'female_employees', b.female_employees,
        'lgu_male_employees', b.lgu_male_employees,
        'lgu_female_employees', b.lgu_female_employees,
        'monthly_rental', b.monthly_rental,
        'permit_no', p.permit_no,
        'permit_issued_at', p.issued_at,
        'permit_expires_at', p.expires_at,
        'is_expired', (p.expires_at < now()),
        'days_until_expiry', greatest(0, floor(extract(epoch FROM (p.expires_at - now())) / 86400)::integer),
        'branches', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                'branch_id', bb.branch_id,
                'branch_key', bb.branch_key,
                'branch_name', bb.branch_name,
                'address_line1', bb.address_line1,
                'barangay', bb.barangay,
                'tenancy_type', bb.tenancy_type,
                'monthly_rental', bb.monthly_rental,
                'stall_unit_numbers', bb.stall_unit_numbers,
                'is_main', bb.is_main,
                'is_active', bb.is_active,
                'activities', coalesce((
                    SELECT jsonb_agg(jsonb_build_object(
                        'activity_id', ba.id,
                        'name', ba.name,
                        'psic_code', coalesce(nullif(btrim(aa.psic_code), ''), ba.psic_code),
                        'capitalization', aa.capitalization,
                        'gross_sales_prev_year', aa.gross_sales_prev_year,
                        'metric_count', aa.metric_count
                    ) ORDER BY aa.id)
                    FROM public.application_activities aa
                    JOIN public.business_activities ba ON ba.id = aa.activity_id
                    WHERE aa.application_no = a.application_no AND (aa.branch_id = bb.branch_id OR (aa.branch_id IS NULL AND bb.is_main))
                ), '[]'::jsonb)
            ) ORDER BY bb.is_main DESC, bb.branch_name)
            FROM public.business_branches bb
            WHERE bb.business_id = b.business_id
        ), '[]'::jsonb),
        'has_pending_renewal', EXISTS (
            SELECT 1 FROM public.applications ren_app
            WHERE ren_app.business_id = b.business_id
              AND ren_app.type_id = 2
              AND ren_app.status::text NOT IN ('Completed', 'Returned')
        ),
        'pending_renewal_app_no', (
            SELECT ren_app.application_no FROM public.applications ren_app
            WHERE ren_app.business_id = b.business_id
              AND ren_app.type_id = 2
              AND ren_app.status::text NOT IN ('Completed', 'Returned')
            ORDER BY ren_app.created_at DESC LIMIT 1
        )
    ) ORDER BY b.created_at DESC
), '[]'::jsonb)
FROM public.businesses b
JOIN public.organization_types ot ON ot.id = b.org_type_id
JOIN LATERAL (
    SELECT p.permit_no, p.issued_at, p.expires_at, a.application_no
    FROM public.permits p
    JOIN public.applications a ON a.application_no = p.application_no
    WHERE a.business_id = b.business_id
    ORDER BY p.expires_at DESC, p.created_at DESC
    LIMIT 1
) p ON true
JOIN public.applications a ON a.application_no = p.application_no
WHERE b.taxpayer_id = p_taxpayer_id AND NOT b.is_retired;
$$;

COMMIT;
