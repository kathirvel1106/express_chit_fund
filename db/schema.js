const bcrypt = require('bcryptjs');
const appConfig = require('../config/appConfig');
const { getPool, sql } = require('./connection');

const SYSTEM_FORMS = [
  // Deepavali Chit Module
  { code: 'DEEPAVALI_DASHBOARD', name: 'Deepavali Dashboard', group: 'DEEPAVALI', route: '/deepavali', order: 10 },
  { code: 'DEEPAVALI_PLANS', name: 'Schemes / Plans (Form 1)', group: 'DEEPAVALI', route: '/deepavali/plans', order: 20 },
  { code: 'DEEPAVALI_MEMBERS', name: 'Member Cards 12×4 (Form 2)', group: 'DEEPAVALI', route: '/deepavali/members', order: 30 },
  { code: 'DEEPAVALI_COLLECTIONS', name: 'Weekly Collections (Form 3)', group: 'DEEPAVALI', route: '/deepavali/collections', order: 40 },
  { code: 'DEEPAVALI_LUCKY_DRAW', name: 'Lucky Draw (Form 4)', group: 'DEEPAVALI', route: '/deepavali/lucky-draw', order: 50 },
  { code: 'DEEPAVALI_SETTLEMENT', name: 'Maturity & Settlement (Form 5)', group: 'DEEPAVALI', route: '/deepavali/settlement', order: 60 },
  { code: 'DEEPAVALI_REPORTS', name: 'Deepavali Reports Hub', group: 'DEEPAVALI', route: '/deepavali/reports', order: 70 },

  // Administration Masters
  { code: 'ADMIN_ROLES', name: 'Role', group: 'ADMIN', route: '/admin/roles', order: 310 },
  { code: 'ADMIN_ROLE_SETTINGS', name: 'Role Settings', group: 'ADMIN', route: '/admin/role-settings', order: 320 },
  { code: 'ADMIN_USERS', name: 'User', group: 'ADMIN', route: '/admin/users', order: 330 },
  { code: 'ADMIN_AUDIT_LOGS', name: 'User Entry Audit', group: 'ADMIN', route: '/admin/audit-logs', order: 340 },
];

