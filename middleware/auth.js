const jwt = require('jsonwebtoken');
const appConfig = require('../config/appConfig');
const { getPool, sql } = require('../db/connection');

async function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  try {
    const decoded = jwt.verify(token, appConfig.auth.jwtSecret);
    const userId = decoded.userId || decoded.id;
    const pool = await getPool();
    const userRes = await pool
      .request()
      .input('id', sql.Int, userId)
      .query(`
        SELECT u.UserID, u.Username, u.FullName, u.MobileNumber, u.Role, u.RoleID, u.Status, r.RoleName, r.IsActive AS RoleIsActive
        FROM dbo.SYS_Users u
        LEFT JOIN dbo.SYS_Roles r ON u.RoleID = r.RoleID
        WHERE u.UserID = @id
      `);

    const user = userRes.recordset[0];
    if (!user || String(user.Status).toUpperCase() !== 'ACTIVE') {
      return res.status(401).json({ error: 'Account inactive or not found' });
    }

    const roleName = user.RoleName || user.Role || '';
    const uname = String(user.Username || '').toLowerCase().trim();
    const isAdmin =
      uname === 'admin' ||
      roleName.toLowerCase().trim() === 'super admin' ||
      String(user.Role || '').toUpperCase().trim() === 'ADMIN';

    if (!isAdmin && user.RoleID && user.RoleIsActive === false) {
      return res.status(403).json({ error: 'Assigned role is inactive. Contact administrator.' });
    }

    req.user = {
      id: user.UserID,
      userId: user.UserID,
      username: user.Username,
      fullName: user.FullName,
      mobileNumber: user.MobileNumber,
      role: user.Role,
      roleId: user.RoleID,
      roleName,
      isAdmin,
    };
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired session token' });
  }
}

module.exports = {
  authenticate,
};
