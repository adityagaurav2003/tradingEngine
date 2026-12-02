const { Pool, Client } = require('pg');
const fs = require('fs');
const path = require('path');
const LOCK_KEY = 872341091;

function config(url) {
  const parsed = new URL(url);
  const secure = parsed.searchParams.get('sslmode') === 'require';
  parsed.searchParams.delete('sslmode');
  return {
    connectionString: parsed.toString(),
    ssl: secure ? { rejectUnauthorized: true } : undefined,
    connectionTimeoutMillis: 5000,
  };
}

class Database {
  constructor(env = process.env) {
    this.pool = new Pool({ ...config(env.DATABASE_URL), max: Number(env.DB_POOL_SIZE || 4) });
    this.direct = new Client(config(env.DIRECT_DATABASE_URL || env.DATABASE_URL));
    this.owned = false;
    this.direct.on('error', () => {
      this.owned = false;
    });
    this.direct.on('end', () => {
      this.owned = false;
    });
  }

  async start() {
    await this.direct.connect();
    const lock = await this.direct.query('SELECT pg_try_advisory_lock($1) AS owned', [LOCK_KEY]);
    if (!lock.rows[0].owned) throw new Error('Trading engine ownership unavailable');
    this.owned = true;
    await this.direct.query(fs.readFileSync(path.join(__dirname, '..', 'migration.sql'), 'utf8'));
  }

  async close() {
    this.owned = false;
    try {
      await this.direct.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
    } catch {}
    await this.direct.end();
    await this.pool.end();
  }
}
module.exports = { Database };
