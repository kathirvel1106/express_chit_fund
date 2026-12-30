const express = require('express');
const { getPool, sql } = require('../db/connection');
const { authenticate } = require('../middleware/auth');
const { checkPermission } = require('../middleware/rbac');

const router = express.Router();
router.use(authenticate);

// GET /api/role-settings/forms
router.get('/forms', async (req, res) => {
  const pool = await getPool();
  const result = await pool.request().query(`
    SELECT FormID, FormCode, FormName, ModuleGroup, RoutePath, SortOrder, IsActive
    FROM dbo.SYS_Forms
    WHERE IsActive = 1
    ORDER BY SortOrder ASC
  `);
  res.json({ success: true, data: result.recordset });
});

// GET /api/role-settings/permissions/:roleId
router.get('/permissions/:roleId', async (req, res, next) => {
  const roleId = Number(req.params.roleId);
  if (!roleId) {
    return res.status(400).json({ success: false, error: 'Valid Role ID is required.' });
  }
  const isOwnRole = req.user && Number(req.user.roleId) === roleId;
  if (!isOwnRole) {
    return checkPermission('ADMIN_ROLE_SETTINGS', 'CanView')(req, res, next);
  }
  return next();
}, async (req, res) => {
  const roleId = Number(req.params.roleId);
  const pool = await getPool();
  const result = await pool
    .request()
    .input('roleId', sql.Int, roleId)
    .query(`
      SELECT
        f.FormID, f.FormCode, f.FormName, f.ModuleGroup, f.RoutePath, f.SortOrder,
        p.PermissionID,
        ISNULL(p.CanView, 0) AS CanView,
        ISNULL(p.CanAdd, 0) AS CanAdd,
        ISNULL(p.CanEdit, 0) AS CanEdit,
        ISNULL(p.CanDelete, 0) AS CanDelete,
        ISNULL(p.CanPrint, 0) AS CanPrint,
        ISNULL(p.CanMenu, 0) AS CanMenu,
        ISNULL(p.CanOther, 0) AS CanOther
      FROM dbo.SYS_Forms f
      LEFT JOIN dbo.SYS_RolePermissions p ON f.FormID = p.FormID AND p.RoleID = @roleId
      WHERE f.IsActive = 1
      ORDER BY f.SortOrder ASC
    `);
  res.json({ success: true, roleId, data: result.recordset });
});

// GET /api/role-settings/all
router.get('/all', checkPermission('ADMIN_ROLE_SETTINGS', 'CanView'), async (req, res) => {
  const pool = await getPool();
  const result = await pool.request().query(`
    SELECT
      p.PermissionID, p.RoleID, r.RoleName, p.FormID, f.FormCode, f.FormName, f.ModuleGroup,
      p.CanView, p.CanAdd, p.CanEdit, p.CanDelete, p.CanPrint, p.CanMenu, p.CanOther, p.UpdatedAt
    FROM dbo.SYS_RolePermissions p
    JOIN dbo.SYS_Roles r ON p.RoleID = r.RoleID
    JOIN dbo.SYS_Forms f ON p.FormID = f.FormID
    ORDER BY r.RoleName ASC, f.SortOrder ASC
  `);
  res.json({ success: true, data: result.recordset });
});

// POST /api/role-settings/save-batch
router.post('/save-batch', checkPermission('ADMIN_ROLE_SETTINGS', 'CanEdit'), async (req, res) => {
  const { roleId, permissions = [] } = req.body || {};
  if (!roleId || !Array.isArray(permissions)) {
    return res.status(400).json({ success: false, error: 'Role ID and permissions array are required.' });
  }

  const pool = await getPool();
  const roleCheck = await pool.request().input('roleId', sql.Int, Number(roleId)).query('SELECT RoleID FROM dbo.SYS_Roles WHERE RoleID = @roleId');
  if (roleCheck.recordset.length === 0) {
    return res.status(404).json({ success: false, error: 'Role not found.' });
  }

  for (const item of permissions) {
    const formId = Number(item.FormID || item.formId);
    if (!formId) continue;

    await pool
      .request()
      .input('roleId', sql.Int, Number(roleId))
      .input('formId', sql.Int, formId)
      .input('canView', sql.Bit, item.CanView ? 1 : 0)
      .input('canAdd', sql.Bit, item.CanAdd ? 1 : 0)
      .input('canEdit', sql.Bit, item.CanEdit ? 1 : 0)
      .input('canDelete', sql.Bit, item.CanDelete ? 1 : 0)
      .input('canPrint', sql.Bit, item.CanPrint ? 1 : 0)
      .input('canMenu', sql.Bit, item.CanMenu ? 1 : 0)
      .input('canOther', sql.Bit, item.CanOther ? 1 : 0)
      .query(`
        IF EXISTS (SELECT 1 FROM dbo.SYS_RolePermissions WHERE RoleID = @roleId AND FormID = @formId)
          UPDATE dbo.SYS_RolePermissions
          SET CanView = @canView, CanAdd = @canAdd, CanEdit = @canEdit, CanDelete = @canDelete,
              CanPrint = @canPrint, CanMenu = @canMenu, CanOther = @canOther, UpdatedAt = SYSUTCDATETIME()
          WHERE RoleID = @roleId AND FormID = @formId;
        ELSE
          INSERT INTO dbo.SYS_RolePermissions (RoleID, FormID, CanView, CanAdd, CanEdit, CanDelete, CanPrint, CanMenu, CanOther, UpdatedAt)
          VALUES (@roleId, @formId, @canView, @canAdd, @canEdit, @canDelete, @canPrint, @canMenu, @canOther, SYSUTCDATETIME());
      `);
  }

  res.json({ success: true, message: 'Role settings saved successfully.' });
});

module.exports = router;
