BEGIN;

ALTER TABLE public.application_document_files ADD COLUMN unit_identifier VARCHAR(64),
    ADD CONSTRAINT application_document_file_unit_check CHECK (
        unit_identifier IS NULL OR (branch_id IS NOT NULL AND btrim(unit_identifier) <> '')
    );
CREATE UNIQUE INDEX application_document_files_apartment_unit_idx
    ON public.application_document_files(application_no, requirement_id, branch_id, lower(unit_identifier))
    WHERE unit_identifier IS NOT NULL;

ALTER TABLE public.application_activities ADD COLUMN gross_sales_declared BOOLEAN;

CREATE TABLE public.business_tax_schedules (
    id SERIAL PRIMARY KEY,
    effective_from DATE NOT NULL UNIQUE,
    renewal_rate NUMERIC(7,6) NOT NULL CHECK (renewal_rate BETWEEN 0 AND 1),
    new_business_basis TEXT NOT NULL CHECK (new_business_basis IN ('Capital', 'Gross_Sales', 'Exempt')),
    new_business_rate NUMERIC(7,6) NOT NULL CHECK (new_business_rate BETWEEN 0 AND 1),
    is_active BOOLEAN NOT NULL DEFAULT FALSE,
    CHECK (new_business_basis <> 'Exempt' OR new_business_rate = 0)
);

CREATE TABLE public.barangay_door_rates (
    id SERIAL PRIMARY KEY,
    barangay_id INTEGER NOT NULL REFERENCES public.barangays(id) ON DELETE RESTRICT,
    effective_from DATE NOT NULL,
    rate_per_door NUMERIC(12,2) NOT NULL CHECK (rate_per_door >= 0),
    collect_with_permit BOOLEAN NOT NULL DEFAULT FALSE,
    is_active BOOLEAN NOT NULL DEFAULT FALSE,
    UNIQUE (barangay_id, effective_from)
);

ALTER TABLE public.business_tax_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.barangay_door_rates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.business_tax_schedules, public.barangay_door_rates FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.business_tax_schedules, public.barangay_door_rates TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.business_tax_schedules_id_seq, public.barangay_door_rates_id_seq TO service_role;

-- This category supplies the line-item foreign key. Its rate and activation come
-- exclusively from the per-barangay schedule, so it stays inactive in general fees.
INSERT INTO public.fee_types(name, description, computation_basis, fixed_amount, is_active)
VALUES ('Barangay Clearance (Apartment Doors)', 'Configured in Barangay Door Rates by barangay and effective date.', 'Fixed', NULL, FALSE)
ON CONFLICT (name) DO NOTHING;

-- Preserve the existing submission transactions. Attach the declaration metadata
-- in the same transaction, so returning an application retains its door-file mapping.
ALTER FUNCTION public.submit_applicant_application(UUID, JSONB) RENAME TO submit_applicant_application_before_door_clearances;
ALTER FUNCTION public.submit_renewal_application(UUID, JSONB) RENAME TO submit_renewal_application_before_door_clearances;
REVOKE ALL ON FUNCTION public.submit_applicant_application_before_door_clearances(UUID, JSONB),
    public.submit_renewal_application_before_door_clearances(UUID, JSONB) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.record_apartment_clearance_metadata(p_app_no VARCHAR, p_payload JSONB)
RETURNS VOID LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
    v_application_branches JSONB := coalesce(p_payload->'branches', jsonb_build_array(p_payload || '{"branch_key":"main"}'::jsonb));
BEGIN
    UPDATE public.application_activities aa
    SET gross_sales_declared = declared.activity->>'gross_sales_prev_year' IS NOT NULL
    FROM jsonb_array_elements(v_application_branches) AS submitted(branch)
    CROSS JOIN LATERAL jsonb_array_elements(submitted.branch->'activities') AS declared(activity)
    JOIN public.applications a ON a.application_no = p_app_no
    JOIN public.business_branches bb ON bb.business_id = a.business_id
    WHERE aa.application_no = p_app_no AND aa.activity_id = (declared.activity->>'activity_id')::integer
        AND (bb.branch_key = submitted.branch->>'branch_key' OR bb.branch_id::text = submitted.branch->>'branch_id')
        AND (aa.branch_id = bb.branch_id OR (aa.branch_id IS NULL AND bb.is_main));

    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_payload->'documents') d WHERE d->>'unit_identifier' IS NOT NULL) THEN
        RETURN;
    END IF;

    INSERT INTO public.application_document_files(application_no, requirement_id, branch_id, file_path, position, unit_identifier)
    SELECT p_app_no, (d->>'requirement_id')::integer, bb.branch_id, d->>'file_path', ord::integer, d->>'unit_identifier'
    FROM jsonb_array_elements(p_payload->'documents') WITH ORDINALITY AS submitted(d, ord)
    JOIN public.applications a ON a.application_no = p_app_no
    LEFT JOIN public.business_branches bb ON bb.business_id = a.business_id AND (
        bb.branch_key = d->>'branch_key' OR bb.branch_id::text = d->>'branch_key'
        OR (d->>'branch_key' IS NULL AND d->>'unit_identifier' IS NOT NULL AND bb.is_main)
    )
    ON CONFLICT (application_no, file_path) DO UPDATE
        SET unit_identifier = EXCLUDED.unit_identifier,
            branch_id = coalesce(EXCLUDED.branch_id, application_document_files.branch_id);
END;
$$;