const SCHEMA_SQL = `
IF OBJECT_ID('dbo.SYS_Roles', 'U') IS NULL
CREATE TABLE dbo.SYS_Roles (
  RoleID INT IDENTITY(1,1) PRIMARY KEY,
  RoleName NVARCHAR(100) NOT NULL UNIQUE,
  Description NVARCHAR(255) NULL,
  IsActive BIT NOT NULL DEFAULT 1,
  CreatedAt DATETIME2 DEFAULT SYSUTCDATETIME(),
  UpdatedAt DATETIME2 DEFAULT SYSUTCDATETIME()
);

IF OBJECT_ID('dbo.SYS_Forms', 'U') IS NULL
CREATE TABLE dbo.SYS_Forms (
  FormID INT IDENTITY(1,1) PRIMARY KEY,
  FormCode NVARCHAR(50) NOT NULL UNIQUE,
  FormName NVARCHAR(100) NOT NULL,
  ModuleGroup NVARCHAR(50) NOT NULL,
  RoutePath NVARCHAR(100) NULL,
  SortOrder INT NOT NULL DEFAULT 0,
  IsActive BIT NOT NULL DEFAULT 1
);

IF OBJECT_ID('dbo.SYS_RolePermissions', 'U') IS NULL
CREATE TABLE dbo.SYS_RolePermissions (
  PermissionID INT IDENTITY(1,1) PRIMARY KEY,
  RoleID INT NOT NULL REFERENCES dbo.SYS_Roles(RoleID) ON DELETE CASCADE,
  FormID INT NOT NULL REFERENCES dbo.SYS_Forms(FormID) ON DELETE CASCADE,
  CanView BIT NOT NULL DEFAULT 0,
  CanAdd BIT NOT NULL DEFAULT 0,
  CanEdit BIT NOT NULL DEFAULT 0,
  CanDelete BIT NOT NULL DEFAULT 0,
  CanPrint BIT NOT NULL DEFAULT 0,
  CanMenu BIT NOT NULL DEFAULT 0,
  CanOther BIT NOT NULL DEFAULT 0,
  UpdatedAt DATETIME2 DEFAULT SYSUTCDATETIME(),
  CONSTRAINT UQ_SYS_RolePermissions_Role_Form UNIQUE (RoleID, FormID)
);

IF OBJECT_ID('dbo.SYS_Users', 'U') IS NULL
CREATE TABLE dbo.SYS_Users (
  UserID INT IDENTITY(1,1) PRIMARY KEY,
  Username NVARCHAR(50) NOT NULL UNIQUE,
  PasswordHash NVARCHAR(255) NOT NULL,
  FullName NVARCHAR(150) NOT NULL,
  MobileNumber NVARCHAR(20) NOT NULL UNIQUE,
  Role NVARCHAR(30) NOT NULL DEFAULT 'STAFF',
  RoleID INT NULL REFERENCES dbo.SYS_Roles(RoleID),
  Status NVARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  LastLoginAt DATETIME2 NULL,
  CreatedAt DATETIME2 DEFAULT SYSUTCDATETIME(),
  UpdatedAt DATETIME2 DEFAULT SYSUTCDATETIME()
);

IF OBJECT_ID('dbo.SYS_AuditLogs', 'U') IS NULL
CREATE TABLE dbo.SYS_AuditLogs (
  LogID INT IDENTITY(1,1) PRIMARY KEY,
  UserID INT NULL,
  Username NVARCHAR(100) NULL,
  UserRole NVARCHAR(50) NULL,
  Action NVARCHAR(50) NOT NULL,
  Module NVARCHAR(100) NOT NULL,
  Endpoint NVARCHAR(255) NULL,
  EntityID NVARCHAR(100) NULL,
  IPAddress NVARCHAR(50) NULL,
  UserAgent NVARCHAR(255) NULL,
  Details NVARCHAR(MAX) NULL,
  Status NVARCHAR(20) NOT NULL DEFAULT 'SUCCESS',
  ErrorMessage NVARCHAR(MAX) NULL,
  CreatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
);

IF OBJECT_ID('dbo.deepavali_plans', 'U') IS NULL
CREATE TABLE dbo.deepavali_plans (
  id INT IDENTITY(1,1) PRIMARY KEY,
  plan_name NVARCHAR(150) NOT NULL,
  plan_code NVARCHAR(40) NOT NULL UNIQUE,
  start_month CHAR(7) NOT NULL,
  total_months INT NOT NULL DEFAULT 12,
  weeks_per_month INT NOT NULL DEFAULT 4,
  total_weeks INT NOT NULL DEFAULT 48,
  schedule_mode NVARCHAR(20) NOT NULL DEFAULT 'FIXED',
  collection_weekday INT NOT NULL DEFAULT 0,
  weekly_amount DECIMAL(12,2) NOT NULL,
  monthly_amount DECIMAL(12,2) NOT NULL,
  total_customer_deposit DECIMAL(12,2) NOT NULL,
  completion_bonus DECIMAL(12,2) NOT NULL DEFAULT 0,
  total_maturity_value DECIMAL(12,2) NOT NULL,
  default_penalty_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
  max_lucky_prizes INT NOT NULL DEFAULT 10,
  status NVARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  created_by_name NVARCHAR(120) NOT NULL,
  created_at DATETIME2 NOT NULL DEFAULT SYSDATETIME(),
  updated_at DATETIME2 NOT NULL DEFAULT SYSDATETIME()
);

IF OBJECT_ID('dbo.deepavali_members', 'U') IS NULL
CREATE TABLE dbo.deepavali_members (
  id INT IDENTITY(1,1) PRIMARY KEY,
  plan_id INT NOT NULL REFERENCES dbo.deepavali_plans(id),
  card_number NVARCHAR(40) NOT NULL,
  customer_name NVARCHAR(150) NOT NULL,
  mobile_number NVARCHAR(15) NOT NULL,
  address NVARCHAR(400) NULL,
  join_date DATE NOT NULL,
  nominee_name NVARCHAR(120) NULL,
  nominee_phone NVARCHAR(20) NULL,
  remarks NVARCHAR(300) NULL,
  status NVARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  created_by_name NVARCHAR(120) NOT NULL,
  created_at DATETIME2 NOT NULL DEFAULT SYSDATETIME(),
  CONSTRAINT UQ_deepavali_plan_card UNIQUE (plan_id, card_number)
);

IF OBJECT_ID('dbo.deepavali_week_slots', 'U') IS NULL
CREATE TABLE dbo.deepavali_week_slots (
  id INT IDENTITY(1,1) PRIMARY KEY,
  member_id INT NOT NULL REFERENCES dbo.deepavali_members(id) ON DELETE CASCADE,
  plan_id INT NOT NULL REFERENCES dbo.deepavali_plans(id),
  week_number INT NOT NULL,
  month_number INT NOT NULL,
  week_in_month INT NOT NULL,
  due_month_label NVARCHAR(20) NOT NULL,
  due_month_ym CHAR(7) NOT NULL,
  due_date DATE NULL,
  due_amount DECIMAL(12,2) NOT NULL,
  paid_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
  status NVARCHAR(20) NOT NULL DEFAULT 'PENDING',
  paid_date DATE NULL,
  last_staff_name NVARCHAR(120) NULL,
  CONSTRAINT UQ_member_week UNIQUE (member_id, week_number)
);

IF OBJECT_ID('dbo.deepavali_collections', 'U') IS NULL
CREATE TABLE dbo.deepavali_collections (
  id INT IDENTITY(1,1) PRIMARY KEY,
  receipt_no NVARCHAR(40) NOT NULL UNIQUE,
  member_id INT NOT NULL REFERENCES dbo.deepavali_members(id),
  plan_id INT NOT NULL REFERENCES dbo.deepavali_plans(id),
  collection_date DATE NOT NULL,
  amount_received DECIMAL(12,2) NOT NULL,
  payment_mode NVARCHAR(20) NOT NULL,
  reference_no NVARCHAR(120) NULL,
  remarks NVARCHAR(300) NULL,
  allocation_summary NVARCHAR(MAX) NULL,
  created_by_name NVARCHAR(120) NOT NULL,
  updated_by_name NVARCHAR(120) NULL,
  is_deleted BIT NOT NULL DEFAULT 0,
  created_at DATETIME2 NOT NULL DEFAULT SYSDATETIME(),
  updated_at DATETIME2 NOT NULL DEFAULT SYSDATETIME()
);

IF OBJECT_ID('dbo.deepavali_lucky_draws', 'U') IS NULL
CREATE TABLE dbo.deepavali_lucky_draws (
  id INT IDENTITY(1,1) PRIMARY KEY,
  plan_id INT NOT NULL REFERENCES dbo.deepavali_plans(id),
  draw_round NVARCHAR(120) NOT NULL,
  draw_date DATE NOT NULL,
  prize_rank INT NOT NULL,
  member_id INT NOT NULL REFERENCES dbo.deepavali_members(id),
  gift_item NVARCHAR(180) NOT NULL,
  estimated_value DECIMAL(12,2) NOT NULL DEFAULT 0,
  delivery_status NVARCHAR(20) NOT NULL DEFAULT 'PENDING',
  delivered_date DATE NULL,
  remarks NVARCHAR(300) NULL,
  created_by_name NVARCHAR(120) NOT NULL,
  created_at DATETIME2 NOT NULL DEFAULT SYSDATETIME()
);

IF OBJECT_ID('dbo.deepavali_settlements', 'U') IS NULL
CREATE TABLE dbo.deepavali_settlements (
  id INT IDENTITY(1,1) PRIMARY KEY,
  voucher_no NVARCHAR(40) NOT NULL UNIQUE,
  plan_id INT NOT NULL REFERENCES dbo.deepavali_plans(id),
  member_id INT NOT NULL UNIQUE REFERENCES dbo.deepavali_members(id),
  settlement_date DATE NOT NULL,
  total_paid DECIMAL(12,2) NOT NULL,
  bonus_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
  penalty_deduction DECIMAL(12,2) NOT NULL DEFAULT 0,
  net_payable DECIMAL(12,2) NOT NULL,
  eligibility_type NVARCHAR(30) NOT NULL,
  is_mid_term_override BIT NOT NULL DEFAULT 0,
  override_reason NVARCHAR(300) NULL,
  settlement_mode NVARCHAR(30) NOT NULL,
  textile_invoice_no NVARCHAR(80) NULL,
  gift_issued BIT NOT NULL DEFAULT 0,
  gift_item_note NVARCHAR(200) NULL,
  remarks NVARCHAR(300) NULL,
  created_by_name NVARCHAR(120) NOT NULL,
  created_at DATETIME2 NOT NULL DEFAULT SYSDATETIME()
);
`;

