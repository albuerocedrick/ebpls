// =================================================================
// File: src/controllers/admin.controller.js
// Purpose: Controller for Admin-specific endpoints (Email Logs, Audit Logs, etc.)
// =================================================================

const { z } = require('zod');
const { randomBytes } = require('node:crypto');
const { supabaseAdmin } = require('../config/supabase');
const env = require('../config/env');
const { createError } = require('../middlewares/error.middleware');
const { ERROR_CODES, ROLES, STATUSES } = require('../utils/constants');
const pdfService = require('../services/pdf.service');
const { logAction, AUDIT_ACTIONS } = require('../services/audit.service');
const { parseZoningMasterData } = require('../utils/zoning.schemas');
const { parseAssessmentConfig } = require('../utils/assessment-config.schemas');
const { TEMPLATE_BUCKET, TEMPLATE_FIELDS, validateDocumentTemplate } = require('../services/document-template.service');

let cachedHealthData = null;
let lastFetchTime = 0;
const CACHE_TTL = 60 * 1000; // 60 seconds

/**
 * GET /api/admin/health
 * @desc Get system health metrics with 60s cache.
 * @access Admin
 */
const getHealth = async (req, res, next) => {
  try {
    const now = Date.now();
    
    // Return cached data if within TTL
    if (cachedHealthData && (now - lastFetchTime < CACHE_TTL)) {
      return res.status(200).json({ success: true, data: cachedHealthData, cached: true });
    }

    // Fetch using RPCs
    const [connectionsRes, maxConnectionsRes, storageRes] = await Promise.all([
      supabaseAdmin.rpc('get_active_connections'),
      supabaseAdmin.rpc('get_max_connections'),
      supabaseAdmin.rpc('get_storage_size')
    ]);

    if (connectionsRes.error) {
      console.error('[getHealth] DB Connections Error:', connectionsRes.error.message);
    }
    if (maxConnectionsRes.error) {
      console.error('[getHealth] DB Max Connections Error:', maxConnectionsRes.error.message);
    }
    if (storageRes.error) {
      console.error('[getHealth] Storage Size Error:', storageRes.error.message);
    }

    cachedHealthData = {
      activeConnections: connectionsRes.data || 0,
      maxConnections: maxConnectionsRes.data || 100,
      storageSize: storageRes.data || 0,
      apiReads: global.systemStats ? global.systemStats.reads : 0,
      apiWrites: global.systemStats ? global.systemStats.writes : 0,
      errorRate: global.systemStats ? global.systemStats.errors : 0,
      timestamp: new Date().toISOString()
    };
    lastFetchTime = now;

    res.status(200).json({ success: true, data: cachedHealthData, cached: false });
  } catch (err) {
    next(err);
  }
};

const EmailLogQuerySchema = z.object({
  status: z.string().optional(),
  trigger_event: z.string().optional(),
  search: z.string().optional(),
  page: z.preprocess((val) => Number(val) || 1, z.number().int().min(1)),
  limit: z.preprocess((val) => Number(val) || 10, z.number().int().min(1).max(100))
});

/**
 * GET /api/admin/email-logs
 * @desc Fetch all email notifications for the Admin dashboard.
 * @access Admin
 */
const getEmailLogs = async (req, res, next) => {
  try {
    console.log('[getEmailLogs] Raw query:', req.query);
    const query = EmailLogQuerySchema.parse(req.query);
    console.log('[getEmailLogs] Parsed query:', query);
    const { status, trigger_event, search, page, limit } = query;
    const offset = (page - 1) * limit;

    let queryBuilder = supabaseAdmin
      .from('email_notifications')
      .select('id, application_no, trigger_event, recipient_email, recipient_name, subject, status, error_message, retry_count, sent_at, created_at', { count: 'exact' });

    if (status) {
      queryBuilder = queryBuilder.eq('status', status);
    }
    if (trigger_event) {
      queryBuilder = queryBuilder.eq('trigger_event', trigger_event);
    }
    if (search) {
      queryBuilder = queryBuilder.or(`recipient_email.ilike.%${search}%,application_no.ilike.%${search}%`);
    }

    const { data, count, error } = await queryBuilder
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) {
      console.error('[getEmailLogs] Error:', error.message);
      throw createError('Failed to fetch email logs.', 500, ERROR_CODES.INTERNAL_ERROR);
    }

    res.status(200).json({
      success: true,
      data,
      pagination: {
        total: count,
        page,
        limit,
        totalPages: Math.ceil((count || 0) / limit)
      }
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return next(createError('Invalid query parameters', 400, ERROR_CODES.VALIDATION_ERROR));
    }
    next(err);
  }
};

