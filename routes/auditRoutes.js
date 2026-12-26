const express = require('express');
const { getPool, sql } = require('../db/connection');
const { authenticate } = require('../middleware/auth');
const { checkPermission } = require('../middleware/rbac');
const { buildAuditSummary } = require('../middleware/auditLogger');

const router = express.Router();
router.use(authenticate);

// GET /api/audit-logs/meta
router.get('/meta', checkPermission('ADMIN_AUDIT_LOGS', 'CanView'), async (req, res) => {
  const pool = await getPool();
  const [usersRes, formsRes] = await Promise.all([
    pool.request().query(`
      SELECT DISTINCT Username
      FROM dbo.SYS_AuditLogs
      WHERE Username IS NOT NULL AND LTRIM(RTRIM(Username)) != ''
      UNION
      SELECT Username FROM dbo.SYS_Users WHERE Username IS NOT NULL
      ORDER BY Username ASC
    `),
    pool.request().query(`
      SELECT FormCode, FormName, ModuleGroup
      FROM dbo.SYS_Forms
      WHERE IsActive = 1
      ORDER BY SortOrder ASC
    `),
  ]);

  res.json({
    success: true,
    users: (usersRes.recordset || []).map((r) => r.Username),
    forms: formsRes.recordset || [],
  });
});

// GET /api/audit-logs
router.get('/', checkPermission('ADMIN_AUDIT_LOGS', 'CanView'), async (req, res) => {
  const pool = await getPool();
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 30));
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
  const mod = req.query.module && req.query.module !== 'ALL' ? req.query.module.trim() : null;
  const username = req.query.username && req.query.username !== 'ALL' ? req.query.username.trim() : null;
  const action = req.query.action && req.query.action !== 'ALL' ? req.query.action.trim() : null;
  const formCode = req.query.formCode && req.query.formCode !== 'ALL' ? req.query.formCode.trim() : null;
  const status = req.query.status && req.query.status !== 'ALL' ? req.query.status.trim() : null;
  const fromDate = req.query.fromDate ? req.query.fromDate.trim() : null;
  const toDate = req.query.toDate ? req.query.toDate.trim() : null;
  const search = req.query.search ? req.query.search.trim() : null;

  let whereSql = 'WHERE 1=1';
  const bindParams = (request) => {
    if (mod) request.input('mod', sql.NVarChar(100), mod);
    if (username) request.input('uName', sql.NVarChar(100), username);
    if (action) request.input('act', sql.NVarChar(50), action);
    if (formCode) request.input('fCode', sql.NVarChar(100), `%"formCode":"${formCode}"%`);
    if (status) request.input('st', sql.NVarChar(20), status);
    if (fromDate) request.input('fromDt', sql.Date, fromDate);
    if (toDate) request.input('toDt', sql.Date, toDate);
    if (search) request.input('q', sql.NVarChar(200), `%${search}%`);
    return request;
  };

  if (mod) whereSql += ' AND Module = @mod';
  if (username) whereSql += ' AND Username = @uName';
  if (action) whereSql += ' AND Action = @act';
  if (formCode) whereSql += ' AND Details LIKE @fCode';
  if (status) whereSql += ' AND Status = @st';
  if (fromDate) whereSql += ' AND CAST(CreatedAt AS DATE) >= @fromDt';
  if (toDate) whereSql += ' AND CAST(CreatedAt AS DATE) <= @toDt';
  if (search) {
    whereSql += ' AND (Username LIKE @q OR Endpoint LIKE @q OR EntityID LIKE @q OR Details LIKE @q OR Module LIKE @q)';
  }

  const countRes = await bindParams(pool.request()).query(`SELECT COUNT(*) AS Total FROM dbo.SYS_AuditLogs ${whereSql}`);
  const total = Number(countRes.recordset?.[0]?.Total || 0);

  const dataReq = bindParams(pool.request());
  dataReq.input('offset', sql.Int, offset);
  dataReq.input('limit', sql.Int, limit);

  const result = await dataReq.query(`
    SELECT LogID, UserID, Username, UserRole, Action, Module, Endpoint, EntityID, IPAddress, UserAgent, Details, Status, ErrorMessage, CreatedAt
    FROM dbo.SYS_AuditLogs
    ${whereSql}
    ORDER BY LogID DESC OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY
  `);

  const rows = (result.recordset || []).map((row) => {
    const meta = buildAuditSummary(row);
    return {
      ...row,
      FormCode: meta.formCode,
      FormName: meta.formName,
      Summary: meta.summary,
      ParsedBody: meta.requestBody,
    };
  });

  res.json({ success: true, data: rows, count: rows.length, total });
});

module.exports = router;