async function seedRbacAndUsers(pool) {
  // 1. Seed / sync SYS_Forms
  for (const form of SYSTEM_FORMS) {
    await pool
      .request()
      .input('code', sql.NVarChar(50), form.code)
      .input('name', sql.NVarChar(100), form.name)
      .input('group', sql.NVarChar(50), form.group)
      .input('route', sql.NVarChar(100), form.route)
      .input('order', sql.Int, form.order)
      .query(`
        IF NOT EXISTS (SELECT 1 FROM dbo.SYS_Forms WHERE FormCode = @code)
          INSERT INTO dbo.SYS_Forms (FormCode, FormName, ModuleGroup, RoutePath, SortOrder, IsActive)
          VALUES (@code, @name, @group, @route, @order, 1);
        ELSE
          UPDATE dbo.SYS_Forms
          SET FormName = @name, ModuleGroup = @group, RoutePath = @route, SortOrder = @order
          WHERE FormCode = @code;
      `);
  }

  // 2. Seed Default Roles
  const roles = [
    { name: 'Super Admin', desc: 'Full unrestricted system access to all modules and configurations' },
    { name: 'Branch Manager', desc: 'Branch operations oversight, approvals, collections, and reporting' },
    { name: 'Collection Agent', desc: 'Daily/weekly field collections, member cards, and receipt lookups' },
    { name: 'Cashier', desc: 'Cash transactions, weekly collections, payouts, and day closing' },
  ];

  for (const r of roles) {
    await pool
      .request()
      .input('name', sql.NVarChar(100), r.name)
      .input('desc', sql.NVarChar(255), r.desc)
      .query(`
        IF NOT EXISTS (SELECT 1 FROM dbo.SYS_Roles WHERE RoleName = @name)
          INSERT INTO dbo.SYS_Roles (RoleName, Description, IsActive)
          VALUES (@name, @desc, 1);
      `);
  }

  const rolesRes = await pool.request().query('SELECT RoleID, RoleName FROM dbo.SYS_Roles');
  const formsRes = await pool.request().query('SELECT FormID, FormCode FROM dbo.SYS_Forms');
  const roleMap = new Map(rolesRes.recordset.map((r) => [r.RoleName, r.RoleID]));

  // 3. Seed default role permissions if missing
  const managerDefaults = {
    DEEPAVALI_DASHBOARD: [1, 0, 0, 0, 1, 1],
    DEEPAVALI_PLANS: [1, 1, 1, 0, 1, 1],
    DEEPAVALI_MEMBERS: [1, 1, 1, 0, 1, 1],
    DEEPAVALI_COLLECTIONS: [1, 1, 1, 1, 1, 1],
    DEEPAVALI_LUCKY_DRAW: [1, 1, 1, 0, 1, 1],
    DEEPAVALI_SETTLEMENT: [1, 1, 0, 0, 1, 1],
    DEEPAVALI_REPORTS: [1, 0, 0, 0, 1, 1],
    ADMIN_AUDIT_LOGS: [1, 0, 0, 0, 0, 1],
  };
  const agentDefaults = {
    DEEPAVALI_DASHBOARD: [1, 0, 0, 0, 0, 1],
    DEEPAVALI_PLANS: [1, 0, 0, 0, 0, 1],
    DEEPAVALI_MEMBERS: [1, 1, 0, 0, 1, 1],
    DEEPAVALI_COLLECTIONS: [1, 1, 0, 0, 1, 1],
    DEEPAVALI_LUCKY_DRAW: [1, 0, 0, 0, 1, 1],
    DEEPAVALI_REPORTS: [1, 0, 0, 0, 1, 1],
  };

  for (const r of rolesRes.recordset) {
    for (const f of formsRes.recordset) {
      let flags = [0, 0, 0, 0, 0, 0, 0];
      if (r.RoleName === 'Super Admin') {
        flags = [1, 1, 1, 1, 1, 1, 1];
      } else if (r.RoleName === 'Branch Manager' && managerDefaults[f.FormCode]) {
        flags = [...managerDefaults[f.FormCode], 0];
      } else if ((r.RoleName === 'Collection Agent' || r.RoleName === 'Cashier') && agentDefaults[f.FormCode]) {
        flags = [...agentDefaults[f.FormCode], 0];
      }

      await pool
        .request()
        .input('roleId', sql.Int, r.RoleID)
        .input('formId', sql.Int, f.FormID)
        .input('v', sql.Bit, flags[0])
        .input('a', sql.Bit, flags[1])
        .input('e', sql.Bit, flags[2])
        .input('d', sql.Bit, flags[3])
        .input('p', sql.Bit, flags[4])
        .input('m', sql.Bit, flags[5])
        .input('o', sql.Bit, flags[6])
        .query(`
          IF NOT EXISTS (SELECT 1 FROM dbo.SYS_RolePermissions WHERE RoleID = @roleId AND FormID = @formId)
            INSERT INTO dbo.SYS_RolePermissions (RoleID, FormID, CanView, CanAdd, CanEdit, CanDelete, CanPrint, CanMenu, CanOther)
            VALUES (@roleId, @formId, @v, @a, @e, @d, @p, @m, @o);
        `);
    }
  }

  // 4. Always ensure primary 'admin' (admin/admin) exists, and seed manager/staff if table is fresh
  const adminCheck = await pool.request().query("SELECT UserID FROM dbo.SYS_Users WHERE LOWER(Username) = 'admin'");
  if (adminCheck.recordset.length === 0) {
    const adminHash = await bcrypt.hash('admin', 10);
    await pool
      .request()
      .input('username', sql.NVarChar(50), 'admin')
      .input('passwordHash', sql.NVarChar(255), adminHash)
      .input('fullName', sql.NVarChar(150), 'Arul Jothi (Admin)')
      .input('mobile', sql.NVarChar(20), '9876543210')
      .input('role', sql.NVarChar(30), 'ADMIN')
      .input('roleId', sql.Int, roleMap.get('Super Admin') || null)
      .query(`
        INSERT INTO dbo.SYS_Users (Username, PasswordHash, FullName, MobileNumber, Role, RoleID, Status)
        VALUES (@username, @passwordHash, @fullName, @mobile, @role, @roleId, 'ACTIVE');
      `);
    console.log('[MSSQL] Created Super Admin user (admin / admin)');
  }

  const userCntRes = await pool.request().query('SELECT COUNT(*) AS cnt FROM dbo.SYS_Users');
  if (userCntRes.recordset[0].cnt <= 1) {
    const seedUsers = [
      {
        username: 'manager',
        password: 'manager123',
        fullName: 'Karthik (Manager)',
        mobile: '9876543211',
        roleName: 'Branch Manager',
        roleCol: 'BRANCH MANAGER',
      },
      {
        username: 'staff',
        password: 'staff123',
        fullName: 'Senthil (Collection Staff)',
        mobile: '9876543212',
        roleName: 'Collection Agent',
        roleCol: 'COLLECTION AGENT',
      },
    ];

    for (const u of seedUsers) {
      const hash = await bcrypt.hash(u.password, 10);
      await pool
        .request()
        .input('username', sql.NVarChar(50), u.username)
        .input('passwordHash', sql.NVarChar(255), hash)
        .input('fullName', sql.NVarChar(150), u.fullName)
        .input('mobile', sql.NVarChar(20), u.mobile)
        .input('role', sql.NVarChar(30), u.roleCol)
        .input('roleId', sql.Int, roleMap.get(u.roleName) || null)
        .query(`
          IF NOT EXISTS (SELECT 1 FROM dbo.SYS_Users WHERE LOWER(Username) = @username)
            INSERT INTO dbo.SYS_Users (Username, PasswordHash, FullName, MobileNumber, Role, RoleID, Status)
            VALUES (@username, @passwordHash, @fullName, @mobile, @role, @roleId, 'ACTIVE');
        `);
    }
    console.log('[MSSQL] Seeded default SYS_Users (admin/admin, manager/manager123, staff/staff123)');
  }
}

