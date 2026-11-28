INSERT INTO public.roles (role_name) VALUES ('Super_Admin')
ON CONFLICT (role_name) DO NOTHING;

-- User management goes through the API so the live actor and target are
-- checked together. Keep the existing staff SELECT policy from migration 013.
DROP POLICY IF EXISTS "Admin full access to users" ON public.users;
DROP POLICY IF EXISTS "Admin can update users" ON public.users;
-- The mail payload is internal delivery data and can contain recovery links.
DROP POLICY IF EXISTS "Only Admin can read email notifications" ON public.email_notifications;

CREATE FUNCTION public.update_managed_user(
    p_actor UUID, p_target UUID, p_role_id INTEGER, p_is_active BOOLEAN
) RETURNS JSONB
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    v_actor_role TEXT;
    v_target public.users%ROWTYPE;
    v_target_role TEXT;
    v_updated public.users%ROWTYPE;
    v_updated_role TEXT;
BEGIN
    -- Serialize user management so concurrent revocations cannot both pass.
    PERFORM pg_advisory_xact_lock(hashtext('ebpls.managed_users'));

    SELECT r.role_name INTO v_actor_role
    FROM public.users u JOIN public.roles r USING (role_id)
    WHERE u.user_id = p_actor AND u.is_active;
    IF v_actor_role IS NULL OR v_actor_role NOT IN ('Admin', 'Super_Admin') THEN
        RAISE EXCEPTION 'You do not have permission to manage users.' USING ERRCODE = '42501';
    END IF;
    IF (p_role_id IS NULL) = (p_is_active IS NULL) THEN
        RAISE EXCEPTION 'Provide one account change.' USING ERRCODE = '22023';
    END IF;
    IF p_actor = p_target AND (p_role_id IS NOT NULL OR p_is_active IS FALSE) THEN
        RAISE EXCEPTION 'You cannot deactivate or change the role of your own administrator account.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_target FROM public.users WHERE user_id = p_target FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'User account not found.' USING ERRCODE = 'P0002';
    END IF;
    SELECT role_name INTO v_target_role FROM public.roles WHERE role_id = v_target.role_id;
    SELECT role_name INTO v_updated_role FROM public.roles WHERE role_id = coalesce(p_role_id, v_target.role_id);
    IF v_updated_role IS NULL THEN
        RAISE EXCEPTION 'Invalid role ID.' USING ERRCODE = '22023';
    END IF;
    IF v_actor_role <> 'Super_Admin' AND ('Super_Admin' IN (v_target_role, v_updated_role)) THEN
        RAISE EXCEPTION 'Only a Super Admin can manage Super Admin accounts.' USING ERRCODE = '42501';
    END IF;
    IF v_target_role = 'Super_Admin' AND v_target.is_active
       AND (v_updated_role <> 'Super_Admin' OR p_is_active IS FALSE)
       AND NOT EXISTS (
           SELECT 1 FROM public.users u
           WHERE u.role_id = v_target.role_id AND u.is_active AND u.user_id <> p_target
       ) THEN
        RAISE EXCEPTION 'Keep at least one active Super Admin.' USING ERRCODE = '22023';
    END IF;

    UPDATE public.users
    SET role_id = coalesce(p_role_id, role_id), is_active = coalesce(p_is_active, is_active)
    WHERE user_id = p_target RETURNING * INTO v_updated;

    INSERT INTO public.audit_logs (user_id, action, entity_type, entity_id, old_value, new_value)
    VALUES (p_actor,
        CASE WHEN p_role_id IS NOT NULL THEN 'USER_ROLE_CHANGED'
             WHEN p_is_active THEN 'USER_ACTIVATED'
             ELSE 'USER_DEACTIVATED' END,
        'users', p_target::text,
        jsonb_build_object('role_id', v_target.role_id, 'role_name', v_target_role, 'is_active', v_target.is_active),
        jsonb_build_object('role_id', v_updated.role_id, 'role_name', v_updated_role, 'is_active', v_updated.is_active));

    RETURN jsonb_build_object('user_id', v_updated.user_id, 'email', v_updated.email,
        'role_id', v_updated.role_id, 'role_name', v_updated_role, 'is_active', v_updated.is_active);
END $$;

REVOKE ALL ON FUNCTION public.update_managed_user(UUID, UUID, INTEGER, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_managed_user(UUID, UUID, INTEGER, BOOLEAN) TO service_role;

-- Keep the template version recorded with the issued permit.
ALTER TABLE public.permits ADD COLUMN layout_version SMALLINT NOT NULL DEFAULT 1
    CHECK (layout_version IN (1, 2));
ALTER TABLE public.permits ALTER COLUMN layout_version SET DEFAULT 2;