/**
 * GET /api/admin/applications
 * @desc Get all applications for the Master Queue, with pagination and filtering.
 * @access Admin
 */
const getAllApplications = async (req, res, next) => {
  try {
    const { page: pageNum, limit: limitNum, status, search } = z.object({
      page: z.coerce.number().int().min(1).max(2147483647).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(10),
      status: z.enum(Object.values(STATUSES)).optional(),
      search: z.string().trim().max(150).optional(),
    }).parse(req.query);

    if (search) {
      const { data, error } = await supabaseAdmin.rpc('search_admin_applications', {
        p_search: search, p_status: status || null, p_page: pageNum, p_limit: limitNum,
      });
      if (error) throw createError('Failed to search applications.', 500);
      return res.json({ success: true, data: data.data, meta: { total: data.total, page: pageNum, limit: limitNum } });
    }
    
    // We use supabaseAdmin to bypass RLS and view all applications across the system.
    let query = supabaseAdmin
      .from('applications')
      .select(`
        application_no,
        status,
        submitted_at,
        created_at,
        type_id,
        application_types ( name ),
        businesses (
          business_name,
          taxpayers (
            first_name,
            last_name,
            users ( email )
          )
        )
      `, { count: 'exact' });

    if (status) {
      query = query.eq('status', status);
    }

    // Pagination
    const from = (pageNum - 1) * limitNum;
    const to = from + limitNum - 1;
    
    query = query.range(from, to).order('created_at', { ascending: false }).order('application_no', { ascending: false });

    const { data, error, count } = await query;

    if (error) {
      console.error('[getAllApplications] Failed to fetch applications:', error.message);
      return next(createError(`Failed to fetch applications.`, 500));
    }

    // Format the response to flatten nested taxpayer info
    const formattedData = data.map(app => {
      const b = app.businesses;
      const t = b?.taxpayers;
      const u = t?.users;
      return {
        application_no: app.application_no,
        status: app.status,
        type: app.application_types?.name,
        submitted_at: app.submitted_at || app.created_at,
        business_name: b?.business_name,
        taxpayer_name: t ? `${t.first_name} ${t.last_name}` : null,
        taxpayer_email: u?.email || null,
      };
    });

    res.status(200).json({
      success: true,
      data: formattedData,
      meta: {
        total: count || 0,
        page: pageNum,
        limit: limitNum
      }
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/admin/users
 * @desc Get all registered users, their roles, and taxpayer profile info.
 * @access Admin
 */
const getAllUsers = async (req, res, next) => {
  try {
    const { page = 1, limit = 10, role, search } = req.query;

    let query = supabaseAdmin
      .from('users')
      .select(`
        user_id,
        email,
        is_active,
        created_at,
        role_id,
        roles (
          role_name
        ),
        taxpayers (
          first_name,
          last_name,
          contact_no,
          tin_no
        )
      `, { count: 'exact' });

    if (role) {
      query = query.eq('role_id', parseInt(role, 10));
    }

    if (search) {
      query = query.or(`email.ilike.%${search}%`);
    }

    // Pagination
    const pageNum = parseInt(page, 10);
    const limitNum = parseInt(limit, 10);
    const from = (pageNum - 1) * limitNum;
    const to = from + limitNum - 1;
    
    query = query.range(from, to).order('created_at', { ascending: false });

    const { data, error, count } = await query;

    if (error) {
      console.error('[getAllUsers] Failed to fetch users:', error.message);
      return next(createError(`Failed to fetch users.`, 500));
    }

    // Format data to be flat and easy to consume
    const formattedData = data.map(user => {
      const t = user.taxpayers;
      return {
        user_id: user.user_id,
        email: user.email,
        is_active: user.is_active,
        created_at: user.created_at,
        role_id: user.role_id,
        role_name: user.roles?.role_name,
        name: t ? `${t.first_name} ${t.last_name}` : 'Staff / Officer',
        contact_no: t?.contact_no || null,
        tin_no: t?.tin_no || null
      };
    });

    res.status(200).json({
      success: true,
      data: formattedData,
      meta: {
        total: count || 0,
        page: pageNum,
        limit: limitNum
      }
    });
  } catch (err) {
    next(err);
  }
};

const updateUserStatusSchema = z.object({
  isActive: z.boolean({ required_error: 'isActive flag is required.' }),
});

const userIdSchema = z.string().uuid();
const userManagementErrors = {
  '42501': [403, ERROR_CODES.FORBIDDEN],
  '22023': [400, ERROR_CODES.VALIDATION_ERROR],
  P0002: [404, ERROR_CODES.NOT_FOUND],
};

async function changeManagedUser(req, changes) {
  const { data, error } = await supabaseAdmin.rpc('update_managed_user', {
    p_actor: req.user.userId,
    p_target: userIdSchema.parse(req.params.id),
    p_role_id: null,
    p_is_active: null,
    ...changes,
  });
  if (error) {
    const response = userManagementErrors[error.code];
    if (response) throw createError(error.message, ...response);
    throw createError('Unable to update this user account.', 500);
  }
  return data;
}

/**
 * PATCH /api/admin/users/:id/status
 * @desc Deactivate/activate a user account.
 * @access Admin
 */
const updateUserStatus = async (req, res, next) => {
  try {
    const { isActive } = updateUserStatusSchema.parse(req.body);
    const data = await changeManagedUser(req, { p_is_active: isActive });

    res.status(200).json({
      success: true,
      message: `User account successfully ${isActive ? 'activated' : 'deactivated'}.`,
      data
    });
  } catch (err) {
    next(err);
  }
};

const updateUserRoleSchema = z.object({
  roleId: z.coerce.number().int().min(1),
});

const getAssignableRoles = async (_req, res, next) => {
  try {
    const { data, error } = await supabaseAdmin.from('roles').select('role_id,role_name').order('role_id');
    if (error) throw createError('Unable to load roles.', 500);
    const roles = data.filter(role => role.role_name !== ROLES.SUPER_ADMIN);
    res.json({ success: true, data: roles });
  } catch (error) { next(error); }
};

const createUserSchema = z.object({
  email: z.string().trim().email().max(255),
  firstName: z.string().trim().min(1).max(100),
  lastName: z.string().trim().min(1).max(100),
  roleId: z.coerce.number().int().positive(),
});

const createManagedUser = async (req, res, next) => {
  try {
    const input = createUserSchema.parse(req.body);
    const { data: role, error: roleError } = await supabaseAdmin.from('roles')
      .select('role_name').eq('role_id', input.roleId).maybeSingle();
    if (roleError) throw createError('Unable to verify the role.', 500);
    if (!role || role.role_name === ROLES.SUPER_ADMIN) throw createError('Select an assignable role.', 400);

    const email = input.email.toLowerCase();
    const { data, error } = await supabaseAdmin.auth.admin.createUser({
      email, password: randomBytes(32).toString('base64url'),
      email_confirm: true,
      app_metadata: { admin_provisioned: true },
    });
    if (error?.code === 'email_exists' || error?.code === 'user_already_exists') throw createError('An account already uses this email.', 409);
    if (error || !data?.user?.id) throw createError('Unable to create this account.', 500);
    const userId = data.user.id;

    try {
      const { error: profileError } = await supabaseAdmin.from('taxpayers').insert({
        user_id: userId, first_name: input.firstName, last_name: input.lastName,
      });
      if (profileError) throw profileError;
      const { error: assignError } = await supabaseAdmin.rpc('update_managed_user', {
        p_actor: req.user.userId, p_target: userId, p_role_id: input.roleId, p_is_active: null,
      });
      if (assignError) throw assignError;
    } catch (setupError) {
      const { error: cleanupError } = await supabaseAdmin.auth.admin.deleteUser(userId);
      if (cleanupError) console.error('[createManagedUser] Incomplete account requires review.', userId, cleanupError.code);
      console.error('[createManagedUser] Account setup failed.', setupError.code);
      throw createError(cleanupError ? 'Account setup is incomplete. Check User Management before retrying.' : 'Unable to set up the account.', 500);
    }

    await logAction({ userId: req.user.userId, action: AUDIT_ACTIONS.ACCOUNT_CREATED, entityType: 'users',
      entityId: userId, newValue: { role_name: role.role_name, created_by_admin: true } });

    const { sanitizeActionLink } = require('./auth.controller');
    const { dispatchEmail, EMAIL_TRIGGERS } = require('../services/email.service');
    let setupQueued = false;
    try {
      const redirectTo = new URL('/reset-password', env.FRONTEND_URL).toString();
      const { data: link } = await supabaseAdmin.auth.admin.generateLink({ type: 'recovery', email, options: { redirectTo } });
      const actionLink = sanitizeActionLink(link?.properties?.action_link, redirectTo);
      if (actionLink) {
        dispatchEmail({ triggerEvent: EMAIL_TRIGGERS.PASSWORD_RESET, recipientEmail: email, payload: { actionLink } });
        setupQueued = true;
      }
    } catch {
      console.warn('[createManagedUser] Password setup email could not be queued.');
    }
    return res.status(201).json({ success: true, data: { user_id: userId, setup_queued: setupQueued }, message: setupQueued
      ? 'Account created. The password setup email was queued.'
      : 'Account created. The user can request a setup link from Forgot password.' });
  } catch (error) { next(error); }
};

/**
 * PATCH /api/admin/users/:id/role
 * @desc Change a user's role.
 * @access Admin
 */
const updateUserRole = async (req, res, next) => {
  try {
    const { roleId } = updateUserRoleSchema.parse(req.body);
    const data = await changeManagedUser(req, { p_role_id: roleId });

    res.status(200).json({
      success: true,
      message: `User role successfully updated to ${data.role_name || roleId}.`,
      data
    });
  } catch (err) {
    next(err);
  }
};

const ALLOWED_MASTER_TABLES = ['fee_types', 'business_tax_schedules', 'barangay_door_rates', 'requirement_types', 'requirement_conditions', 'clearance_types', 'barangays', 'location_zones', 'business_activities', 'organization_types', 'system_settings'];

const masterDataError = (table, error) => {
  if (['business_tax_schedules', 'barangay_door_rates'].includes(table)) {
    if (error.code === '23505') return createError('A rate with this effective date already exists for this schedule.', 409);
    if (error.code === '23503') return createError('Select an existing barangay.', 400);
    if (['23514', '23502'].includes(error.code)) return createError('Review the rate, effective date, and applicable basis. Exempt new businesses use a rate of zero.', 400);
  }
  if (['barangays', 'location_zones'].includes(table)) {
    if (error.code === '23505') return createError('A record with that name already exists.', 409);
    if (['23503', '23001'].includes(error.code)) return createError('Select an existing zone. Referenced zones cannot be deleted.', 400);
    if (error.code === '23514' || error.code === '23502') return createError('Invalid zoning or barangay values.', 400);
  }
  return createError(`Failed to save ${table}.`, 500);
};

const validateBarangayZone = async (table, payload) => {
  if (table !== 'barangays' || payload.zone_id === undefined) return;
  const { data, error } = await supabaseAdmin.from('location_zones').select('id, is_active').eq('id', payload.zone_id).maybeSingle();
  if (error) throw createError('Failed to validate the selected zone.', 500);
  if (!data || !data.is_active) throw createError('Select an active location zone.', 400);
};
const PROTECTED_NAMES = [
  'Business Clearance',
  'DTI / SEC / CDA Registration',
  'Fire Safety Inspection Certificate',
  'Sanitary Permit',
  'Zoning Clearance',
  'Lease Contract / TCT',
  'Barangay Business Clearance',
  'Community Tax Certificate',
  "Owner's Valid ID (Front)",
  "Owner's Valid ID (Back)",
  'Sketch of Location',
  "Mayor's Permit Fee",
  'Fire Safety Inspection Fee',
  'Business Tax',
  'Barangay Clearance (Apartment Doors)',
  'MAYOR_NAME',
  'BPLO_CHIEF_NAME',
  'TREASURER_NAME',
  'MUNICIPALITY_NAME',
  'PROVINCE_NAME',
  'CONTACT_EMAIL',
  'CONTACT_PHONE'
];

/**
 * GET /api/admin/master-data/:table
 * @desc Fetch all rows from an allowed lookup table
 * @access Admin
 */
const getMasterData = async (req, res, next) => {
  try {
    const { table } = req.params;
    if (!ALLOWED_MASTER_TABLES.includes(table)) {
      return next(createError(`Invalid master data table: ${table}`, 400));
    }
    const { data, error } = await supabaseAdmin.from(table).select('*').order('id', { ascending: true });
    if (error) throw createError(`Failed to fetch ${table}: ${error.message}`, 500);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/admin/master-data/:table
 * @desc Insert a new row into an allowed lookup table
 * @access Admin
 */
const createMasterData = async (req, res, next) => {
  try {
    const { table } = req.params;
    if (!ALLOWED_MASTER_TABLES.includes(table)) {
      return next(createError(`Invalid master data table: ${table}`, 400));
    }
    const payload = parseAssessmentConfig(table, parseZoningMasterData(table, req.body));
    await validateBarangayZone(table, payload);
    const { data, error } = await supabaseAdmin.from(table).insert([payload]).select().single();
    if (error) throw masterDataError(table, error);

    // Audit Log
    await logAction({
      userId: req.user.userId,
      action: AUDIT_ACTIONS.MASTER_DATA_UPDATED,
      entityType: table,
      entityId: String(data.id || data.key || 'new_record'),
      newValue: payload
    });

    res.status(201).json({ success: true, message: 'Record created successfully.', data });
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/admin/master-data/:table/:id
 * @desc Update a row in an allowed lookup table
 * @access Admin
 */
const updateMasterData = async (req, res, next) => {
  try {
    const { table, id } = req.params;
    if (!ALLOWED_MASTER_TABLES.includes(table)) {
      return next(createError(`Invalid master data table: ${table}`, 400));
    }

    const payload = parseAssessmentConfig(table, parseZoningMasterData(table, req.body, true), true);

    // Protection check for core lookup values
    const idColumn = table === 'system_settings' ? 'key' : 'name';
    const { data: existing, error: existingError } = await supabaseAdmin.from(table).select('*').eq('id', id).maybeSingle();
    if (existingError) throw createError('Failed to fetch the existing record.', 500);
    if (!existing) throw createError('Record not found.', 404);
    // Businesses and assessment inputs use the barangay name as their key.
    if (table === 'barangays' && payload.name !== undefined && payload.name !== existing.name) {
      throw createError('Barangay names cannot be changed because existing applications use them. You can edit the zone, coordinates, or active status.', 400);
    }
    // Existing assignments may be retained when a zone has been deactivated.
    if (payload.zone_id !== existing.zone_id) await validateBarangayZone(table, payload);
    
    if (existing && existing[idColumn] && PROTECTED_NAMES.includes(existing[idColumn])) {
      const incomingIdentifier = payload[idColumn];
      // Only prevent modification if they are trying to change the identifier name/key
      if (incomingIdentifier !== undefined && incomingIdentifier !== existing[idColumn]) {
        return next(createError('This lookup record is a core system dependency and its identifier cannot be modified.', 400));
      }
      if (table === 'fee_types' && existing.name === 'Barangay Clearance (Apartment Doors)') {
        const lockedFields = Object.keys(payload).filter(key => key !== 'description' && payload[key] !== existing[key]);
        if (lockedFields.length) {
          return next(createError('Configure apartment door rates and activation under Barangay Door Rates.', 400));
        }
      }
    }
    
    const incomingName = payload.name || payload.key;
    if (incomingName && incomingName !== existing?.[idColumn] && PROTECTED_NAMES.includes(incomingName)) {
      return next(createError('You cannot rename a lookup record to a protected system name.', 400));
    }

    const { data, error } = await supabaseAdmin.from(table).update(payload).eq('id', id).select().single();
    if (error) throw masterDataError(table, error);

    // Audit Log
    await logAction({
      userId: req.user.userId,
      action: AUDIT_ACTIONS.MASTER_DATA_UPDATED,
      entityType: table,
      entityId: String(id),
      oldValue: existing,
      newValue: payload
    });

    res.status(200).json({ success: true, message: 'Record updated successfully.', data });
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/admin/master-data/:table/:id
 * @desc Delete a row in an allowed lookup table with foreign key protection
 * @access Admin
 */
const deleteMasterData = async (req, res, next) => {
  try {
    const { table, id } = req.params;
    if (!ALLOWED_MASTER_TABLES.includes(table)) {
      return next(createError(`Invalid master data table: ${table}`, 400));
    }

    // Protection check for core lookup values and audit snapshot
    const idColumn = table === 'system_settings' ? 'key' : 'name';
    const { data: existing } = await supabaseAdmin.from(table).select('*').eq('id', id).single();
    
    if (existing && existing[idColumn] && PROTECTED_NAMES.includes(existing[idColumn])) {
      return next(createError('This lookup record is a core system dependency and cannot be deleted.', 400));
    }

    const { error } = await supabaseAdmin.from(table).delete().eq('id', id);
    if (error) {
      if (['23503', '23001'].includes(error.code)) {
        return next(createError('This record cannot be deleted because it is already linked to active business permit profiles or logs. Please deactivate it instead.', 400));
      }
      throw createError(`Failed to delete record: ${error.message}`, 500);
    }

    // Audit Log
    await logAction({
      userId: req.user.userId,
      action: AUDIT_ACTIONS.MASTER_DATA_UPDATED,
      entityType: table,
      entityId: String(id),
      oldValue: existing,
      newValue: { deleted: true }
    });

    res.status(200).json({ success: true, message: 'Record deleted successfully.' });
  } catch (err) {
    next(err);
  }
};

const AuditLogQuerySchema = z.object({
  role: z.string().optional(),
  action: z.string().optional(),
  from_date: z.iso.date().optional(),
  to_date: z.iso.date().optional(),
  entity_type: z.string().trim().min(1).max(50).optional(),
  entity_id: z.string().trim().min(1).max(50).optional(),
  page: z.preprocess((val) => Number(val) || 1, z.number().int().min(1)),
  limit: z.preprocess((val) => Number(val) || 10, z.number().int().min(1).max(100))
});

/**
 * GET /api/admin/audit-logs
 * @desc Fetch paginated audit logs with optional filters
 * @access Admin
 */
const getAuditLogs = async (req, res, next) => {
  try {
    const query = AuditLogQuerySchema.parse(req.query);
    const { role, action, from_date, to_date, entity_type, entity_id, page, limit } = query;
    if (from_date && to_date && from_date > to_date) {
      throw createError('Start date must be on or before the end date.', 400, ERROR_CODES.VALIDATION_ERROR);
    }
    const offset = (page - 1) * limit;

    let selectString = '*, users(email, roles(role_name))';
    if (role) {
      selectString = '*, users!inner(email, roles!inner(role_name))';
    }

    let queryBuilder = supabaseAdmin
      .from('audit_logs')
      .select(selectString, { count: 'exact' });

    if (action) queryBuilder = queryBuilder.eq('action', action);
    if (role) queryBuilder = queryBuilder.eq('users.roles.role_name', role);
    if (entity_type) queryBuilder = queryBuilder.eq('entity_type', entity_type);
    if (entity_id) queryBuilder = queryBuilder.eq('entity_id', entity_id);
    if (from_date) queryBuilder = queryBuilder.gte('created_at', new Date(`${from_date}T00:00:00+08:00`).toISOString());
    if (to_date) {
      const nextManilaMidnight = new Date(`${to_date}T00:00:00+08:00`);
      nextManilaMidnight.setUTCDate(nextManilaMidnight.getUTCDate() + 1);
      queryBuilder = queryBuilder.lt('created_at', nextManilaMidnight.toISOString());
    }

    const { data, count, error } = await queryBuilder
      .order('created_at', { ascending: false })
      .order('log_id', { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) throw createError(`Failed to fetch audit logs: ${error.message}`, 500);

    res.status(200).json({
      success: true,
      data,
      pagination: {
        total: count,
        page,
        limit,
        totalPages: Math.ceil((count || 0) / limit)
      }
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return next(createError('Invalid query parameters', 400, ERROR_CODES.VALIDATION_ERROR));
    }
    next(err);
  }
};

const getDocumentTemplateFields = (_req, res) => res.json({ success: true, data: TEMPLATE_FIELDS });

/** Upload a fillable PDF for the selected document type. */
const uploadDocumentTemplate = async (req, res, next) => {
  try {
    const { type } = req.params;
    if (!req.file) {
      return next(createError('No PDF file provided.', 400));
    }
    if (req.file.mimetype !== 'application/pdf') {
      return next(createError('Only PDF files are allowed.', 400));
    }
    try {
      await validateDocumentTemplate(type, req.file.buffer);
    } catch (error) {
      return next(createError(error.message, 400, ERROR_CODES.VALIDATION_ERROR));
    }

    const fileName = `${type}.pdf`;

    const { data, error } = await supabaseAdmin.storage
      .from(TEMPLATE_BUCKET)
      .upload(fileName, req.file.buffer, {
        contentType: 'application/pdf',
        upsert: true
      });

    if (error) {
      console.error('[uploadDocumentTemplate] Supabase upload error:', error);
      throw createError(`Failed to upload template: ${error.message}`, 500);
    }

    // Audit Log
    await logAction({
      userId: req.user.userId,
      action: AUDIT_ACTIONS.DOCUMENT_TEMPLATE_UPLOADED,
      entityType: 'document_templates',
      entityId: type,
      newValue: { fileName, size: req.file.size }
    });

    res.status(200).json({ success: true, message: 'Template uploaded successfully.', data });
  } catch (err) {
    next(err);
  }
};


/**
 * GET /api/admin/reports/joint-inspection-list
 * @desc Generate weekly Joint Inspection List (JIL) PDF for MHO & BFP
 * @access Admin, BPLO_Officer, Applicant (own applications)
 */
const getJointInspectionListReport = async (req, res, next) => {
  try {
    const { status, limit } = z.object({
      status: z.enum(Object.values(STATUSES)).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(100),
    }).parse(req.query);
    const applicant = req.user.roleName === ROLES.APPLICANT;
    if (applicant && !req.user.taxpayerId) throw createError('Taxpayer profile not found.', 403);

    let query = supabaseAdmin
      .from('applications')
      .select(`
        application_no,
        status,
        submitted_at,
        created_at,
        businesses!inner (
          taxpayer_id,
          business_name,
          trade_name,
          address_line1,
          barangay,
          taxpayers (
            first_name,
            middle_name,
            last_name,
            contact_no
          )
        ),
        regulatory_clearances (agency_code, status)
      `)
      .order('submitted_at', { ascending: false })
      .limit(limit);

    if (applicant) query = query.eq('businesses.taxpayer_id', req.user.taxpayerId);

    if (status) {
      query = query.eq('status', status);
    } else {
      query = query.in('status', [
        ...(applicant ? [STATUSES.PENDING, STATUSES.UNDER_REVIEW] : []),
        STATUSES.VERIFIED,
        STATUSES.ASSESSED,
        STATUSES.FOR_PAYMENT,
        STATUSES.PAYMENT_VERIFICATION_PENDING,
        STATUSES.PAID,
        STATUSES.COMPLETED
      ]);
    }

    const { data: apps, error } = await query;
    if (error) {
      console.error('[admin.controller] Failed to fetch JIL apps:', error.message);
      throw createError('Failed to fetch inspection records.', 500, ERROR_CODES.INTERNAL_ERROR);
    }

    const establishments = (apps || []).map((app) => {
      const biz = app.businesses || {};
      const tp = biz.taxpayers || {};
      const ownerName = `${tp.first_name || ''} ${tp.last_name || ''}`.trim() || 'Owner';

      const verifs = app.regulatory_clearances || [];
      const sanitaryVerif = verifs.some(v => v.agency_code === 'MHO' && v.status === 'Verified');
      const fireVerif = verifs.some(v => v.agency_code === 'BFB' && v.status === 'Verified');

      return {
        application_no: app.application_no,
        business_name: biz.business_name || 'Business',
        address: `${biz.address_line1 ? biz.address_line1 + ', ' : ''}${biz.barangay || ''}`,
        barangay: biz.barangay,
        owner_name: ownerName,
        contact_no: tp.contact_no || '',
        sanitary_verified: sanitaryVerif,
        fire_verified: fireVerif,
        status: app.status
      };
    });

    const pdfBuffer = await pdfService.generateJointInspectionListPDF({
      dateGenerated: new Date(),
      establishments,
      generatedBy: req.user?.userId || 'Admin'
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="Joint_Inspection_List_Liliw.pdf"');
    return res.status(200).send(pdfBuffer);
  } catch (err) {
    next(err);
  }
};


/**
 * POST /api/admin/expiry-monitor/run
 * Manually executes or tests the permit expiry monitoring scan.
 */
const runExpiryMonitor = async (req, res, next) => {
  try {
    const { simulated_date } = req.body || {};
    const { scanAndDispatchExpiryAlerts } = require('../services/expiry-monitor.service');
    if (simulated_date != null && (typeof simulated_date !== 'string' || !Number.isFinite(Date.parse(simulated_date)))) {
      throw createError('Enter a valid simulated date.', 400);
    }
    const result = await scanAndDispatchExpiryAlerts(simulated_date || null);

    return res.status(200).json({
      success: true,
      message: result.dry_run ? 'Expiry preview completed. No alerts queued.' : 'Permit expiry scan completed.',
      data: result,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/admin/expiry-monitor/logs
 * Retrieves sent expiry warnings log.
 */
const getExpiryLogs = async (req, res, next) => {
  try {
    const { data: logs, error } = await supabaseAdmin
      .from('permit_expiry_logs')
      .select(`
        id,
        permit_no,
        warning_tier,
        notification_channel,
        notified_at,
        businesses ( business_id, bin, business_name )
      `)
      .order('notified_at', { ascending: false })
      .limit(100);

    if (error) {
      console.error('[getExpiryLogs] error:', error.message);
      return next(createError('Failed to fetch expiry notification logs.', 500));
    }

    return res.status(200).json({
      success: true,
      data: logs || [],
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getEmailLogs,
  getHealth,
  getAllApplications,
  getAllUsers,
  createManagedUser,
  updateUserStatus,
  updateUserRole,
  getAssignableRoles,
  getMasterData,
  createMasterData,
  updateMasterData,
  deleteMasterData,
  getAuditLogs,
  getDocumentTemplateFields,
  uploadDocumentTemplate,
  getJointInspectionListReport,
  runExpiryMonitor,
  getExpiryLogs,
};

