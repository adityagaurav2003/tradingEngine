const crypto = require('crypto');
const { Engine } = require('./engine');

// Public demo credentials are deliberately separate from seeded account credentials.
const DEMO_PASSWORD = 'TryTrading123!';
const sessions = new Map();
const TTL = 60 * 60 * 1000;

class DemoEngine extends Engine {
  constructor() {
    const events = new Map();
    let sequence = 0;
    super({
      owned: true,
      direct: { query: async (_sql, [key]) => {
        const row = events.get(key);
        return { rowCount: row ? 1 : 0, rows: row ? [{ data: row.data }] : [] };
      } },
      append: async (key, _kind, data) => {
        if (events.has(key)) return { duplicate: true, row: events.get(key) };
        if (events.size >= 2000)
          throw Object.assign(new Error('Demo limit reached. Reload to start fresh.'), { status: 429 });
        const row = { sequence: ++sequence, data };
        events.set(key, row);
        return { duplicate: false, row };
      },
      saveSnapshot: async () => {},
    });
    this.ready = true;
  }
  async project() {} // Temporary demos never write to PostgreSQL.
}

function createSession() {
  for (const [id, session] of sessions)
    if (session.expires <= Date.now()) sessions.delete(id);
  if (sessions.size >= 100)
    throw Object.assign(new Error('Demo busy. Please try again later.'), { status: 503 });
  const id = crypto.randomUUID();
  const engine = new DemoEngine();
  const users = [crypto.randomUUID(), crypto.randomUUID()];
  for (const userId of users)
    engine.balances.set(userId, {
      usdAvailable: 5_000_000, usdReserved: 0, sharesAvailable: 10, sharesReserved: 0,
    });
  const session = { engine, users, expires: Date.now() + TTL };
  sessions.set(id, session);
  return { id, ...session };
}

function getSession(id) {
  const session = sessions.get(id);
  if (!session || session.expires <= Date.now()) {
    sessions.delete(id);
    throw Object.assign(new Error('Demo expired. Reload to start fresh.'), { status: 401 });
  }
  return session;
}

const cleanup = setInterval(() => {
  for (const [id, session] of sessions)
    if (session.expires <= Date.now()) sessions.delete(id);
}, 60_000);
cleanup.unref();

module.exports = { DEMO_PASSWORD, createSession, getSession };
