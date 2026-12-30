const { getPool, sql } = require('../db/connection');

/**
 * RBAC Permission Middleware matching SNOW SHIT architecture.
 * Checks SYS_RolePermissions for (RoleID, FormCode) and action ('CanView', 'CanAdd', etc.).
 */
function checkPermission(formCode, action = 'CanView') {
  return async (req, res, next) => {
    try {
      const user = req.user;
      if (!user) {
        return res.status(401).json({ error: 'Unauthorized: Authentication required.' });
      }

      const username = String(user.username || '').toLowerCase().trim();
      const roleName = String(user.roleName || user.role || '').toLowerCase().trim();
      if (
        user.isAdmin ||
        username === 'admin' ||
        roleName === 'super admin' ||
        roleName === 'admin'
      ) {
        return next();
      }

      const roleId = user.roleId;
      if (!roleId) {
        return res.status(403).json({
          error: 'Forbidden: No role assigned to your account. Contact administrator.',
        });
      }

      const pool = await getPool();
      const result = await pool
        .request()
        .input('roleId', sql.Int, roleId)
        .input('formCode', sql.NVarChar(50), formCode)
        .query(`
          SELECT p.CanView, p.CanAdd, p.CanEdit, p.CanDelete, p.CanPrint, p.CanMenu, p.CanOther
          FROM dbo.SYS_RolePermissions p
          JOIN dbo.SYS_Forms f ON p.FormID = f.FormID
          WHERE p.RoleID = @roleId AND (f.FormCode = @formCode OR f.FormName = @formCode)
        `);

      if (result.recordset.length === 0) {
        return res.status(403).json({
          error: `Forbidden: No permission configured for '${formCode}'.`,
        });
      }

      const perm = result.recordset[0];
      if (!perm[action]) {
        return res.status(403).json({
          error: `Forbidden: You do not have '${action}' permission for '${formCode}'.`,
        });
      }

      return next();
    } catch (err) {
      console.error('[RBAC ERROR]', err.message);
      return res.status(500).json({ error: 'Internal permission evaluation error.' });
    }
  };
}

module.exports = { checkPermission };
