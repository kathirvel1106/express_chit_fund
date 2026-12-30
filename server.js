const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const appConfig = require('./config/appConfig');
const { initDatabase } = require('./db/schema');
const { auditLogger } = require('./middleware/auditLogger');
const authRoutes = require('./routes/authRoutes');
const roleRoutes = require('./routes/roleRoutes');
const roleSettingsRoutes = require('./routes/roleSettingsRoutes');
const userMasterRoutes = require('./routes/userMasterRoutes');
const auditRoutes = require('./routes/auditRoutes');
const deepavaliRoutes = require('./routes/deepavaliRoutes');

const app = express();

app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || appConfig.cors.allowedOrigins.includes(origin)) {
        return cb(null, true);
      }
      const corsErr = new Error(`Origin ${origin} is not allowed by CORS`);
      corsErr.status = 403;
      return cb(corsErr, false);
    },
    credentials: true,
  })
);
app.use(express.json({ limit: '2mb' }));

// Global audit trail middleware (logs all mutating POST/PUT/PATCH/DELETE + logins into SYS_AuditLogs)
app.use(auditLogger);

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'Deepavali Chit API',
    database: appConfig.mssql.database,
    user: appConfig.mssql.user,
    timestamp: new Date().toISOString(),
  });
});

app.use('/api/auth', authRoutes);
app.use('/api/roles', roleRoutes);
app.use('/api/role-settings', roleSettingsRoutes);
app.use('/api/users', userMasterRoutes);
app.use('/api/audit-logs', auditRoutes);
app.use('/api/deepavali', deepavaliRoutes);

const distPath = path.join(__dirname, '..', 'frontend', 'dist');
if (fs.existsSync(distPath)) {
  app.use(express.static(distPath));
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api')) return next();
    res.sendFile(path.join(distPath, 'index.html'));
  });
}

app.use((err, req, res, next) => {
  console.error('[API Error]', err);
  res.status(err.status || 500).json({
    error: err.message || 'Internal Server Error',
  });
});

process.on('unhandledRejection', (reason) => {
  console.error('[Unhandled Rejection]', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Uncaught Exception]', err);
});

initDatabase()
  .then(() => {
    const srv = app.listen(appConfig.server.port, appConfig.server.host, () => {
      console.log(`[Express] Server listening on http://localhost:${appConfig.server.port}`);
    });
    srv.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        console.error(`[Express] Port ${appConfig.server.port} is already in use by another process. Stop the other server first.`);
      } else {
        console.error('[Express Server Error]', err);
      }
      process.exit(1);
    });
  })
  .catch((err) => {
    console.error('[Startup Failed] Could not initialize MSSQL database:', err);
    process.exit(1);
  });
