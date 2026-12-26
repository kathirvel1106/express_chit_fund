const express = require('express');
const { getPool, sql } = require('../db/connection');
const { authenticate } = require('../middleware/auth');
const { checkPermission } = require('../middleware/rbac');

const router = express.Router();
router.use(authenticate);

// GET /api/roles
router.get('/', checkPermission('ADMIN_ROLES', 'CanView'), async (req, res) => {
  const pool = await getPool();
  const result = await pool.request().query(`
    SELECT
      r.RoleID, r.RoleName, r.Description, r.IsActive, r.CreatedAt, r.UpdatedAt,
      (SELECT COUNT(*) FROM dbo.SYS_Users u WHERE u.RoleID = r.RoleID) AS UserCount
    FROM dbo.SYS_Roles r
    ORDER BY r.RoleID ASC
  `);
  res.json({ success: true, data: result.recordset });
});

// GET /api/roles/search?q=
router.get('/search', checkPermission('ADMIN_ROLES', 'CanView'), async (req, res) => {
  const query = (req.query.q || req.query.keyword || '').trim();
  const pool = await getPool();
  const result = await pool
    .request()
    .input('query', sql.NVarChar(100), `%${query}%`)
    .query(`
      SELECT
        r.RoleID, r.RoleName, r.Description, r.IsActive, r.CreatedAt,
        (SELECT COUNT(*) FROM dbo.SYS_Users u WHERE u.RoleID = r.RoleID) AS UserCount
      FROM dbo.SYS_Roles r
      WHERE r.RoleName LIKE @query OR r.Description LIKE @query
      ORDER BY r.RoleName ASC
    `);
  res.json({ success: true, data: result.recordset });
});

// GET /api/roles/:id
router.get('/:id', checkPermission('ADMIN_ROLES', 'CanView'), async (req, res) => {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('id', sql.Int, Number(req.params.id))
    .query(`
      SELECT
        r.RoleID, r.RoleName, r.Description, r.IsActive, r.CreatedAt, r.UpdatedAt,
        (SELECT COUNT(*) FROM dbo.SYS_Users u WHERE u.RoleID = r.RoleID) AS UserCount
      FROM dbo.SYS_Roles r
      WHERE r.RoleID = @id
    `);
  if (result.recordset.length === 0) {
    return res.status(404).json({ success: false, error: 'Role not found.' });
  }
  res.json({ success: true, data: result.recordset[0] });
});

// POST /api/roles
router.post('/', checkPermission('ADMIN_ROLES', 'CanAdd'), async (req, res) => {
  const { RoleName, Description, IsActive = 1 } = req.body || {};
  if (!RoleName || !RoleName.trim()) {
    return res.status(400).json({ success: false, error: 'Role Name is required.' });
  }

  const pool = await getPool();
  const dup = await pool
    .request()
    .input('roleName', sql.NVarChar(100), RoleName.trim())
    .query('SELECT RoleID FROM dbo.SYS_Roles WHERE LOWER(RoleName) = LOWER(@roleName)');
  if (dup.recordset.length > 0) {
    return res.status(400).json({ success: false, error: `Role "${RoleName.trim()}" already exists.` });
  }

  const ins = await pool
    .request()
    .input('roleName', sql.NVarChar(100), RoleName.trim())
    .input('description', sql.NVarChar(255), Description ? Description.trim() : null)
    .input('isActive', sql.Bit, IsActive ? 1 : 0)
    .query(`
      INSERT INTO dbo.SYS_Roles (RoleName, Description, IsActive, CreatedAt, UpdatedAt)
      OUTPUT INSERTED.*
      VALUES (@roleName, @description, @isActive, SYSUTCDATETIME(), SYSUTCDATETIME());
    `);

  const newRole = ins.recordset[0];
  const formsRes = await pool.request().query('SELECT FormID FROM dbo.SYS_Forms');
  for (const f of formsRes.recordset) {
    await pool
      .request()
      .input('roleId', sql.Int, newRole.RoleID)
      .input('formId', sql.Int, f.FormID)
      .query(`
        INSERT INTO dbo.SYS_RolePermissions (RoleID, FormID, CanView, CanAdd, CanEdit, CanDelete, CanPrint, CanMenu, CanOther)
        VALUES (@roleId, @formId, 0, 0, 0, 0, 0, 0, 0);
      `);
  }

  res.status(201).json({ success: true, message: 'Role created successfully.', data: newRole });
});

