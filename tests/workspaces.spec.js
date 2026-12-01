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
  let db;
  beforeAll(async () => {
    const target = new URL(TEST_URL);
    if (!/(_test|test_)/.test(target.pathname) || !['localhost', '127.0.0.1'].includes(target.hostname))
      throw new Error('An isolated local test database is required');
    process.env.DATABASE_URL = TEST_URL;
    process.env.DIRECT_DATABASE_URL = TEST_URL;
    process.env.JWT_SECRET = 'workspace-test-secret';
    process.env.WEBHOOK_SECRET = 'workspace-webhook-secret';
    process.env.DEMO_RESET_ON_START = 'false';
    ({ db } = await start());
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
    expect((await request(app).get('/balance/' + buyer.userId).set('Authorization', 'Bearer ' + buyer.token)).status).toBe(401);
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
    ({ db } = await start());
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
});