CREATE FUNCTION public.submit_applicant_application(p_taxpayer_id UUID, p_payload JSONB)
RETURNS VARCHAR(20) LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_app_no VARCHAR(20);
BEGIN
    v_app_no := public.submit_applicant_application_before_door_clearances(p_taxpayer_id, p_payload);
    PERFORM public.record_apartment_clearance_metadata(v_app_no, p_payload);
    RETURN v_app_no;
END;
$$;

CREATE FUNCTION public.submit_renewal_application(p_taxpayer_id UUID, p_payload JSONB)
RETURNS VARCHAR(20) LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_app_no VARCHAR(20);
BEGIN
    v_app_no := public.submit_renewal_application_before_door_clearances(p_taxpayer_id, p_payload);
    PERFORM public.record_apartment_clearance_metadata(v_app_no, p_payload);
    RETURN v_app_no;
END;
$$;

REVOKE ALL ON FUNCTION public.record_apartment_clearance_metadata(VARCHAR, JSONB),
    public.submit_applicant_application(UUID, JSONB), public.submit_renewal_application(UUID, JSONB)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_applicant_application(UUID, JSONB),
    public.submit_renewal_application(UUID, JSONB) TO service_role;

-- Rate versions follow the submission date in Liliw. The approval RPC compares
-- this same full input snapshot before creating the assessment and its line items.
CREATE OR REPLACE FUNCTION public.get_assessment_inputs(p_application_no VARCHAR)
RETURNS JSONB LANGUAGE sql STABLE SET search_path = public AS $$
SELECT jsonb_build_object(
    'application', jsonb_build_object('application_no',a.application_no,'status',a.status,'type_id',a.type_id,'updated_at',a.updated_at,'business_id',a.business_id),
    'barangay_active',br.is_active,
    'zone', CASE WHEN z.id IS NULL THEN NULL ELSE to_jsonb(z) END,
    'activities',coalesce((SELECT jsonb_agg(jsonb_build_object('id',aa.id,'name',ba.name,
        'branch_id',aa.branch_id,'capitalization',aa.capitalization,'gross_sales_prev_year',aa.gross_sales_prev_year,
        'gross_sales_declared',aa.gross_sales_declared,'metric_count',aa.metric_count) ORDER BY aa.id)
        FROM public.application_activities aa JOIN public.business_activities ba ON ba.id=aa.activity_id WHERE aa.application_no=a.application_no),'[]'),
    'branches', coalesce((SELECT jsonb_agg(jsonb_build_object('branch_id',bb.branch_id,'name',bb.branch_name,
        'is_active',bb.is_active,'barangay_active',abr.is_active,'zone',CASE WHEN az.id IS NULL THEN NULL ELSE to_jsonb(az) END)
        ORDER BY bb.is_main DESC, bb.branch_key)
        FROM public.business_branches bb LEFT JOIN public.barangays abr ON abr.name=bb.barangay
        LEFT JOIN public.location_zones az ON az.id=abr.zone_id
        WHERE bb.business_id=b.business_id AND EXISTS (SELECT 1 FROM public.application_activities scoped
            WHERE scoped.application_no=a.application_no AND scoped.branch_id=bb.branch_id)), '[]'),
    'fee_types',coalesce((SELECT jsonb_agg(to_jsonb(f) ORDER BY f.id) FROM public.fee_types f WHERE f.is_active
        AND f.name <> 'Barangay Clearance (Apartment Doors)'),'[]'),
    'fee_schedule',coalesce((SELECT jsonb_agg(to_jsonb(s) ORDER BY s.sort_order,s.id) FROM public.fee_schedule_items s WHERE s.is_active),'[]'),
    'rules',coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM public.fee_schedule_rules r WHERE r.is_active),'[]'),
    'business_tax_schedule',(SELECT to_jsonb(tax) FROM public.business_tax_schedules tax
        WHERE tax.is_active AND tax.effective_from <= filing.date ORDER BY tax.effective_from DESC LIMIT 1),
    'apartment_clearance_fee_type_id',(SELECT id FROM public.fee_types WHERE name='Barangay Clearance (Apartment Doors)'),
    'apartment_clearances',coalesce((SELECT jsonb_agg(jsonb_build_object('branch_id',bb.branch_id,'branch_name',bb.branch_name,
        'barangay',bb.barangay,'door_count',doors.quantity,'rate',to_jsonb(rate)) ORDER BY bb.is_main DESC, bb.branch_key)
        FROM public.business_branches bb JOIN public.barangays abr ON abr.name=bb.barangay
        JOIN LATERAL (SELECT count(*) AS quantity FROM public.application_document_files doc
            JOIN public.requirement_types req ON req.id=doc.requirement_id
            WHERE doc.application_no=a.application_no AND doc.branch_id=bb.branch_id
                AND doc.unit_identifier IS NOT NULL AND req.name='Barangay Business Clearance') doors ON doors.quantity>0
        LEFT JOIN LATERAL (SELECT * FROM public.barangay_door_rates r WHERE r.barangay_id=abr.id AND r.is_active
            AND r.effective_from<=filing.date ORDER BY r.effective_from DESC LIMIT 1) rate ON TRUE
        WHERE bb.business_id=b.business_id),'[]')
)
FROM public.applications a JOIN public.businesses b ON b.business_id=a.business_id
LEFT JOIN public.barangays br ON br.name=b.barangay
LEFT JOIN public.location_zones z ON z.id=br.zone_id
CROSS JOIN LATERAL (SELECT (coalesce(a.submitted_at,a.created_at) AT TIME ZONE 'Asia/Manila')::date AS date) filing
WHERE a.application_no=p_application_no;
$$;

COMMIT;
