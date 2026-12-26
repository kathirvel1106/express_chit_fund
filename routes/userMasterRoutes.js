const express = require('express');
const bcrypt = require('bcryptjs');
const { getPool, sql } = require('../db/connection');
const { authenticate } = require('../middleware/auth');
const { checkPermission } = require('../middleware/rbac');

const router = express.Router();
router.use(authenticate);

// GET /api/users
router.get('/', checkPermission('ADMIN_USERS', 'CanView'), async (req, res) => {
  const pool = await getPool();
  const result = await pool.request().query(`
    SELECT
      u.UserID, u.Username, u.FullName, u.MobileNumber, u.Role, u.RoleID, r.RoleName,
      u.Status, u.LastLoginAt, u.CreatedAt, u.UpdatedAt
    FROM dbo.SYS_Users u
    LEFT JOIN dbo.SYS_Roles r ON u.RoleID = r.RoleID
    ORDER BY u.UserID DESC
  `);
  res.json({ success: true, data: result.recordset });
});

// GET /api/users/search?q=
router.get('/search', checkPermission('ADMIN_USERS', 'CanView'), async (req, res) => {
  const query = (req.query.q || req.query.keyword || '').trim();
  const pool = await getPool();
  const result = await pool
    .request()
    .input('query', sql.NVarChar(100), `%${query}%`)
    .query(`
      SELECT
        u.UserID, u.Username, u.FullName, u.MobileNumber, u.Role, u.RoleID, r.RoleName,
        u.Status, u.LastLoginAt, u.CreatedAt
      FROM dbo.SYS_Users u
      LEFT JOIN dbo.SYS_Roles r ON u.RoleID = r.RoleID
      WHERE u.Username LIKE @query OR u.FullName LIKE @query OR u.MobileNumber LIKE @query OR r.RoleName LIKE @query
      ORDER BY u.UserID DESC
    `);
  res.json({ success: true, data: result.recordset });
});

// GET /api/users/:id
router.get('/:id', checkPermission('ADMIN_USERS', 'CanView'), async (req, res) => {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('id', sql.Int, Number(req.params.id))
    .query(`
      SELECT
        u.UserID, u.Username, u.FullName, u.MobileNumber, u.Role, u.RoleID, r.RoleName,
        u.Status, u.LastLoginAt, u.CreatedAt, u.UpdatedAt
      FROM dbo.SYS_Users u
      LEFT JOIN dbo.SYS_Roles r ON u.RoleID = r.RoleID
      WHERE u.UserID = @id
    `);
  if (result.recordset.length === 0) {
    return res.status(404).json({ success: false, error: 'User not found.' });
  }
  res.json({ success: true, data: result.recordset[0] });
});

// POST /api/users
router.post('/', checkPermission('ADMIN_USERS', 'CanAdd'), async (req, res) => {
  const { Username, FullName, MobileNumber, Password, ConfirmPassword, RoleID, Status = 'ACTIVE' } = req.body || {};

  if (!Username || !Username.trim()) return res.status(400).json({ success: false, error: 'Username is required.' });
  if (!FullName || !FullName.trim()) return res.status(400).json({ success: false, error: 'Full Name is required.' });
  if (!MobileNumber || !MobileNumber.trim()) return res.status(400).json({ success: false, error: 'Mobile Number is required.' });
  if (!Password || !Password.trim() || Password.trim().length < 6) {
    return res.status(400).json({ success: false, error: 'Password must be at least 6 characters long.' });
  }
  if (Password !== ConfirmPassword) return res.status(400).json({ success: false, error: 'Passwords do not match.' });
  if (!RoleID) return res.status(400).json({ success: false, error: 'Please select a Role.' });

  const cleanMobile = String(MobileNumber).replace(/\D/g, '');
  if (cleanMobile.length !== 10) {
    return res.status(400).json({ success: false, error: 'Enter a valid 10-digit mobile number.' });
  }

  const pool = await getPool();
  const userDup = await pool
    .request()
    .input('username', sql.NVarChar(50), Username.trim().toLowerCase())
    .query('SELECT UserID FROM dbo.SYS_Users WHERE LOWER(Username) = @username');
  if (userDup.recordset.length > 0) {
    return res.status(400).json({ success: false, error: `Username '${Username.trim()}' is already taken.` });
  }

  const mobDup = await pool
    .request()
    .input('mobile', sql.NVarChar(20), cleanMobile)
    .query('SELECT UserID FROM dbo.SYS_Users WHERE MobileNumber = @mobile');
  if (mobDup.recordset.length > 0) {
    return res.status(400).json({ success: false, error: `Mobile number '${cleanMobile}' is already registered.` });
  }

  const roleRes = await pool
    .request()
    .input('roleId', sql.Int, Number(RoleID))
    .query('SELECT RoleName FROM dbo.SYS_Roles WHERE RoleID = @roleId');
  const roleName = roleRes.recordset.length > 0 ? roleRes.recordset[0].RoleName : 'STAFF';

  const passwordHash = await bcrypt.hash(Password.trim(), 10);
  const ins = await pool
    .request()
    .input('username', sql.NVarChar(50), Username.trim())
    .input('fullName', sql.NVarChar(150), FullName.trim())
    .input('mobile', sql.NVarChar(20), cleanMobile)
    .input('passwordHash', sql.NVarChar(255), passwordHash)
    .input('roleId', sql.Int, Number(RoleID))
    .input('role', sql.NVarChar(30), roleName.toUpperCase())
    .input('status', sql.NVarChar(20), String(Status).toUpperCase())
    .query(`
      INSERT INTO dbo.SYS_Users (Username, FullName, MobileNumber, PasswordHash, RoleID, Role, Status, CreatedAt, UpdatedAt)
      OUTPUT INSERTED.UserID, INSERTED.Username, INSERTED.FullName, INSERTED.MobileNumber, INSERTED.RoleID, INSERTED.Role, INSERTED.Status
      VALUES (@username, @fullName, @mobile, @passwordHash, @roleId, @role, @status, SYSUTCDATETIME(), SYSUTCDATETIME());
    `);

  res.status(201).json({ success: true, message: 'User created successfully.', data: ins.recordset[0] });
});

