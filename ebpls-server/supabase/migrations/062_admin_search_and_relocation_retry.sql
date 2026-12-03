BEGIN;

CREATE FUNCTION public.search_admin_applications(p_search text, p_status text, p_page integer, p_limit integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH matching AS (
        SELECT a.application_no, a.status, ty.name AS type, coalesce(a.submitted_at, a.created_at) AS submitted_at,
               a.created_at, b.business_name, concat_ws(' ', t.first_name, t.last_name) AS taxpayer_name,
               u.email AS taxpayer_email
        FROM public.applications a
        JOIN public.businesses b USING (business_id)
        JOIN public.taxpayers t USING (taxpayer_id)
        LEFT JOIN public.users u ON u.user_id = t.user_id
        LEFT JOIN public.application_types ty ON ty.id = a.type_id
        WHERE (p_status IS NULL OR a.status::text = p_status)
          AND (strpos(lower(a.application_no), lower(p_search)) > 0
            OR strpos(lower(b.business_name), lower(p_search)) > 0
            OR strpos(lower(b.trade_name), lower(p_search)) > 0
            OR strpos(lower(concat_ws(' ', t.first_name, t.last_name)), lower(p_search)) > 0
            OR strpos(lower(concat_ws(' ', t.first_name, t.middle_name, t.last_name)), lower(p_search)) > 0)
    ), page AS (
        SELECT * FROM matching ORDER BY created_at DESC, application_no DESC
        LIMIT p_limit OFFSET (p_page::bigint - 1) * p_limit
    )
    SELECT jsonb_build_object('total', (SELECT count(*) FROM matching),
        'data', coalesce((SELECT jsonb_agg(to_jsonb(page) - 'created_at' ORDER BY created_at DESC, application_no DESC) FROM page), '[]'::jsonb));
$$;

REVOKE ALL ON FUNCTION public.search_admin_applications(text,text,integer,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.search_admin_applications(text,text,integer,integer) TO service_role;

-- Cancelled and returned relocations remain in the history and allow a new filing.
DO $$
DECLARE
    definition text := replace(pg_get_functiondef('public.submit_address_amendment(uuid,jsonb)'::regprocedure), chr(13), '');
    original constant text := $old$FROM public.business_amendments
        WHERE branch_id = v_branch.branch_id
          AND status = 'Pending'$old$;
    replacement constant text := $new$FROM public.business_amendments m
        LEFT JOIN public.applications a ON a.application_no = m.application_no
        WHERE m.branch_id = v_branch.branch_id
          AND m.status = 'Pending'
          AND a.status::text NOT IN ('Cancelled', 'Returned')$new$;
BEGIN
    IF strpos(definition, original) = 0 THEN
        RAISE EXCEPTION 'Address amendment pending predicate has changed';
    END IF;
    EXECUTE replace(definition, original, replacement);
END $$;

REVOKE ALL ON FUNCTION public.submit_address_amendment(uuid,jsonb),
    public.approve_address_amendment(character varying,uuid,text),
    public.reject_address_amendment(character varying,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_address_amendment(uuid,jsonb),
    public.approve_address_amendment(character varying,uuid,text),
    public.reject_address_amendment(character varying,uuid,text) TO service_role;

DO $$
DECLARE
    operation text;
    definition text;
    original constant text := '    SELECT * INTO v_amend FROM public.business_amendments';
    status_guard constant text := $guard$    PERFORM 1 FROM public.applications
    WHERE application_no = p_application_no AND status::text IN ('Pending', 'Under Review')
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'The application is no longer awaiting review.' USING ERRCODE = '22023';
    END IF;

$guard$;
    checklist_guard constant text := $guard$    IF NOT EXISTS (SELECT 1 FROM public.doc_verifications WHERE application_no = p_application_no)
        OR EXISTS (SELECT 1 FROM public.doc_verifications WHERE application_no = p_application_no
            AND status::text NOT IN ('Verified', 'Yes', 'Not Needed')) THEN
        RAISE EXCEPTION 'All relocation documents must be verified before approval.' USING ERRCODE = '22023';
    END IF;

$guard$;
BEGIN
    FOREACH operation IN ARRAY ARRAY['approve', 'reject'] LOOP
        definition := pg_get_functiondef(format('public.%s_address_amendment(character varying,uuid,text)', operation)::regprocedure);
        IF strpos(definition, original) = 0 THEN
            RAISE EXCEPTION 'Address amendment review statements have changed';
        END IF;
        EXECUTE replace(definition, original, status_guard
            || CASE WHEN operation = 'approve' THEN checklist_guard ELSE '' END
            || original);
    END LOOP;
END $$;

COMMIT;
