const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

const rawDbServer = (process.env.DB_SERVER || 'Z14-55N\\SQLEXPRESS01').trim();
const [parsedServer, parsedInstance] = rawDbServer.includes('\\')
  ? rawDbServer.split('\\')
  : [rawDbServer, null];

module.exports = {
  server: {
    port: parseInt(process.env.PORT || '5000', 10),
    host: process.env.HOST || '0.0.0.0',
  },
  mssql: {
    server: (parsedServer || 'Z14-55N').trim(),
    port: parseInt((process.env.DB_PORT || '1433').trim(), 10),
    instanceName: (parsedInstance || process.env.DB_INSTANCE || '').trim(),
    database: (process.env.DB_NAME || 'AS_CHIT_FUND').trim(),
    user: (process.env.DB_USER || 'sa').trim(),
    password: (process.env.DB_PASSWORD || 'lamak').trim(),
    options: {
      encrypt: false,
      trustServerCertificate: true,
      enableArithAbort: true,
    },
    pool: {
      max: 10,
      min: 0,
      idleTimeoutMillis: 30000,
    },
  },
  cors: {
    allowedOrigins: (process.env.CORS_ORIGINS || 'http://localhost:5173,http://localhost:5000')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  },
  auth: {
    jwtSecret: process.env.JWT_SECRET || 'ArulJothi_DeepavaliChit_LocalSecret_2026',
    tokenExpiry: process.env.JWT_EXPIRY || '12h',
  },
  shop: {
    name: 'Arul Jothi Textiles & Chit Fund',
    tamilTitle: 'தீபாவளி சீட்டு',
    address: 'Main Bazaar Road, Tamil Nadu',
    phone: '9876543210',
  },
};