// PUT /api/users/:id
router.put('/:id', checkPermission('ADMIN_USERS', 'CanEdit'), async (req, res) => {
  const userId = Number(req.params.id);
  const { FullName, MobileNumber, Password, ConfirmPassword, RoleID, Status } = req.body || {};

  const pool = await getPool();
  const userCheck = await pool.request().input('id', sql.Int, userId).query('SELECT UserID, Username, RoleID FROM dbo.SYS_Users WHERE UserID = @id');
  if (userCheck.recordset.length === 0) {
    return res.status(404).json({ success: false, error: 'User not found.' });
  }
  const targetUser = userCheck.recordset[0];
  if (String(targetUser.Username || '').toLowerCase().trim() === 'admin') {
    if (Status && String(Status).toUpperCase() !== 'ACTIVE') {
      return res.status(400).json({ success: false, error: 'Primary administrator account cannot be deactivated.' });
    }
    if (RoleID && Number(RoleID) !== Number(targetUser.RoleID)) {
      return res.status(400).json({ success: false, error: 'Primary administrator role cannot be changed.' });
    }
  }

  let cleanMobile = null;
  if (MobileNumber && MobileNumber.trim()) {
    cleanMobile = String(MobileNumber).replace(/\D/g, '');
    if (cleanMobile.length !== 10) {
      return res.status(400).json({ success: false, error: 'Enter a valid 10-digit mobile number.' });
    }
    const mobDup = await pool
      .request()
      .input('id', sql.Int, userId)
      .input('mobile', sql.NVarChar(20), cleanMobile)
      .query('SELECT UserID FROM dbo.SYS_Users WHERE MobileNumber = @mobile AND UserID <> @id');
    if (mobDup.recordset.length > 0) {
      return res.status(400).json({ success: false, error: `Mobile number '${cleanMobile}' is already used by another account.` });
    }
  }

  let newHash = null;
  if (Password && Password.trim()) {
    if (Password.trim().length < 6) {
      return res.status(400).json({ success: false, error: 'Password must be at least 6 characters long.' });
    }
    if (Password !== ConfirmPassword) {
      return res.status(400).json({ success: false, error: 'Passwords do not match.' });
    }
    newHash = await bcrypt.hash(Password.trim(), 10);
  }

  let roleName = null;
  if (RoleID) {
    const roleRes = await pool
      .request()
      .input('roleId', sql.Int, Number(RoleID))
      .query('SELECT RoleName FROM dbo.SYS_Roles WHERE RoleID = @roleId');
    if (roleRes.recordset.length > 0) roleName = roleRes.recordset[0].RoleName;
  }

  await pool
    .request()
    .input('id', sql.Int, userId)
    .input('fullName', sql.NVarChar(150), FullName ? FullName.trim() : null)
    .input('mobile', sql.NVarChar(20), cleanMobile)
    .input('roleId', sql.Int, RoleID ? Number(RoleID) : null)
    .input('role', sql.NVarChar(30), roleName ? roleName.toUpperCase() : null)
    .input('status', sql.NVarChar(20), Status ? String(Status).toUpperCase() : null)
    .input('newHash', sql.NVarChar(255), newHash)
    .query(`
      UPDATE dbo.SYS_Users
      SET FullName = ISNULL(@fullName, FullName),
          MobileNumber = ISNULL(@mobile, MobileNumber),
          RoleID = ISNULL(@roleId, RoleID),
          Role = ISNULL(@role, Role),
          Status = ISNULL(@status, Status),
          PasswordHash = ISNULL(@newHash, PasswordHash),
          UpdatedAt = SYSUTCDATETIME()
      WHERE UserID = @id;
    `);

  res.json({ success: true, message: 'User updated successfully.' });
});

// DELETE /api/users/:id
router.delete('/:id', checkPermission('ADMIN_USERS', 'CanDelete'), async (req, res) => {
  const userId = Number(req.params.id);
  const pool = await getPool();

  const userRes = await pool.request().input('id', sql.Int, userId).query('SELECT Username FROM dbo.SYS_Users WHERE UserID = @id');
  if (userRes.recordset.length === 0) {
    return res.status(404).json({ success: false, error: 'User not found.' });
  }
  const uname = userRes.recordset[0].Username.toLowerCase();
  if (uname === 'admin') {
    return res.status(400).json({ success: false, error: 'Primary administrator account cannot be deleted.' });
  }
  if (req.user && req.user.userId === userId) {
    return res.status(400).json({ success: false, error: 'You cannot delete your own active user account.' });
  }

  await pool.request().input('id', sql.Int, userId).query('DELETE FROM dbo.SYS_Users WHERE UserID = @id;');
  res.json({ success: true, message: 'User deleted successfully.' });
});

module.exports = router;
