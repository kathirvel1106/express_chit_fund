const sql = require('mssql');
const os = require('os');
const { execSync } = require('child_process');
const appConfig = require('../config/appConfig');

let poolPromise = null;

function isLocalHost(host) {
  const h = String(host || '').toLowerCase().trim();
  return (
    h === 'localhost' ||
    h === '127.0.0.1' ||
    h === '.' ||
    h === '(local)' ||
    h === os.hostname().toLowerCase()
  );
}

function discoverDynamicSqlPort(instanceName) {
  if (process.platform !== 'win32' || !instanceName) return null;
  try {
    const psCmd = `powershell -NoProfile -Command "$p = Get-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Microsoft SQL Server\\MSSQL*.${instanceName}\\MSSQLServer\\SuperSocketNetLib\\Tcp\\IPAll' -ErrorAction SilentlyContinue | Select-Object -First 1; if ($p.TcpPort) { $p.TcpPort } elseif ($p.TcpDynamicPorts) { $p.TcpDynamicPorts }"`;
    const out = execSync(psCmd, { encoding: 'utf8', timeout: 4000 }).trim();
    const parsed = parseInt(out, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

async function createPool() {
  const cfg = {
    server: appConfig.mssql.server,
    port: appConfig.mssql.port,
    database: appConfig.mssql.database,
    user: appConfig.mssql.user,
    password: appConfig.mssql.password,
    options: { ...appConfig.mssql.options },
    pool: { ...appConfig.mssql.pool },
  };

  try {
    const pool = await new sql.ConnectionPool(cfg).connect();
    pool.on('error', (poolErr) => {
      console.error('[MSSQL Pool Error]', poolErr.message);
      poolPromise = null;
    });
    console.log(`[MSSQL] Connected to ${cfg.server}:${cfg.port}/${cfg.database} as ${cfg.user}`);
    return pool;
  } catch (err) {
    if (isLocalHost(cfg.server)) {
      const livePort = discoverDynamicSqlPort(appConfig.mssql.instanceName);
      if (livePort && livePort !== cfg.port) {
        cfg.port = livePort;
        const pool = await new sql.ConnectionPool(cfg).connect();
        pool.on('error', (poolErr) => {
          console.error('[MSSQL Pool Error]', poolErr.message);
          poolPromise = null;
        });
        console.log(`[MSSQL] Connected via discovered port ${cfg.server}:${cfg.port}/${cfg.database} as ${cfg.user}`);
        return pool;
      }
    }
    throw err;
  }
}

async function getPool() {
  if (!poolPromise) {
    poolPromise = createPool().catch((err) => {
      poolPromise = null;
      throw err;
    });
  }
  return poolPromise;
}

module.exports = {
  sql,
  getPool,
};
