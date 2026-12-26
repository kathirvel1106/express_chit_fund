const { getPool, sql } = require('../db/connection');

function sanitizePayload(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const sanitized = { ...obj };
  const sensitiveKeys = ['password', 'confirmPassword', 'newPassword', 'oldPassword', 'token', 'secret', 'adminKey'];
  for (const k of Object.keys(sanitized)) {
    if (sensitiveKeys.some((sk) => k.toLowerCase().includes(sk.toLowerCase()))) {
      sanitized[k] = '********';
    }
  }
  return JSON.stringify(sanitized).substring(0, 3000);
}

function resolveModule(path = '') {
  const p = String(path || '').toLowerCase();
  if (p.includes('/auth')) return 'AUTH';
  if (p.includes('/deepavali')) return 'DEEPAVALI_CHIT';
  if (p.includes('/users') || p.includes('/roles') || p.includes('/role-settings') || p.includes('/audit-logs')) {
    return 'USER_MANAGEMENT';
  }
  return 'GENERAL';
}

function resolveFormMeta(method = '', endpoint = '') {
  const p = String(endpoint || '').toLowerCase();
  const m = String(method || '').toUpperCase();

  if (p.includes('/auth/login')) return { formCode: 'AUTH', formName: 'User Login' };
  if (p.includes('/role-settings')) return { formCode: 'ADMIN_ROLE_SETTINGS', formName: 'Role Settings' };
  if (p.includes('/roles')) return { formCode: 'ADMIN_ROLES', formName: 'Role' };
  if (p.includes('/users')) return { formCode: 'ADMIN_USERS', formName: 'User' };
  if (p.includes('/audit-logs')) return { formCode: 'ADMIN_AUDIT_LOGS', formName: 'User Entry Audit' };

  if (p.includes('/deepavali/plans')) return { formCode: 'DEEPAVALI_PLANS', formName: 'Schemes / Plans (Form 1)' };
  if (p.includes('/deepavali/members')) return { formCode: 'DEEPAVALI_MEMBERS', formName: 'Member Cards (Form 2)' };
  if (p.includes('/deepavali/collections')) return { formCode: 'DEEPAVALI_COLLECTIONS', formName: 'Weekly Collections (Form 3)' };
  if (p.includes('/deepavali/lucky-draws')) return { formCode: 'DEEPAVALI_LUCKY_DRAW', formName: 'Lucky Draw (Form 4)' };
  if (p.includes('/deepavali/settlements')) return { formCode: 'DEEPAVALI_SETTLEMENT', formName: 'Maturity & Settlement (Form 5)' };

  return { formCode: 'GENERAL', formName: m ? `${m} Entry` : 'System Action' };
}

function buildAuditSummary(row) {
  let parsed = null;
  let bodyObj = null;
  try {
    parsed = typeof row.Details === 'string' ? JSON.parse(row.Details) : row.Details;
    if (parsed && typeof parsed.requestBody === 'string') {
      bodyObj = JSON.parse(parsed.requestBody);
    } else if (parsed && typeof parsed.requestBody === 'object') {
      bodyObj = parsed.requestBody;
    }
  } catch {
    // ignore non-JSON
  }

  const formMeta =
    parsed && parsed.formCode && parsed.formName
      ? { formCode: parsed.formCode, formName: parsed.formName }
      : resolveFormMeta(row.Action, row.Endpoint);

  const parts = [];
  if (bodyObj && typeof bodyObj === 'object') {
    const name =
      bodyObj.customerName ||
      bodyObj.planName ||
      bodyObj.FullName ||
      bodyObj.fullName ||
      bodyObj.Username ||
      bodyObj.username ||
      bodyObj.RoleName ||
      bodyObj.roleName ||
      bodyObj.giftItem;
    if (name) parts.push(String(name));

    const card = bodyObj.cardNumber || bodyObj.planCode;
    if (card) parts.push(String(card));

    const amt = bodyObj.amountReceived ?? bodyObj.weeklyAmount ?? bodyObj.estimatedValue;
    if (amt !== undefined && amt !== null && amt !== '') {
      parts.push(`Rs.${Number(amt).toLocaleString('en-IN')}`);
    }
    if (bodyObj.paymentMode || bodyObj.settlementMode) {
      parts.push(String(bodyObj.paymentMode || bodyObj.settlementMode).toUpperCase());
    }
    if (bodyObj.mobileNumber || bodyObj.MobileNumber) {
      parts.push(`Mob: ${bodyObj.mobileNumber || bodyObj.MobileNumber}`);
    }
    if (bodyObj.drawRound) parts.push(String(bodyObj.drawRound));
  }
  if (parts.length === 0 && row.EntityID) {
    parts.push(`ID #${row.EntityID}`);
  }

  return {
    formCode: formMeta.formCode,
    formName: formMeta.formName,
    summary: parts.join(' • ') || String(row.Endpoint || ''),
    requestBody: bodyObj,
  };
}