// PUT /api/roles/:id
router.put('/:id', checkPermission('ADMIN_ROLES', 'CanEdit'), async (req, res) => {
  const roleId = Number(req.params.id);
  const { RoleName, Description, IsActive } = req.body || {};
  if (!RoleName || !RoleName.trim()) {
    return res.status(400).json({ success: false, error: 'Role Name cannot be empty.' });
  }

  const pool = await getPool();
  const exist = await pool.request().input('id', sql.Int, roleId).query('SELECT RoleID, RoleName FROM dbo.SYS_Roles WHERE RoleID = @id');
  if (exist.recordset.length === 0) {
    return res.status(404).json({ success: false, error: 'Role not found.' });
  }
  const existingName = String(exist.recordset[0].RoleName || '').toLowerCase().trim();
  if (existingName === 'super admin' && (RoleName.trim().toLowerCase() !== 'super admin' || IsActive === false || IsActive === 0)) {
    return res.status(400).json({ success: false, error: 'Super Admin role cannot be renamed or deactivated.' });
  }

  const dup = await pool
    .request()
    .input('id', sql.Int, roleId)
    .input('roleName', sql.NVarChar(100), RoleName.trim())
    .query('SELECT RoleID FROM dbo.SYS_Roles WHERE LOWER(RoleName) = LOWER(@roleName) AND RoleID <> @id');
  if (dup.recordset.length > 0) {
    return res.status(400).json({ success: false, error: `Another role named "${RoleName.trim()}" already exists.` });
  }

  await pool
    .request()
    .input('id', sql.Int, roleId)
    .input('roleName', sql.NVarChar(100), RoleName.trim())
    .input('description', sql.NVarChar(255), Description !== undefined ? Description : null)
    .input('isActive', sql.Bit, IsActive !== undefined ? (IsActive ? 1 : 0) : 1)
    .query(`
      UPDATE dbo.SYS_Roles
      SET RoleName = @roleName, Description = @description, IsActive = @isActive, UpdatedAt = SYSUTCDATETIME()
      WHERE RoleID = @id;
    `);

  res.json({ success: true, message: 'Role updated successfully.' });
});

// DELETE /api/roles/:id
router.delete('/:id', checkPermission('ADMIN_ROLES', 'CanDelete'), async (req, res) => {
  const roleId = Number(req.params.id);
  const pool = await getPool();

  const roleCheck = await pool.request().input('id', sql.Int, roleId).query('SELECT RoleName FROM dbo.SYS_Roles WHERE RoleID = @id');
  if (roleCheck.recordset.length === 0) {
    return res.status(404).json({ success: false, error: 'Role not found.' });
  }
  if (roleCheck.recordset[0].RoleName.toLowerCase() === 'super admin') {
    return res.status(400).json({ success: false, error: 'The Super Admin role cannot be deleted.' });
  }

  const userCheck = await pool.request().input('id', sql.Int, roleId).query('SELECT COUNT(*) AS AssignedCount FROM dbo.SYS_Users WHERE RoleID = @id');
  if (userCheck.recordset[0].AssignedCount > 0) {
    return res.status(400).json({
      success: false,
      error: `Cannot delete role: ${userCheck.recordset[0].AssignedCount} user(s) are assigned to this role.`,
    });
  }

  await pool.request().input('id', sql.Int, roleId).query(`
    DELETE FROM dbo.SYS_RolePermissions WHERE RoleID = @id;
    DELETE FROM dbo.SYS_Roles WHERE RoleID = @id;
  `);

  res.json({ success: true, message: 'Role deleted successfully.' });
});

module.exports = router;
