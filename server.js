const express = require('express');
const crypto = require('crypto');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const { z } = require('zod');
const { Database } = require('./src/db');
const { Engine, money } = require('./src/engine');
const { DEMO_PASSWORD, createSession, getSession } = require('./src/demo');

const app = express();
const TICKER = 'GOOGLE';
let engine, db;
app.use(helmet());
app.use(express.static(path.join(__dirname, 'public')));
app.use(
  rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: 'draft-8', legacyHeaders: false })
);
app.use('/webhook/payment', express.raw({ type: '*/*', limit: '16kb' }));
app.use(express.json({ limit: '16kb' }));

const wrap = (fn) => (req, res, next) =>
  Promise.resolve()
    .then(() => fn(req, res))
    .catch(next);

function validate(schema, data) {
  const result = schema.safeParse(data);
  if (!result.success) throw Object.assign(new Error('Invalid input'), { status: 400 });
  return result.data;
}

function auth(req, res, next) {
  try {
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (!token) throw 0;
    const claims = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    if (claims.demo !== req.demoId) throw 0;
    req.userId = claims.sub;
    next();
  } catch {
    res.status(401).json({ error: 'Unauthorized' });
  }
}

function id(req) {
  const value = req.headers['idempotency-key'];
  if (value !== undefined && (typeof value !== 'string' || !/^[\w:-]{8,128}$/.test(value)))
    throw Object.assign(new Error('Invalid idempotency key'), { status: 400 });
  return value || crypto.randomUUID();
}

function active(req) {
  if (req?.demoEngine) return req.demoEngine;
  if (!engine?.ready || !db?.owned)
    throw Object.assign(new Error('Trading unavailable'), { status: 503 });
  return engine;
}

app.post('/demo/session', wrap(async (req, res) => {
  const input = validate(z.object({ password: z.string() }).strict(), req.body);
  if (input.password !== DEMO_PASSWORD)
    throw Object.assign(new Error('Invalid demo password'), { status: 401 });
  if (!process.env.JWT_SECRET)
    throw Object.assign(new Error('Trading unavailable'), { status: 503 });
  const session = createSession();
  res.set('Cache-Control', 'no-store').json({
    accounts: session.users.map((userId) => ({
      userId,
      token: jwt.sign({ demo: session.id }, process.env.JWT_SECRET, {
        subject: userId, expiresIn: '1h', algorithm: 'HS256',
      }),
    })),
  });
}));

// Reuse trading routes, selecting only the engine named by the signed demo JWT.
app.use((req, res, next) => {
  if (!req.path.startsWith('/demo/')) return next();
  try {
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    const claims = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    if (typeof claims.demo !== 'string') throw new Error('Invalid demo');
    const session = getSession(claims.demo);
    if (!session.users.includes(claims.sub)) throw new Error('Invalid demo account');
    const route = req.path.slice(5);
    if (!/^\/(order(?:\/[^/]+)?|balance\/[^/]+|depth|quote)$/.test(route))
      return res.status(404).json({ error: 'Demo route not found' });
    req.demoId = claims.demo;
    req.demoEngine = session.engine;
    req.url = req.url.slice(5);
    res.set('Cache-Control', 'no-store');
    next();
  } catch {
    res.status(401).json({ error: 'Demo expired or invalid. Connect again to start fresh.' });
  }
});

const credentials = z
  .object({ email: z.email().max(254), password: z.string().min(10).max(128) })
  .strict();
app.get('/health/live', (_, res) => res.json({ status: 'live' }));
app.get('/health/ready', (_, res) =>
  res.status(engine?.ready && db?.owned ? 200 : 503).json({ ready: !!(engine?.ready && db?.owned) })
);
app.post(
  '/auth/register',
  wrap(async (req, res) => {
    const c = validate(credentials, req.body);
    const userId = crypto.randomUUID();
    const hash = await bcrypt.hash(c.password, 12);
    try {
      await db.pool.query('INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3)', [
        userId,
        c.email.toLowerCase(),
        hash,
      ]);
    } catch (e) {
      if (e.code === '23505')
        throw Object.assign(new Error('Email already registered'), { status: 409 });
      throw e;
    }
    res.status(201).json({ userId });
  })
);
app.post(
  '/auth/login',
  wrap(async (req, res) => {
    const c = validate(credentials, req.body);
    const rows = await db.pool.query('SELECT id,password_hash FROM users WHERE email=$1', [
      c.email.toLowerCase(),
    ]);
    if (!rows.rowCount || !(await bcrypt.compare(c.password, rows.rows[0].password_hash)))
      throw Object.assign(new Error('Invalid credentials'), { status: 401 });
    res.json({
      token: jwt.sign({}, process.env.JWT_SECRET, {
        subject: rows.rows[0].id,
        expiresIn: '1h',
        algorithm: 'HS256',
      }),
    });
  })
);

const orderSchema = z
  .object({
    side: z.enum(['bid', 'ask']),
    price: z.number().positive(),
    quantity: z.number().int().positive().max(1_000_000),
  })
  .strict();