function auditLogger(req, res, next) {
  const isMutation = ['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method);
  const endpoint = req.originalUrl || req.url;

  // Skip preview endpoint (read-only calculation using POST)
  if (!isMutation || endpoint.includes('/collections/preview')) {
    return next();
  }

  const startTime = Date.now();
  const ip = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || req.ip;
  const userAgent = req.headers['user-agent'] || '';
  const moduleName = resolveModule(endpoint);
  const formMeta = resolveFormMeta(req.method, endpoint);

  let action = req.method;
  if (endpoint.includes('/login')) action = 'USER_LOGIN';
  else if (endpoint.includes('/deepavali/collections') && req.method === 'POST') action = 'COLLECT_DUE';
  else if (endpoint.includes('/deepavali/settlements') && req.method === 'POST') action = 'SETTLEMENT';
  else if (endpoint.includes('/save-batch')) action = 'SAVE_PERMISSIONS';

  const payloadSummary = sanitizePayload(req.body);

  res.on('finish', () => {
    const duration = Date.now() - startTime;
    const isSuccess = res.statusCode >= 200 && res.statusCode < 400;
    const user =
      req.user && (req.user.username || req.user.userId)
        ? req.user
        : (res.locals && res.locals.auditUser) || {};

    const userId = user.userId || user.id || null;
    const username = user.username || req.body?.username || req.body?.Username || 'ANONYMOUS';
    const userRole = user.roleName || user.role || 'GUEST';

    const entityId =
      req.params?.id ||
      req.params?.roleId ||
      res.locals?.auditEntityId ||
      req.body?.cardNumber ||
      req.body?.planCode ||
      req.body?.RoleName ||
      req.body?.Username ||
      null;

    logCustomAudit({
      userId,
      username,
      userRole,
      action,
      module: moduleName,
      endpoint,
      entityId,
      ip: typeof ip === 'string' ? ip.split(',')[0].trim() : String(ip),
      userAgent: userAgent.substring(0, 250),
      details: JSON.stringify({
        durationMs: duration,
        statusCode: res.statusCode,
        formCode: formMeta.formCode,
        formName: formMeta.formName,
        fullName: user.fullName || null,
        requestBody: payloadSummary,
      }),
      status: isSuccess ? 'SUCCESS' : 'FAILED',
      errorMessage: isSuccess ? null : `HTTP ${res.statusCode}`,
    }).catch(() => {});
  });

  next();
}

async function logCustomAudit({
  userId = null,
  username = 'SYSTEM',
  userRole = 'SYSTEM',
  action = 'SYSTEM_ACTION',
  module = 'GENERAL',
  endpoint = null,
  entityId = null,
  ip = null,
  userAgent = null,
  details = null,
  status = 'SUCCESS',
  errorMessage = null,
}) {
  try {
    const pool = await getPool();
    await pool
      .request()
      .input('uId', sql.Int, userId ? parseInt(userId, 10) || null : null)
      .input('uName', sql.NVarChar(100), String(username || 'ANONYMOUS').substring(0, 100))
      .input('uRole', sql.NVarChar(50), String(userRole || 'GUEST').substring(0, 50))
      .input('act', sql.NVarChar(50), String(action).substring(0, 50))
      .input('mod', sql.NVarChar(100), String(module).substring(0, 100))
      .input('ep', sql.NVarChar(255), endpoint ? String(endpoint).substring(0, 255) : null)
      .input('entId', sql.NVarChar(100), entityId ? String(entityId).substring(0, 100) : null)
      .input('ip', sql.NVarChar(50), ip ? String(ip).substring(0, 50) : null)
      .input('ua', sql.NVarChar(255), userAgent ? String(userAgent).substring(0, 255) : null)
      .input('det', sql.NVarChar(sql.MAX), details ? (typeof details === 'object' ? JSON.stringify(details) : String(details)) : null)
      .input('st', sql.NVarChar(20), status)
      .input('err', sql.NVarChar(sql.MAX), errorMessage ? String(errorMessage) : null)
      .query(`
        INSERT INTO dbo.SYS_AuditLogs (UserID, Username, UserRole, Action, Module, Endpoint, EntityID, IPAddress, UserAgent, Details, Status, ErrorMessage)
        VALUES (@uId, @uName, @uRole, @act, @mod, @ep, @entId, @ip, @ua, @det, @st, @err)
      `);
  } catch (err) {
    console.warn('[AUDIT LOG NOTICE]', err.message);
  }
}

module.exports = {
  auditLogger,
  logCustomAudit,
  resolveModule,
  resolveFormMeta,
  buildAuditSummary,
};