async function initDatabase() {
  const pool = await getPool();
  await pool.request().batch(SCHEMA_SQL);
  await pool.request().query(`
    IF EXISTS (
      SELECT 1 FROM sys.columns
      WHERE object_id = OBJECT_ID('dbo.deepavali_collections')
        AND name = 'allocation_summary'
        AND max_length <> -1
    )
    ALTER TABLE dbo.deepavali_collections ALTER COLUMN allocation_summary NVARCHAR(MAX) NULL;
  `);
  await pool.request().batch(`
    IF COL_LENGTH('dbo.deepavali_plans', 'schedule_mode') IS NULL
      ALTER TABLE dbo.deepavali_plans ADD schedule_mode NVARCHAR(20) NOT NULL CONSTRAINT DF_plans_schedule_mode DEFAULT 'FIXED';
    IF COL_LENGTH('dbo.deepavali_plans', 'collection_weekday') IS NULL
      ALTER TABLE dbo.deepavali_plans ADD collection_weekday INT NOT NULL CONSTRAINT DF_plans_collection_weekday DEFAULT 0;
    IF COL_LENGTH('dbo.deepavali_week_slots', 'due_date') IS NULL
      ALTER TABLE dbo.deepavali_week_slots ADD due_date DATE NULL;
  `);
  await seedRbacAndUsers(pool);
  console.log(`[MSSQL] ${appConfig.mssql.database} RBAC + Deepavali Chit schema verified`);
}

module.exports = {
  initDatabase,
  SYSTEM_FORMS,
};
