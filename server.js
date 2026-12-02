const express = require('express');
const crypto = require('crypto');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const { z } = require('zod');
const { Database } = require('./src/db');
const { money } = require('./src/engine');
const { Workspaces } = require('./src/workspaces');
const { CommandQueue } = require('./src/queue');

const app = express();
const TICKER = 'GOOGLE';
let writer, db, workspaces;
app.use(helmet());
app.use(express.static(path.join(__dirname, 'public')));
app.use(
  rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: 'draft-8', legacyHeaders: false })
);
app.use('/webhook/payment', express.raw({ type: '*/*', limit: '16kb' }));
app.use(express.json({ limit: '16kb' }));

const wrap = (fn) => (req, res, next) =>
  Promise.resolve()
    .then(() => fn(req, res, next))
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
    if (!req.workspaceEngine || claims.workspace !== req.workspaceId) throw 0;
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
  if (!writer?.ready || !db?.owned)
    throw Object.assign(new Error('Trading unavailable'), { status: 503 });
  return req?.workspaceEngine || writer;
}

function command(_req, work) {
  return active().queue(work);
}

const usernameSchema = z.string().trim().min(3).max(32).regex(/^[a-zA-Z0-9_-]+$/).transform((v) => v.toLowerCase());
const passwordSchema = z.string().min(10).max(128);
const loginLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false });

app.post('/workspace/connect', loginLimiter, wrap(async (req, res) => {
  active();
  const input = validate(z.object({ username: usernameSchema, password: passwordSchema }).strict(), req.body);
  const { row, created } = await workspaces.connect(input.username, input.password);
  res.set('Cache-Control', 'no-store').json({
    username: row.username,
    created,
    accounts: [row.buyer_id, row.seller_id].map((userId) => ({
      userId,
      token: jwt.sign({ workspace: row.id, version: row.auth_version }, process.env.JWT_SECRET, {
        subject: userId, expiresIn: '1h', algorithm: 'HS256',
      }),
    })),
  });
}));

// Deliberately simple recovery for simulated demo accounts: username + new password.
app.post('/workspace/password', loginLimiter, wrap(async (req, res) => {
  active();
  const input = validate(z.object({
    username: usernameSchema, newPassword: passwordSchema,
  }).strict(), req.body);
  const hash = await bcrypt.hash(input.newPassword, 12);
  const updated = await db.pool.query(
    'UPDATE workspaces SET password_hash=$2,auth_version=auth_version+1 WHERE username=$1',
    [input.username, hash]
  );
  if (!updated.rowCount)
    throw Object.assign(new Error('Username not found'), { status: 404 });
  res.set('Cache-Control', 'no-store').json({ ok: true });
}));

// A signed token selects a saved workspace. Its accounts never cross other markets.
app.use(wrap(async (req, res, next) => {
  if (!req.path.startsWith('/workspace/')) return next();
  let claims;
  try {
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    claims = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    if (typeof claims.workspace !== 'string') throw new Error('Invalid token');
    validate(z.uuid(), claims.workspace);
  } catch {
    return res.status(401).json({ error: 'Please connect again. Your login is invalid or expired.' });
  }
  active();
  const result = await db.pool.query(
    'SELECT buyer_id,seller_id,auth_version FROM workspaces WHERE id=$1', [claims.workspace]
  );
  const row = result.rows[0];
  if (!row || row.auth_version !== claims.version || ![row.buyer_id, row.seller_id].includes(claims.sub))
    return res.status(401).json({ error: 'Please connect again. Your login is invalid or expired.' });
  const route = req.path.slice('/workspace'.length);
  if (!/^\/(orders|order(?:\/[^/]+)?|balance\/[^/]+|depth|quote|deposit)$/.test(route))
    return res.status(404).json({ error: 'Workspace route not found' });
  req.workspaceId = claims.workspace;
  req.workspaceEngine = await workspaces.engine(claims.workspace);
  let released = false;
  const release = () => {
    if (!released) { released = true; req.workspaceEngine.inUse--; }
  };
  res.once('finish', release);
  res.once('close', release);
  res.set('Cache-Control', 'no-store');
  next();
}));

app.get('/health/live', (_, res) => res.json({ status: 'live' }));
app.get('/health/ready', (_, res) =>
  res.status(writer?.ready && db?.owned ? 200 : 503).json({ ready: !!(writer?.ready && db?.owned) })
);

