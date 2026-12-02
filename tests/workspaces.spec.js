const request = require('supertest');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { app, start, stop } = require('../server');
const TEST_URL = process.env.TEST_DATABASE_URL;
const describeDb = TEST_URL ? describe : describe.skip;
const password = 'correct-horse-battery';
const connect = (username, pass = password) => request(app).post('/workspace/connect').send({ username, password: pass });
const call = (u, method, route) => request(app)[method]('/workspace' + route).set('Authorization', 'Bearer ' + u.token);

test('workspace trading requires a valid JWT', async () => {
  expect((await request(app).get('/workspace/depth')).status).toBe(401);
});

describeDb('PostgreSQL saved workspaces', () => {
  let db, workspaces, writer;
  beforeAll(async () => {
    const target = new URL(TEST_URL);
    if (!/(_test|test_)/.test(target.pathname) || !['localhost', '127.0.0.1'].includes(target.hostname))
      throw new Error('An isolated local test database is required');
    process.env.DATABASE_URL = TEST_URL;
    process.env.DIRECT_DATABASE_URL = TEST_URL;
    process.env.JWT_SECRET = 'workspace-test-secret';
    process.env.WEBHOOK_SECRET = 'workspace-webhook-secret';
    ({ db, workspaces, writer } = await start());
  });
  afterAll(async () => { await stop(); });

  test('creates, restores, isolates, trades and changes passwords without losing data', async () => {
    const username = 'user_' + crypto.randomBytes(6).toString('hex');
    const result = await connect(username);
    expect(result.status).toBe(200);
    expect(result.body.created).toBe(true);
    const [buyer, seller] = result.body.accounts;
    const other = (await connect('other_' + crypto.randomBytes(6).toString('hex'))).body.accounts;
    const balance = async (user) => (await call(user, 'get', '/balance/' + user.userId)).body;
    expect((await balance(buyer)).available).toEqual({ USD: 50000, GOOGLE: 10 });
    expect((await connect(username, 'wrong-password')).status).toBe(401);
    expect((await connect(username.toUpperCase())).body.created).toBe(false);
    const ask = await call(seller, 'post', '/order').send({ side: 'ask', price: 100, quantity: 3 });
    expect(ask.status).toBe(200);
    const key = crypto.randomUUID();
    const buy = () => call(buyer, 'post', '/order').set('Idempotency-Key', key).send({ side: 'bid', price: 105, quantity: 1 });
    expect((await buy()).body.filledQuantity).toBe(1);
    expect((await buy()).body.duplicate).toBe(true);
    expect((await balance(buyer)).available).toEqual({ USD: 49900, GOOGLE: 11 });
    expect((await balance(other[0])).available).toEqual({ USD: 50000, GOOGLE: 10 });
    expect((await call(other[0], 'get', '/depth')).body.asks).toEqual([]);
    expect((await call(other[0], 'get', '/order/' + ask.body.orderId)).status).toBe(404);
    expect((await call(buyer, 'get', '/balance/' + seller.userId)).status).toBe(403);
    expect((await request(app).get('/balance/' + buyer.userId).set('Authorization', 'Bearer ' + buyer.token)).status).toBe(404);
    const expired = jwt.sign({ workspace: jwt.decode(buyer.token).workspace, version: 0 }, process.env.JWT_SECRET,
      { subject: buyer.userId, expiresIn: -1 });
    expect((await call({ token: expired }, 'get', '/depth')).status).toBe(401);
    const events = await db.pool.query('SELECT data FROM workspace_events WHERE workspace_id=$1 AND kind=$2',
      [jwt.decode(buyer.token).workspace, 'order']);
    expect(events.rows).toHaveLength(2);
    expect(events.rows.some((row) => row.data.trades?.length === 1)).toBe(true);
    const savedUser = await db.pool.query('SELECT password_hash FROM workspaces WHERE username=$1', [username]);
    expect(savedUser.rows[0].password_hash).not.toBe(password);

    // A real server/database restart must restore balances and outstanding orders.
    await stop();
    ({ db, workspaces, writer } = await start());
    const restored = await connect(username);
    expect(restored.body.created).toBe(false);
    expect(restored.body.accounts[0].userId).toBe(buyer.userId);
    expect((await balance(restored.body.accounts[0])).available.USD).toBe(49900);
    const saved = await call(restored.body.accounts[1], 'get', '/orders');
    expect(saved.body).toEqual(expect.arrayContaining([expect.objectContaining({ id: ask.body.orderId, remaining: 2 })]));
    expect((await call(restored.body.accounts[0], 'get', '/depth')).body.asks).toEqual([{ price: 100, quantity: 2 }]);
    expect((await call(restored.body.accounts[1], 'delete', '/order/' + ask.body.orderId)).status).toBe(200);
    expect((await balance(restored.body.accounts[1])).reserved.GOOGLE).toBe(0);

    const reset = (name, newPassword = 'updated-password-123') =>
      request(app).post('/workspace/password').send({ username: name, newPassword });
    expect((await reset('missing_' + crypto.randomBytes(6).toString('hex'))).status).toBe(404);
    expect((await reset(username, 'short')).status).toBe(400);
    // Forgotten-password recovery deliberately requires neither an old password nor a JWT.
    expect((await reset(username.toUpperCase())).status).toBe(200);
    expect((await call(buyer, 'get', '/depth')).status).toBe(401);
    expect((await connect(username)).status).toBe(401);
    const changed = await connect(username, 'updated-password-123');
    expect(changed.status).toBe(200);
    expect((await balance(changed.body.accounts[0])).available.USD).toBe(49900);
    expect((await connect('invalid name')).status).toBe(400);
    expect((await connect('valid_name', 'short')).status).toBe(400);
  });
  test('simulated deposit delivers a signed webhook once and survives restart', async () => {
    const username = 'deposit_' + crypto.randomBytes(6).toString('hex');
    const [buyer, seller] = (await connect(username)).body.accounts;
    const key = crypto.randomUUID();
    const deposit = () => call(buyer, 'post', '/deposit').set('Idempotency-Key', key).send({ amount: 123.45 });
    const first = await deposit();
    expect(first.status).toBe(200);
    expect(first.body.paymentId).toMatch(/^deposit:/);
    expect((await deposit()).body.duplicate).toBe(true);
    const balance = async (user) => (await call(user, 'get', '/balance/' + user.userId)).body.available.USD;
    expect(await balance(buyer)).toBe(50123.45);
    expect(await balance(seller)).toBe(50000);
    expect((await request(app).post('/workspace/deposit').send({ amount: 1 })).status).toBe(401);
    expect((await call(buyer, 'post', '/deposit').send({ amount: -1 })).status).toBe(400);
    expect((await call(buyer, 'post', '/deposit').send({ amount: 1.001 })).status).toBe(400);
    expect((await call(buyer, 'post', '/deposit').send({ amount: 100001 })).status).toBe(400);
    const workspaceId = jwt.decode(buyer.token).workspace;
    const payload = JSON.stringify({ id: first.body.paymentId, type: 'payment.succeeded',
      data: { workspaceId, userId: buyer.userId, amount: 123.45 } });
    const send = (raw, timestamp, signature) => request(app).post('/webhook/payment/workspace')
      .set('Content-Type', 'application/json').set('x-timestamp', timestamp).set('x-signature', signature).send(raw);
    const ts = String(Date.now());
    const signature = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET).update(ts + '.' + payload).digest('hex');
    expect((await send(payload, ts, signature)).body.duplicate).toBe(true);
    expect((await send(payload, ts, '0'.repeat(64))).status).toBe(401);
    expect((await send(payload, String(Date.now() - 600000), signature)).status).toBe(400);
    expect((await send(payload.replace('123.45', '999.99'), ts, signature)).status).toBe(401);
    const events = await db.pool.query('SELECT data FROM workspace_events WHERE workspace_id=$1 AND kind=$2', [workspaceId, 'payment']);
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0].data.payment.amountCents).toBe(12345);
    await stop();
    ({ db, workspaces, writer } = await start());
    const restored = (await connect(username)).body.accounts[0];
    expect(await balance(restored)).toBe(50123.45);
    expect((await deposit()).body.duplicate).toBe(true);
    expect(await balance(restored)).toBe(50123.45);
  });

  test('active API enforces FIFO, reservations, self-cross protection and concurrent balance limits', async () => {
    const [buyer, seller] = (await connect('logic_' + crypto.randomBytes(6).toString('hex'))).body.accounts;
    const place = (u, side, price, quantity) => call(u, 'post', '/order').send({ side, price, quantity });
    expect((await place(seller, 'ask', 100, 11)).status).toBe(409);
    expect((await place(buyer, 'bid', 100000, 1)).status).toBe(409);
    const first = await place(seller, 'ask', 100, 1);
    const second = await place(seller, 'ask', 100, 2);
    const quote = await call(buyer, 'post', '/quote').send({ side: 'bid', quantity: 5 });
    expect(quote.body).toMatchObject({ filledQuantity: 3, insufficientLiquidity: true, quote: 300 });
    expect((await place(seller, 'bid', 100, 1)).body.status).toBe('CANCELLED');
    await place(buyer, 'bid', 100, 2);
    expect((await call(seller, 'get', '/order/' + first.body.orderId)).body.status).toBe('FILLED');
    expect((await call(seller, 'get', '/order/' + second.body.orderId)).body.remaining).toBe(1);
    await call(seller, 'delete', '/order/' + second.body.orderId);
    const concurrent = await Promise.all([place(buyer, 'bid', 30000, 1), place(buyer, 'bid', 30000, 1)]);
    expect(concurrent.map((r) => r.status).sort()).toEqual([200, 409]);
    const balance = await call(buyer, 'get', '/balance/' + buyer.userId);
    expect(balance.body.available.USD).toBe(19800);
    expect(balance.body.reserved.USD).toBe(30000);
  });

  test('snapshots and replay recover an ambiguous durable payment', async () => {
    const result = await connect('recovery_' + crypto.randomBytes(6).toString('hex'));
    const [buyer] = result.body.accounts;
    const market = await workspaces.engine(jwt.decode(buyer.token).workspace);
    const state = { acceptance: market.acceptance, balances: Object.fromEntries(market.balances), orders: [...market.orders.values()] };
    await market.db.saveSnapshot(market.sequence, state);
    const before = market.balance(buyer.userId).usdAvailable;
    const append = market.db.append;
    market.db.append = async (...args) => {
      await append(...args);
      throw Object.assign(new Error('Lost commit response'), { uncertain: true });
    };
    await expect(writer.queue(() => market.payment('ambiguous-test', buyer.userId, 123))).rejects.toThrow('Lost commit');
    expect(market.ready).toBe(false);
    expect(market.balance(buyer.userId).usdAvailable).toBe(before);
    market.db.append = append;
    const { Engine } = require('../src/engine');
    const replay = new Engine(market.db);
    await replay.recover();
    expect(replay.balance(buyer.userId).usdAvailable).toBe(before + 123);
    market.inUse--;
  });

});
