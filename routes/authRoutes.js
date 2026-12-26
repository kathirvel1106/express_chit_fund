const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const appConfig = require('../config/appConfig');
const { getPool, sql } = require('../db/connection');
const { authenticate } = require('../middleware/auth');

const router = express.Router();
const loginAttempts = new Map();
const MAX_LOGIN_ATTEMPTS = 10;
const WINDOW_MS = 15 * 60 * 1000;

function getAttemptKey(req, username) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || req.ip || 'local').split(',')[0].trim();
  return `${ip}::${String(username || '').toLowerCase().trim()}`;
}

async function fetchUserPermissions(pool, user) {
  const uname = String(user.Username || user.username || '').toLowerCase().trim();
  const roleName = String(user.RoleName || user.roleName || user.Role || user.role || '').toLowerCase().trim();
  const isAdminUser =
    uname === 'admin' ||
    roleName === 'super admin' ||
    roleName === 'admin';

  if (isAdminUser) {
    const formsRes = await pool.request().query(`
      SELECT FormID, FormCode, FormName, ModuleGroup, RoutePath
      FROM dbo.SYS_Forms
      WHERE IsActive = 1
      ORDER BY SortOrder ASC
    `);
    return {
      isAdmin: true,
      permissions: formsRes.recordset.map((f) => ({
        ...f,
        CanView: 1,
        CanAdd: 1,
        CanEdit: 1,
        CanDelete: 1,
        CanPrint: 1,
        CanMenu: 1,
        CanOther: 1,
      })),
    };
  }

  const roleId = user.RoleID || user.roleId;
  if (!roleId) {
    return { isAdmin: false, permissions: [] };
  }

  const permRes = await pool
    .request()
    .input('roleId', sql.Int, roleId)
    .query(`
      SELECT
        f.FormID, f.FormCode, f.FormName, f.ModuleGroup, f.RoutePath,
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

  return { isAdmin: false, permissions: permRes.recordset };
}

router.post('/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required' });
  }

  const key = getAttemptKey(req, username);
  const now = Date.now();
  const tracker = loginAttempts.get(key);
  if (tracker && now - tracker.firstAttemptAt < WINDOW_MS && tracker.count >= MAX_LOGIN_ATTEMPTS) {
    const waitMins = Math.max(1, Math.ceil((WINDOW_MS - (now - tracker.firstAttemptAt)) / 60000));
    return res.status(429).json({
      error: `Too many failed login attempts. Try again after ${waitMins} minute(s).`,
    });
  }

  const recordFailure = () => {
    const cur = loginAttempts.get(key);
    if (!cur || now - cur.firstAttemptAt >= WINDOW_MS) {
      loginAttempts.set(key, { count: 1, firstAttemptAt: now });
    } else {
      cur.count += 1;
    }
  };

  const pool = await getPool();
  const result = await pool
    .request()
    .input('username', sql.NVarChar(50), String(username).trim())
    .query(`
      SELECT u.UserID, u.Username, u.PasswordHash, u.FullName, u.MobileNumber, u.Role, u.RoleID, u.Status, r.RoleName, r.IsActive AS RoleIsActive
      FROM dbo.SYS_Users u
      LEFT JOIN dbo.SYS_Roles r ON u.RoleID = r.RoleID
      WHERE LOWER(u.Username) = LOWER(@username)
    `);

  const user = result.recordset[0];
  if (!user) {
    recordFailure();
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  if (String(user.Status).toUpperCase() !== 'ACTIVE') {
    return res.status(403).json({ error: 'Your account is inactive. Contact administrator.' });
  }

  const valid = await bcrypt.compare(String(password), user.PasswordHash);
  if (!valid) {
    recordFailure();
    return res.status(401).json({ error: 'Invalid username or password' });
  }

  const { isAdmin, permissions } = await fetchUserPermissions(pool, user);
  if (!isAdmin && user.RoleID && user.RoleIsActive === false) {
    return res.status(403).json({ error: 'Your assigned role is currently inactive. Contact administrator.' });
  }

  loginAttempts.delete(key);

  await pool
    .request()
    .input('id', sql.Int, user.UserID)
    .query('UPDATE dbo.SYS_Users SET LastLoginAt = SYSUTCDATETIME() WHERE UserID = @id');

  res.locals.auditUser = {
    userId: user.UserID,
    username: user.Username,
    fullName: user.FullName,
    roleName: user.RoleName || user.Role,
  };

  const token = jwt.sign(
    {
      userId: user.UserID,
      username: user.Username,
      role: user.Role,
      roleId: user.RoleID,
      roleName: user.RoleName,
      isAdmin,
    },
    appConfig.auth.jwtSecret,
    { expiresIn: appConfig.auth.tokenExpiry }
  );

  res.json({
    token,
    user: {
      id: user.UserID,
      userId: user.UserID,
      username: user.Username,
      fullName: user.FullName,
      mobileNumber: user.MobileNumber,
      role: user.Role,
      roleId: user.RoleID,
      roleName: user.RoleName || user.Role,
      isAdmin,
      permissions,
    },
    shop: appConfig.shop,
  });
});

router.get('/me', authenticate, async (req, res) => {
  const pool = await getPool();
  const { isAdmin, permissions } = await fetchUserPermissions(pool, req.user);
  res.json({
    user: {
      ...req.user,
      isAdmin,
      permissions,
    },
    shop: appConfig.shop,
  });
});

router.post('/change-password', authenticate, async (req, res) => {
  const { currentPassword, newPassword, confirmPassword } = req.body || {};
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Current password and new password are required.' });
  }
  if (String(newPassword).trim().length < 6) {
    return res.status(400).json({ error: 'New password must be at least 6 characters long.' });
  }
  if (newPassword !== confirmPassword) {
    return res.status(400).json({ error: 'New password and confirm password do not match.' });
  }

  const pool = await getPool();
  const uRes = await pool
    .request()
    .input('id', sql.Int, req.user.userId)
    .query('SELECT PasswordHash FROM dbo.SYS_Users WHERE UserID = @id');
  const row = uRes.recordset[0];
  if (!row) return res.status(404).json({ error: 'User account not found.' });

  const match = await bcrypt.compare(String(currentPassword), row.PasswordHash);
  if (!match) {
    return res.status(400).json({ error: 'Current password is incorrect.' });
  }

  const nextHash = await bcrypt.hash(String(newPassword).trim(), 10);
  await pool
    .request()
    .input('id', sql.Int, req.user.userId)
    .input('hash', sql.NVarChar(255), nextHash)
    .query('UPDATE dbo.SYS_Users SET PasswordHash = @hash, UpdatedAt = SYSUTCDATETIME() WHERE UserID = @id');

  res.json({ success: true, message: 'Password updated successfully.' });
});

module.exports = router;
