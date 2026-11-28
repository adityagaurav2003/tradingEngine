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

  async resetDemo() {
    if (!this.owned) throw new Error('Trading engine ownership lost');
    await this.direct.query('BEGIN');
    try {
      // Local interview mode starts with empty trading history, while keeping user IDs stable.
      await this.direct.query(
        'TRUNCATE payment_events, trades, orders, balances, snapshots, events RESTART IDENTITY'
      );
      await this.direct.query('UPDATE projection_cursor SET sequence=0 WHERE id=1');
      await this.direct.query('COMMIT');
    } catch (error) {
      await this.direct.query('ROLLBACK').catch(() => {
        this.owned = false;
      });
      throw error;
    }
  }

  async resetDemo() {
    if (!this.owned) throw new Error('Trading engine ownership lost');
    await this.direct.query('BEGIN');
    try {
      // Local interview mode starts with empty trading history, while keeping user IDs stable.
      await this.direct.query(
        'TRUNCATE payment_events, trades, orders, balances, snapshots, events RESTART IDENTITY'
      );
      await this.direct.query('UPDATE projection_cursor SET sequence=0 WHERE id=1');
      await this.direct.query('COMMIT');
    } catch (error) {
      await this.direct.query('ROLLBACK').catch(() => {
        this.owned = false;
      });
      throw error;
    }
  }

  async append(commandId, kind, data) {
    if (!this.owned) throw new Error('Trading engine ownership lost');
    // The advisory lock and journal write use this same direct session.
    await this.direct.query('BEGIN');
    let commitAttempted = false;
    try {
      const existing = await this.direct.query(
        'SELECT sequence, data FROM events WHERE command_id=$1',
        [commandId]
      );
      if (existing.rowCount) {
        commitAttempted = true;
        await this.direct.query('COMMIT');
        return { duplicate: true, row: existing.rows[0] };
      }
      const result = await this.direct.query(
        'INSERT INTO events(command_id,kind,data) VALUES($1,$2,$3) RETURNING sequence,data',
        [commandId, kind, data]
      );
      commitAttempted = true;
      await this.direct.query('COMMIT');
      return { duplicate: false, row: result.rows[0] };
    } catch (e) {
      if (commitAttempted) e.uncertain = true;
      try {
        await this.direct.query('ROLLBACK');
      } catch {
        this.owned = false;
      }
      throw e;
    }
  }

  async eventsAfter(sequence) {
    return (
      await this.direct.query(
        'SELECT sequence,kind,data FROM events WHERE sequence>$1 ORDER BY sequence',
        [sequence]
      )
    ).rows;
  }

  async snapshot() {
    return (
      await this.direct.query('SELECT sequence,state FROM snapshots ORDER BY sequence DESC LIMIT 1')
    ).rows[0];
  }

  async saveSnapshot(sequence, state) {
    await this.direct.query(
      'INSERT INTO snapshots(sequence,state) VALUES($1,$2) ON CONFLICT DO NOTHING',
      [sequence, state]
    );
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
