BEGIN;

-- =================================================================
-- Migration: 055_psic_rental_gender_penalty.sql
-- Purpose:   Phase 1 (Dev 1) — Add PSIC codes for business activities,
--            monthly rental & lessor details for rented premises,
--            applicant gender & employee counts for Health Permit,
--            and Treasury penalty support on assessments.
-- =================================================================

-- -----------------------------------------------------------------
-- 1. PSIC Code Support (#1)
-- -----------------------------------------------------------------
ALTER TABLE public.business_activities
    ADD COLUMN IF NOT EXISTS psic_code VARCHAR(20);

ALTER TABLE public.application_activities
    ADD COLUMN IF NOT EXISTS psic_code VARCHAR(20);

UPDATE public.business_activities
SET psic_code = CASE name
    WHEN 'General Merchandise / Retail Trade' THEN '4719'
    WHEN 'Food and Beverage Service (Restaurant / Eatery / Carinderia)' THEN '5610'
    WHEN 'Food Manufacturing and Processing' THEN '1079'
    WHEN 'Wholesale Trade' THEN '4690'
    WHEN 'Personal Services (Salon, Spa, Laundry, etc.)' THEN '9609'
    WHEN 'Professional Services (Legal, Medical, Accounting, Consultancy)' THEN '6910'
    WHEN 'Financial Services (Lending, Pawnshop, Money Changer)' THEN '6499'
    WHEN 'Lodging / Accommodation Services' THEN '5510'
    WHEN 'Transportation and Logistics' THEN '4923'
    WHEN 'Construction and Contracting' THEN '4100'
    WHEN 'Educational Services' THEN '8549'
    WHEN 'Entertainment and Recreation' THEN '9329'
    WHEN 'Hardware and Construction Materials' THEN '4752'
    WHEN 'Agricultural Products and Supplies' THEN '4620'
    WHEN 'Pharmaceutical / Drug Store' THEN '4772'
    WHEN 'Information Technology and Communications' THEN '6209'
    WHEN 'Real Estate Activities' THEN '6810'
    WHEN 'Other Services' THEN '9609'
    WHEN 'Hotel / Hostel / Hometel' THEN '5510'
    WHEN 'Apartment' THEN '6810'
    WHEN 'Resort' THEN '5510'
    WHEN 'Event''s Place' THEN '6810'
    WHEN 'Storage' THEN '5210'
    WHEN 'Piggery' THEN '0145'
    WHEN 'Poultry' THEN '0146'
    WHEN 'Hatchery' THEN '0146'
    WHEN 'Gasoline Refilling Station' THEN '4730'
    WHEN 'Cemetery' THEN '9603'
    WHEN 'Parking' THEN '5221'
    WHEN 'Space Rental' THEN '6810'
    WHEN 'Banks / Banking' THEN '6419'
    WHEN 'Mini Mart' THEN '4711'
    WHEN 'Groceries' THEN '4711'
    WHEN 'Water Refilling Station' THEN '3600'
    WHEN 'LPG Dealer / Retailer' THEN '4773'
    WHEN 'Lumber Industry' THEN '1610'
    WHEN 'Lambanog Industry' THEN '1101'
    WHEN 'Remittance Center' THEN '6619'
    WHEN 'Microfinance' THEN '6492'
    WHEN 'Commercial Establishment' THEN '4719'
    ELSE coalesce(psic_code, '4799')
END
WHERE psic_code IS NULL;

-- -----------------------------------------------------------------
-- 2. Monthly Rental (#3) + Applicant Gender & Employee Counts (#4)
-- -----------------------------------------------------------------
ALTER TABLE public.businesses
    ADD COLUMN IF NOT EXISTS applicant_gender VARCHAR(20) CHECK (applicant_gender IN ('Male', 'Female')),
    ADD COLUMN IF NOT EXISTS male_employees INTEGER NOT NULL DEFAULT 0 CHECK (male_employees >= 0),
    ADD COLUMN IF NOT EXISTS female_employees INTEGER NOT NULL DEFAULT 0 CHECK (female_employees >= 0),
    ADD COLUMN IF NOT EXISTS lgu_male_employees INTEGER NOT NULL DEFAULT 0 CHECK (lgu_male_employees >= 0),
    ADD COLUMN IF NOT EXISTS lgu_female_employees INTEGER NOT NULL DEFAULT 0 CHECK (lgu_female_employees >= 0),
    ADD COLUMN IF NOT EXISTS monthly_rental NUMERIC(12, 2) CHECK (monthly_rental >= 0),
    ADD COLUMN IF NOT EXISTS lessor_name VARCHAR(255),
    ADD COLUMN IF NOT EXISTS lessor_address VARCHAR(255),
    ADD COLUMN IF NOT EXISTS lessor_contact VARCHAR(100),
    ADD COLUMN IF NOT EXISTS lessor_email VARCHAR(255);

ALTER TABLE public.business_branches
    ADD COLUMN IF NOT EXISTS monthly_rental NUMERIC(12, 2) CHECK (monthly_rental >= 0),
    ADD COLUMN IF NOT EXISTS lessor_name VARCHAR(255),
    ADD COLUMN IF NOT EXISTS lessor_address VARCHAR(255),
    ADD COLUMN IF NOT EXISTS lessor_contact VARCHAR(100),
    ADD COLUMN IF NOT EXISTS lessor_email VARCHAR(255);

-- Keep main branch synchronized including rental & lessor details
CREATE OR REPLACE FUNCTION public.sync_main_business_branch() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    INSERT INTO public.business_branches(
        business_id, branch_key, branch_name, address_line1, barangay, zone_id,
        latitude, longitude, tenancy_type, stall_unit_numbers,
        monthly_rental, lessor_name, lessor_address, lessor_contact, lessor_email,
        is_main, is_active
    )
    VALUES (
        NEW.business_id, 'main', 'Main branch', NEW.address_line1, NEW.barangay,
        (SELECT zone_id FROM public.barangays WHERE name = NEW.barangay), NEW.latitude, NEW.longitude,
        NEW.tenancy_type, NEW.stall_unit_numbers,
        NEW.monthly_rental, NEW.lessor_name, NEW.lessor_address, NEW.lessor_contact, NEW.lessor_email,
        true, NOT NEW.is_retired
    )
    ON CONFLICT (business_id, branch_key) DO UPDATE SET
        address_line1 = EXCLUDED.address_line1,
        barangay = EXCLUDED.barangay,
        zone_id = EXCLUDED.zone_id,
        latitude = EXCLUDED.latitude,
        longitude = EXCLUDED.longitude,
        tenancy_type = EXCLUDED.tenancy_type,
        stall_unit_numbers = EXCLUDED.stall_unit_numbers,
        monthly_rental = EXCLUDED.monthly_rental,
        lessor_name = EXCLUDED.lessor_name,
        lessor_address = EXCLUDED.lessor_address,
        lessor_contact = EXCLUDED.lessor_contact,
        lessor_email = EXCLUDED.lessor_email,
        is_active = EXCLUDED.is_active;
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS businesses_sync_main_branch ON public.businesses;
CREATE TRIGGER businesses_sync_main_branch
AFTER INSERT OR UPDATE OF address_line1, barangay, latitude, longitude, tenancy_type, is_renting, stall_unit_numbers, monthly_rental, lessor_name, lessor_address, lessor_contact, lessor_email, is_retired
ON public.businesses FOR EACH ROW EXECUTE FUNCTION public.sync_main_business_branch();

-- Update submission RPCs to persist PSIC, rental, and gender/employee fields safely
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

    INSERT INTO public.applications (application_no, business_id, type_id, status, submitted_at, return_remarks, location_mismatch)
    VALUES (v_app_no, v_business_id, (p_payload->>'type_id')::integer, 'Pending', now(), NULL, false)
    ON CONFLICT (application_no) DO UPDATE SET
        type_id = EXCLUDED.type_id,
        status = 'Pending',
        submitted_at = now(),
        return_remarks = NULL,
        location_mismatch = false;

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

CREATE OR REPLACE FUNCTION public.submit_applicant_application(p_taxpayer_id UUID, p_payload JSONB)
RETURNS VARCHAR(20) LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
    v_app_no VARCHAR(20);
    v_business_id UUID;
    v_branch JSONB;
    v_key TEXT;
    v_branch_id UUID;
    v_barangay public.barangays%ROWTYPE;
    v_previous_branch_ids UUID[];
    v_is_rented BOOLEAN;
BEGIN
    IF NOT (p_payload ? 'branches') THEN
        RETURN public.submit_single_location_application(p_taxpayer_id, p_payload);
    END IF;
    IF jsonb_array_length(p_payload->'branches') < 1
       OR p_payload->'branches'->0->>'branch_key' IS DISTINCT FROM 'main' THEN
        RAISE EXCEPTION 'The application must include a main branch' USING ERRCODE = '22023';
    END IF;
    IF p_payload->>'application_no' IS NOT NULL THEN
        SELECT array_agg(DISTINCT aa.branch_id) INTO v_previous_branch_ids
        FROM public.applications a JOIN public.businesses b USING (business_id)
        JOIN public.application_activities aa USING (application_no)
        WHERE a.application_no = p_payload->>'application_no' AND b.taxpayer_id = p_taxpayer_id AND aa.branch_id IS NOT NULL;
    END IF;

    v_branch := p_payload->'branches'->0;
    v_app_no := public.submit_single_location_application(p_taxpayer_id, p_payload || jsonb_build_object(
        'address_line1', v_branch->>'address_line1',
        'barangay', v_branch->>'barangay',
        'tenancy_type', v_branch->>'tenancy_type',
        'monthly_rental', v_branch->>'monthly_rental',
        'lessor_name', v_branch->>'lessor_name',
        'lessor_address', v_branch->>'lessor_address',
        'lessor_contact', v_branch->>'lessor_contact',
        'lessor_email', v_branch->>'lessor_email',
        'stall_unit_numbers', coalesce(v_branch->'stall_unit_numbers', '[]'::jsonb),
        'activities', '[]'::jsonb));
    SELECT business_id INTO STRICT v_business_id FROM public.applications WHERE application_no = v_app_no;

    UPDATE public.business_branches b SET is_active = false
    WHERE b.business_id = v_business_id AND b.branch_id = ANY(v_previous_branch_ids) AND NOT b.is_main
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_payload->'branches') branch WHERE branch->>'branch_key' = b.branch_key)
      AND NOT EXISTS (SELECT 1 FROM public.application_activities aa WHERE aa.branch_id = b.branch_id);

    FOR v_branch IN SELECT value FROM jsonb_array_elements(p_payload->'branches') LOOP
        v_key := v_branch->>'branch_key';
        v_is_rented := (v_branch->>'tenancy_type') = 'Rented';
        SELECT br.* INTO v_barangay FROM public.barangays br JOIN public.location_zones z ON z.id = br.zone_id
        WHERE br.name = v_branch->>'barangay' AND br.is_active AND z.is_active;
        IF NOT FOUND THEN RAISE EXCEPTION 'Select an active barangay and zone for every branch' USING ERRCODE = '22023'; END IF;

        INSERT INTO public.business_branches(
            business_id, branch_key, branch_name, address_line1, barangay, zone_id,
            latitude, longitude, tenancy_type, stall_unit_numbers,
            monthly_rental, lessor_name, lessor_address, lessor_contact, lessor_email, is_main
        )
        VALUES(
            v_business_id, v_key, v_branch->>'branch_name', v_branch->>'address_line1', v_barangay.name, v_barangay.zone_id,
            v_barangay.latitude, v_barangay.longitude, v_branch->>'tenancy_type',
            CASE WHEN jsonb_typeof(v_branch->'stall_unit_numbers') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(v_branch->'stall_unit_numbers')) ELSE '{}'::text[] END,
            CASE WHEN v_is_rented THEN nullif(btrim(coalesce(v_branch->>'monthly_rental', '')), '')::numeric ELSE NULL END,
            CASE WHEN v_is_rented THEN nullif(btrim(coalesce(v_branch->>'lessor_name', '')), '') ELSE NULL END,
            CASE WHEN v_is_rented THEN nullif(btrim(coalesce(v_branch->>'lessor_address', '')), '') ELSE NULL END,
            CASE WHEN v_is_rented THEN nullif(btrim(coalesce(v_branch->>'lessor_contact', '')), '') ELSE NULL END,
            CASE WHEN v_is_rented THEN nullif(btrim(coalesce(v_branch->>'lessor_email', '')), '') ELSE NULL END,
            v_key = 'main'
        )
        ON CONFLICT (business_id, branch_key) DO UPDATE SET
            branch_name = EXCLUDED.branch_name,
            address_line1 = EXCLUDED.address_line1,
            barangay = EXCLUDED.barangay,
            zone_id = EXCLUDED.zone_id,
            latitude = EXCLUDED.latitude,
            longitude = EXCLUDED.longitude,
            tenancy_type = EXCLUDED.tenancy_type,
            stall_unit_numbers = EXCLUDED.stall_unit_numbers,
            monthly_rental = EXCLUDED.monthly_rental,
            lessor_name = EXCLUDED.lessor_name,
            lessor_address = EXCLUDED.lessor_address,
            lessor_contact = EXCLUDED.lessor_contact,
            lessor_email = EXCLUDED.lessor_email,
            is_active = true
        RETURNING branch_id INTO v_branch_id;

        INSERT INTO public.application_activities(application_no, activity_id, branch_id, capitalization, gross_sales_prev_year, metric_count, psic_code)
        SELECT v_app_no, (a->>'activity_id')::integer, v_branch_id, (a->>'capitalization')::numeric,
            coalesce((a->>'gross_sales_prev_year')::numeric, 0), (a->>'metric_count')::integer,
            coalesce(nullif(btrim(coalesce(a->>'psic_code', '')), ''), (SELECT ba.psic_code FROM public.business_activities ba WHERE ba.id = (a->>'activity_id')::integer))
        FROM jsonb_array_elements(v_branch->'activities') a;
    END LOOP;

    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_payload->'documents') d
        WHERE d->>'branch_key' IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(p_payload->'branches') b WHERE b->>'branch_key' = d->>'branch_key')) THEN
        RAISE EXCEPTION 'A document refers to an unknown branch' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.application_document_files(application_no, requirement_id, branch_id, file_path, position)
    SELECT v_app_no, (d->>'requirement_id')::integer, b.branch_id, d->>'file_path', ord::integer
    FROM jsonb_array_elements(p_payload->'documents') WITH ORDINALITY AS documents(d, ord)
    LEFT JOIN public.business_branches b ON b.business_id = v_business_id AND b.branch_key = d->>'branch_key';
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

    INSERT INTO public.applications (application_no, business_id, type_id, status, submitted_at, return_remarks)
    VALUES (v_app_no, v_biz.business_id, 2, 'Pending', now(), NULL);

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

