-- Teach both renewal entry points about the terminal status without replacing their
-- branch, privacy, and permit logic. Match the exact predicates from migration 056.
DO $$
DECLARE
    v_function regprocedure;
    v_definition TEXT;
    v_pending_predicate CONSTANT TEXT := $predicate$NOT IN ('Completed', 'Returned')$predicate$;
    v_replacement CONSTANT TEXT := $predicate$NOT IN ('Completed', 'Returned', 'Cancelled')$predicate$;
BEGIN
    FOREACH v_function IN ARRAY ARRAY[
        'public.submit_renewal_application_before_door_clearances(uuid,jsonb)'::regprocedure,
        'public.get_taxpayer_approved_businesses(uuid)'::regprocedure
    ] LOOP
        v_definition := pg_get_functiondef(v_function);
        IF strpos(v_definition, v_pending_predicate) = 0 THEN
            RAISE EXCEPTION 'Could not find the pending renewal predicate in %', v_function;
        END IF;
        EXECUTE replace(v_definition, v_pending_predicate, v_replacement);
    END LOOP;
END $$;