app.post(
  '/order',
  auth,
  wrap(async (req, res) => {
    const data = validate(orderSchema, req.body);
    money(data.price);
    res.json(await active(req).place(req.userId, data, 'order:' + req.userId + ':' + id(req)));
  })
);
app.delete(
  '/order/:orderId',
  auth,
  wrap(async (req, res) => {
    validate(z.uuid(), req.params.orderId);
    res.json(
      await active(req).cancel(req.userId, req.params.orderId, 'cancel:' + req.userId + ':' + id(req))
    );
  })
);
app.get(
  '/order/:orderId',
  auth,
  wrap(async (req, res) => {
    const o = active(req).orders.get(req.params.orderId);
    if (!o) throw Object.assign(new Error('Order not found'), { status: 404 });
    if (o.userId !== req.userId) throw Object.assign(new Error('Forbidden'), { status: 403 });
    res.json(o);
  })
);
app.get(
  '/balance/:userId',
  auth,
  wrap(async (req, res) => {
    if (req.params.userId !== req.userId)
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    const b = active(req).balance(req.userId);
    res.json({
      balances: { USD: b.usdAvailable / 100, GOOGLE: b.sharesAvailable },
      available: { USD: b.usdAvailable / 100, GOOGLE: b.sharesAvailable },
      reserved: { USD: b.usdReserved / 100, GOOGLE: b.sharesReserved },
      cents: { available: b.usdAvailable, reserved: b.usdReserved },
    });
  })
);

app.get(
  '/depth',
  wrap(async (req, res) => res.json(active(req).book.depth()))
);
app.post(
  '/quote',
  wrap(async (req, res) => {
    const q = validate(
      z
        .object({
          side: z.enum(['bid', 'ask']),
          quantity: z.number().int().positive().max(1_000_000),
        })
        .strict(),
      req.body
    );
    const value = active(req).book.quote(q.side, q.quantity);
    res.json({ ...value, quote: Number(value.estimatedValueCents) / 100 });
  })
);

app.post(
  '/webhook/payment',
  wrap(async (req, res) => {
    const ts = req.headers['x-timestamp'],
      sig = req.headers['x-signature'];
    const time = Number(ts);
    if (!Number.isSafeInteger(time) || Math.abs(Date.now() - time) > 300_000)
      throw Object.assign(new Error('Stale timestamp'), { status: 400 });
    const raw = req.body;
    if (!Buffer.isBuffer(raw)) throw Object.assign(new Error('Invalid body'), { status: 400 });
    const expected = crypto
      .createHmac('sha256', process.env.WEBHOOK_SECRET)
      .update(Buffer.concat([Buffer.from(ts + '.'), raw]))
      .digest();
    const supplied =
      typeof sig === 'string' && /^[a-fA-F0-9]{64}$/.test(sig)
        ? Buffer.from(sig, 'hex')
        : Buffer.alloc(0);
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected))
      throw Object.assign(new Error('Bad signature'), { status: 401 });
    let payload;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      throw Object.assign(new Error('Invalid JSON'), { status: 400 });
    }
    const p = validate(
      z
        .object({
          id: z.string().min(1).max(128),
          type: z.literal('payment.succeeded'),
          data: z.object({ userId: z.uuid(), amount: z.number().positive() }).strict(),
        })
        .strict(),
      payload
    );
    const cents = money(p.data.amount);
    const user = await db.pool.query('SELECT 1 FROM users WHERE id=$1', [p.data.userId]);
    if (!user.rowCount) throw Object.assign(new Error('User not found'), { status: 404 });
    await active(req).payment(p.id, p.data.userId, cents);
    res.json({ ok: true });
  })
);

app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && 'body' in err)
    return res.status(400).json({ error: 'Invalid JSON' });
  const status = err.status || 500;
  if (status === 500) console.error('Request failed:', err.message);
  res.status(status).json({ error: status === 500 ? 'Internal error' : err.message });
});

async function start(env = process.env) {
  for (const key of ['DATABASE_URL', 'DIRECT_DATABASE_URL', 'JWT_SECRET', 'WEBHOOK_SECRET'])
    if (!env[key]) throw new Error(`Missing ${key}`);
  const resetDemo = env.DEMO_RESET_ON_START === 'true';
  if (resetDemo && env.NODE_ENV === 'production')
    throw new Error('Demo reset is disabled in production');
  if (resetDemo && (!env.SEED_PASSWORD || env.SEED_PASSWORD.length < 10))
    throw new Error('Demo reset requires SEED_PASSWORD (10+ characters)');
  db = new Database(env);
  try {
    await db.start();
    if (resetDemo) await db.resetDemo();
    engine = new Engine(db);
    await engine.recover();
    if (resetDemo) {
      for (const email of ['demo1@example.test', 'demo2@example.test']) {
        const hash = await bcrypt.hash(env.SEED_PASSWORD, 12);
        const result = await db.pool.query(
          'INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3) ON CONFLICT(email) DO UPDATE SET password_hash=EXCLUDED.password_hash RETURNING id',
          [crypto.randomUUID(), email, hash]
        );
        await engine.funding(result.rows[0].id, 5_000_000, 'seed:' + email, 10);
      }
      await engine.project();
    }
    return { app, engine, db };
  } catch (e) {
    await db.close().catch(() => {});
    throw e;
  }
}

async function stop() {
  if (engine) {
    engine.ready = false;
    await engine.tail;
    while (engine.projecting) await new Promise((resolve) => setTimeout(resolve, 10));
    await engine.project();
  }
  if (db) await db.close();
}
if (require.main === module) {
  start()
    .then(() => {
      const server = app.listen(Number(process.env.PORT || 10000), '0.0.0.0', () =>
        console.log('Trading API ready')
      );
      const shutdown = () => {
        server.close(() => stop().then(() => process.exit(0)));
      };
      process.on('SIGTERM', shutdown);
      process.on('SIGINT', shutdown);
    })
    .catch((e) => {
      console.error('Startup failed:', e.message);
      process.exitCode = 1;
    });
}

module.exports = { app, start, stop, TICKER };