REVOKE ALL ON FUNCTION public.submit_single_location_application(UUID, JSONB),
    public.submit_applicant_application(UUID, JSONB),
    public.submit_renewal_application(UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_single_location_application(UUID, JSONB),
    public.submit_applicant_application(UUID, JSONB),
    public.submit_renewal_application(UUID, JSONB) TO service_role;

-- -----------------------------------------------------------------
-- 3. Treasury Penalty Support (#2)
-- -----------------------------------------------------------------
ALTER TABLE public.assessments
    ADD COLUMN IF NOT EXISTS penalty_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00 CHECK (penalty_amount >= 0),
    ADD COLUMN IF NOT EXISTS penalty_reason TEXT,
    ADD COLUMN IF NOT EXISTS penalty_updated_by UUID REFERENCES public.users(user_id),
    ADD COLUMN IF NOT EXISTS penalty_updated_at TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION public.set_assessment_penalty(
    p_application_no VARCHAR,
    p_officer_id UUID,
    p_penalty_amount NUMERIC,
    p_reason TEXT DEFAULT NULL
)
RETURNS JSONB LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
    v_app public.applications%ROWTYPE;
    v_ass public.assessments%ROWTYPE;
    v_line_sum NUMERIC(12, 2);
    v_penalty NUMERIC(12, 2);
    v_total NUMERIC(12, 2);
    v_reason TEXT := nullif(btrim(coalesce(p_reason, '')), '');
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.users u JOIN public.roles r ON r.role_id = u.role_id
        WHERE u.user_id = p_officer_id AND u.is_active AND r.role_name IN ('Admin', 'Treasury_Officer')
    ) THEN
        RAISE EXCEPTION 'Treasury authorization required' USING ERRCODE = '42501';
    END IF;

    v_penalty := round(coalesce(p_penalty_amount, 0), 2);
    IF v_penalty < 0 THEN
        RAISE EXCEPTION 'Penalty amount cannot be negative.' USING ERRCODE = '22023';
    END IF;
    IF v_penalty > 0 AND (v_reason IS NULL OR length(v_reason) < 3) THEN
        RAISE EXCEPTION 'Provide a reason for applying a penalty (at least 3 characters).' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_app FROM public.applications WHERE application_no = p_application_no FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Application not found' USING ERRCODE = 'P0002'; END IF;

    SELECT * INTO v_ass FROM public.assessments WHERE application_no = p_application_no FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Assessment not found' USING ERRCODE = 'P0002'; END IF;

    IF v_app.status::text NOT IN ('Assessed', 'For Payment')
       OR EXISTS (
           SELECT 1 FROM public.transactions
           WHERE assessment_id = v_ass.id
             AND (verification_status IS DISTINCT FROM 'Rejected')
       ) THEN
        RAISE EXCEPTION 'Penalties can only be updated on unpaid assessments before payment.' USING ERRCODE = '22023';
    END IF;

    SELECT coalesce(round(sum(amount), 2), 0) INTO v_line_sum
    FROM public.assessment_line_items WHERE assessment_id = v_ass.id;

    v_total := round(v_line_sum + v_penalty, 2);

    UPDATE public.assessments
    SET penalty_amount = v_penalty,
        penalty_reason = CASE WHEN v_penalty > 0 THEN v_reason ELSE NULL END,
        penalty_updated_by = p_officer_id,
        penalty_updated_at = now(),
        total_amount = v_total
    WHERE id = v_ass.id;

    INSERT INTO public.audit_logs(user_id, action, entity_type, entity_id, old_value, new_value)
    VALUES(
        p_officer_id,
        'PENALTY_UPDATED',
        'assessments',
        v_ass.id::text,
        jsonb_build_object('penalty_amount', v_ass.penalty_amount, 'total_amount', v_ass.total_amount),
        jsonb_build_object('penalty_amount', v_penalty, 'penalty_reason', CASE WHEN v_penalty > 0 THEN v_reason ELSE NULL END, 'total_amount', v_total)
    );

    RETURN (SELECT to_jsonb(a) FROM public.assessments a WHERE id = v_ass.id);
END $$;

CREATE OR REPLACE FUNCTION public.set_assessment_bmbe_exemption(p_application_no VARCHAR,p_officer_id UUID,
    p_enabled BOOLEAN,p_certificate_path TEXT,p_authority_reference TEXT,p_remarks TEXT)
RETURNS JSONB LANGUAGE plpgsql SET search_path = public AS $$
DECLARE v_app public.applications%ROWTYPE; v_ass public.assessments%ROWTYPE; v_total NUMERIC(12,2);
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.users u JOIN public.roles r ON r.role_id=u.role_id
        WHERE u.user_id=p_officer_id AND u.is_active AND r.role_name IN ('Admin','Treasury_Officer')) THEN
        RAISE EXCEPTION 'Treasury authorization required' USING ERRCODE='42501';
    END IF;
    SELECT * INTO v_app FROM public.applications WHERE application_no=p_application_no FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Application not found' USING ERRCODE='P0002'; END IF;
    SELECT * INTO v_ass FROM public.assessments WHERE application_no=p_application_no FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Assessment not found' USING ERRCODE='P0002'; END IF;
    IF v_app.status::text <> 'Assessed' OR v_ass.calculation_context IS NULL
       OR EXISTS (SELECT 1 FROM public.transactions WHERE assessment_id=v_ass.id) THEN
        RAISE EXCEPTION 'Exemptions may only change a new, unpaid assessment before finalization' USING ERRCODE='22023';
    END IF;
    IF length(btrim(coalesce(p_remarks,''))) < 3 THEN RAISE EXCEPTION 'Exemption remarks are required' USING ERRCODE='22023'; END IF;
    IF p_enabled AND (length(btrim(coalesce(p_certificate_path,'')))=0 OR length(btrim(coalesce(p_authority_reference,'')))<3) THEN
        RAISE EXCEPTION 'DTI certificate and approved LGU authority reference are required' USING ERRCODE='22023';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.assessment_line_items WHERE assessment_id=v_ass.id AND is_business_tax) THEN
        RAISE EXCEPTION 'No Business Tax line exists for this assessment' USING ERRCODE='22023';
    END IF;
    IF v_ass.bmbe_exempt=p_enabled THEN RETURN to_jsonb(v_ass); END IF;
    UPDATE public.assessment_line_items SET amount=CASE WHEN p_enabled THEN 0 ELSE base_amount END
    WHERE assessment_id=v_ass.id AND is_business_tax;
    SELECT round(coalesce(sum(amount), 0) + coalesce(v_ass.penalty_amount, 0), 2) INTO v_total
    FROM public.assessment_line_items WHERE assessment_id=v_ass.id;
    UPDATE public.assessments SET total_amount=v_total,bmbe_exempt=p_enabled,
        bmbe_certificate_path=CASE WHEN p_enabled THEN p_certificate_path ELSE bmbe_certificate_path END,
        bmbe_authority_reference=CASE WHEN p_enabled THEN p_authority_reference ELSE bmbe_authority_reference END,
        bmbe_remarks=p_remarks,bmbe_updated_by=p_officer_id,bmbe_updated_at=now()
    WHERE id=v_ass.id;
    INSERT INTO public.audit_logs(user_id,action,entity_type,entity_id,old_value,new_value)
    VALUES(p_officer_id,'BMBE_EXEMPTION_UPDATED','assessments',v_ass.id::text,
        jsonb_build_object('bmbe_exempt',v_ass.bmbe_exempt,'total_amount',v_ass.total_amount),
        jsonb_build_object('bmbe_exempt',p_enabled,'total_amount',v_total,'certificate_path',coalesce(p_certificate_path,v_ass.bmbe_certificate_path),
            'authority_reference',coalesce(p_authority_reference,v_ass.bmbe_authority_reference),'remarks',p_remarks));
    RETURN (SELECT to_jsonb(a) FROM public.assessments a WHERE id=v_ass.id);