const orderSchema = z
  .object({
    side: z.enum(['bid', 'ask']),
    price: z.number().positive(),
    quantity: z.number().int().positive().max(1_000_000),
  })
  .strict();
app.post(
  '/workspace/order',
  auth,
  wrap(async (req, res) => {
    const data = validate(orderSchema, req.body);
    money(data.price);
    const key = 'order:' + req.userId + ':' + id(req);
    res.json(await command(req, () => active(req).place(req.userId, data, key)));
  })
);
app.delete(
  '/workspace/order/:orderId',
  auth,
  wrap(async (req, res) => {
    validate(z.uuid(), req.params.orderId);
    res.json(
      await command(req, () => active(req).cancel(req.userId, req.params.orderId, 'cancel:' + req.userId + ':' + id(req)))
    );
  })
);
app.get('/workspace/orders', auth, wrap(async (req, res) => {
  res.json([...active(req).orders.values()]
    .filter((order) => order.userId === req.userId)
    .sort((a, b) => a.acceptanceSequence - b.acceptanceSequence));
}));
app.get(
  '/workspace/order/:orderId',
  auth,
  wrap(async (req, res) => {
    const o = active(req).orders.get(req.params.orderId);
    if (!o) throw Object.assign(new Error('Order not found'), { status: 404 });
    if (o.userId !== req.userId) throw Object.assign(new Error('Forbidden'), { status: 403 });
    res.json(o);
  })
);
app.get(
  '/workspace/balance/:userId',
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
  '/workspace/depth',
  wrap(async (req, res) => res.json(active(req).book.depth()))
);
app.post(
  '/workspace/quote',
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

function paymentPayload(req) {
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
    return payload;
}

app.post('/workspace/deposit', auth, wrap(async (req, res) => {
  if (!req.workspaceId) throw Object.assign(new Error('Workspace account required'), { status: 403 });
  const input = validate(z.object({ amount: z.number().positive().max(100000) }).strict(), req.body);
  money(input.amount);
  const paymentId = 'deposit:' + crypto.createHash('sha256')
    .update(req.workspaceId + ':' + req.userId + ':' + id(req)).digest('hex');
  const raw = JSON.stringify({
    id: paymentId, type: 'payment.succeeded',
    data: { workspaceId: req.workspaceId, userId: req.userId, amount: input.amount },
  });
  const timestamp = String(Date.now());
  const signature = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET)
    .update(timestamp + '.' + raw).digest('hex');
  // Deliver an actual HTTP webhook locally. Never derive its destination from a client header.
  const delivery = await fetch(`http://127.0.0.1:${req.socket.localPort}/webhook/payment/workspace`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-timestamp': timestamp, 'x-signature': signature },
    body: raw, signal: AbortSignal.timeout(10000),
  });
  const receipt = await delivery.json();
  if (!delivery.ok)
    throw Object.assign(new Error(receipt.error || 'Deposit delivery failed. Retry the deposit.'), { status: delivery.status });
  res.json({ ...receipt, paymentId });
}));

app.post('/webhook/payment/workspace', wrap(async (req, res) => {
  active();
  const p = validate(z.object({
    id: z.string().min(1).max(128), type: z.literal('payment.succeeded'),
    data: z.object({ workspaceId: z.uuid(), userId: z.uuid(), amount: z.number().positive().max(100000) }).strict(),
  }).strict(), paymentPayload(req));
  const cents = money(p.data.amount);
  const found = await db.pool.query('SELECT buyer_id,seller_id FROM workspaces WHERE id=$1', [p.data.workspaceId]);
  if (!found.rows[0] || ![found.rows[0].buyer_id, found.rows[0].seller_id].includes(p.data.userId))
    throw Object.assign(new Error('Workspace account not found'), { status: 404 });
  const market = await workspaces.engine(p.data.workspaceId);
  try {
    const receipt = await writer.queue(() => market.payment(p.id, p.data.userId, cents));
    res.json(receipt);
  } finally { market.inUse--; }
}));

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
  db = new Database(env);
  try {
    await db.start();
    writer = new CommandQueue(db);
    writer.ready = true;
    workspaces = new Workspaces(db);
    return { app, db, workspaces, writer };
  } catch (e) {
    await db.close().catch(() => {});
    throw e;
  }
}

async function stop() {
  if (writer) { writer.ready = false; await writer.tail; }
  if (workspaces) await workspaces.close();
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
