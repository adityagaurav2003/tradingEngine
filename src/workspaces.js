const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { Engine } = require('./engine');

class WorkspaceEngine extends Engine {
  async project() {} // Orders, trades and balances are persisted in workspace_events.
}

class Workspaces {
  constructor(db) {
    this.db = db;
    this.engines = new Map();
    this.loading = new Map();
  }

  async connect(username, password) {
    const existing = await this.db.pool.query('SELECT * FROM workspaces WHERE username=$1', [username]);
    let row = existing.rows[0];
    let created = false;
    if (!row) {
      const hash = await bcrypt.hash(password, 12);
      const client = await this.db.pool.connect();
      try {
        await client.query('BEGIN');
        const result = await client.query(
          'INSERT INTO workspaces(id,username,password_hash,buyer_id,seller_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT(username) DO NOTHING RETURNING *',
          [crypto.randomUUID(), username, hash, crypto.randomUUID(), crypto.randomUUID()]
        );
        row = result.rows[0];
        if (row) {
          created = true;
          const balances = Object.fromEntries([row.buyer_id, row.seller_id].map((id) => [id, {
            usdAvailable: 5_000_000, usdReserved: 0, sharesAvailable: 10, sharesReserved: 0,
          }]));
          await client.query(
            'INSERT INTO workspace_events(workspace_id,command_id,kind,data) VALUES($1,$2,$3,$4)',
            [row.id, 'initial-funding', 'funding', { balances, response: { ok: true } }]
          );
        } else {
          row = (await client.query('SELECT * FROM workspaces WHERE username=$1', [username])).rows[0];
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    }
    if (!row || !(await bcrypt.compare(password, row.password_hash)))
      throw Object.assign(new Error('Incorrect username or password'), { status: 401 });
    return { row, created };
  }

  async engine(id) {
    if (this.engines.has(id)) {
      const engine = this.engines.get(id);
      engine.inUse++;
      return engine;
    }
    if (this.loading.has(id)) {
      const engine = await this.loading.get(id);
      engine.inUse++;
      return engine;
    }
    // Bound memory; an evicted market is restored from PostgreSQL on its next request.
    if (this.engines.size + this.loading.size >= 100) {
      const idle = [...this.engines].find(([, engine]) => engine.pending === 0 && engine.inUse === 0);
      if (!idle) throw Object.assign(new Error('Trading busy. Try again shortly.'), { status: 503 });
      this.engines.delete(idle[0]);
    }
    const db = this.db;
    const load = (async () => {
      const prior = async (key) => db.pool.query(
        'SELECT data FROM workspace_events WHERE workspace_id=$1 AND command_id=$2', [id, key]
      );
      const adapter = {
        get owned() { return db.owned; },
        direct: { query: (_sql, [key]) => prior(key) },
        append: async (key, kind, data) => {
          if (!db.owned) throw Object.assign(new Error('Trading unavailable'), { status: 503 });
          let result;
          try {
            result = await db.direct.query(
              'INSERT INTO workspace_events(workspace_id,command_id,kind,data) VALUES($1,$2,$3,$4) ON CONFLICT(workspace_id,command_id) DO NOTHING RETURNING sequence,data',
              [id, key, kind, data]
            );
          } catch (error) {
            // A lost autocommit response requires replay before further trading.
            error.uncertain = true;
            throw error;
          }
          if (result.rowCount) return { duplicate: false, row: result.rows[0] };
          const previous = await db.pool.query(
            'SELECT sequence,data FROM workspace_events WHERE workspace_id=$1 AND command_id=$2', [id, key]
          );
          return { duplicate: true, row: previous.rows[0] };
        },
        snapshot: async () => {
          const result = await db.pool.query(
            'SELECT snapshot_sequence AS sequence,snapshot_state AS state FROM workspaces WHERE id=$1 AND snapshot_state IS NOT NULL', [id]
          );
          return result.rows[0];
        },
        eventsAfter: async (sequence) => (await db.pool.query(
          'SELECT sequence,data FROM workspace_events WHERE workspace_id=$1 AND sequence>$2 ORDER BY sequence', [id, sequence]
        )).rows,
        saveSnapshot: async (sequence, state) => db.pool.query(
          'UPDATE workspaces SET snapshot_sequence=$2,snapshot_state=$3 WHERE id=$1 AND snapshot_sequence<$2', [id, sequence, state]
        ),
      };
      const engine = new WorkspaceEngine(adapter);
      await engine.recover();
      engine.inUse = 1;
      this.engines.set(id, engine);
      return engine;
    })();
    this.loading.set(id, load);
    try { return await load; } finally { this.loading.delete(id); }
  }

  async close() {
    await Promise.all([...this.loading.values()]);
    await Promise.all([...this.engines.values()].map(async (engine) => {
      engine.ready = false;
      await engine.tail;
    }));
    this.engines.clear();
  }
}
module.exports = { Workspaces };