END $$;

CREATE OR REPLACE FUNCTION public.finalize_automatic_assessment(p_application_no VARCHAR,p_officer_id UUID)
RETURNS JSONB LANGUAGE plpgsql SET search_path = public AS $$
DECLARE v_app public.applications%ROWTYPE; v_ass public.assessments%ROWTYPE;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.users u JOIN public.roles r ON r.role_id=u.role_id
        WHERE u.user_id=p_officer_id AND u.is_active AND r.role_name IN ('Admin','Treasury_Officer')) THEN
        RAISE EXCEPTION 'Treasury authorization required' USING ERRCODE='42501';
    END IF;
    SELECT * INTO v_app FROM public.applications WHERE application_no=p_application_no FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Application not found' USING ERRCODE='P0002'; END IF;
    SELECT * INTO v_ass FROM public.assessments WHERE application_no=p_application_no FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Assessment not found' USING ERRCODE='P0002'; END IF;
    IF v_app.status::text='For Payment' THEN RETURN jsonb_build_object('already_finalized',true); END IF;
    IF v_app.status::text <> 'Assessed' OR NOT EXISTS (SELECT 1 FROM public.assessment_line_items WHERE assessment_id=v_ass.id)
       OR (SELECT round(coalesce(sum(amount), 0) + coalesce(v_ass.penalty_amount, 0), 2) FROM public.assessment_line_items WHERE assessment_id=v_ass.id) <> v_ass.total_amount THEN
        RAISE EXCEPTION 'A complete, balanced assessment is required before billing' USING ERRCODE='22023';
    END IF;
    UPDATE public.applications SET status='For Payment',last_updated_by=p_officer_id WHERE application_no=p_application_no;
    INSERT INTO public.audit_logs(user_id,action,entity_type,entity_id,old_value,new_value)
    VALUES(p_officer_id,'APPLICATION_STATUS_UPDATED','applications',p_application_no,jsonb_build_object('status','Assessed'),jsonb_build_object('status','For Payment','total_amount',v_ass.total_amount));
    RETURN jsonb_build_object('already_finalized',false);
END $$;

REVOKE ALL ON FUNCTION public.set_assessment_penalty(VARCHAR,UUID,NUMERIC,TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_assessment_penalty(VARCHAR,UUID,NUMERIC,TEXT) TO service_role;

COMMIT;
