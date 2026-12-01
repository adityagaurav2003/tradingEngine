const request = require('supertest');
const crypto = require('crypto');
const { app, start, stop } = require('../server');
const { Book } = require('../src/book');
const TEST_URL = process.env.TEST_DATABASE_URL;
const describeDb = TEST_URL ? describe : describe.skip;
let db,
  engine,
  users = [];

async function account(email, usd = 0, shares = 0) {
  const password = 'correct-horse-battery';
  const reg = await request(app).post('/auth/register').send({ email, password });
  expect(reg.status).toBe(201);
  const userId = reg.body.userId;
  const login = await request(app).post('/auth/login').send({ email, password });
  const token = login.body.token;
  if (usd || shares) await engine.funding(userId, usd * 100, 'test-fund:' + userId, shares);
  return { userId, token };
}
const order = (u, side, price, quantity, key = crypto.randomUUID()) =>
  request(app)
    .post('/order')
    .set('Authorization', 'Bearer ' + u.token)
    .set('Idempotency-Key', key)
    .send({ side, price, quantity });
test('serves the browser demo and its script', async () => {
  const page = await request(app).get('/');
  expect(page.status).toBe(200);
  expect(page.text).toContain('GOOGLE Trade');
  expect(page.text).toContain('/app.js');
  const script = await request(app).get('/app.js');
  expect(script.status).toBe(200);
  expect(script.text).toContain('/workspace/connect');
});

describe('in-memory book', () => {
  test('FIFO, depth, quote and self crossing', () => {
    const b = new Book();
    b.add({ id: 'a', userId: 'x', side: 'ask', priceCents: 101, remaining: 2 });
    b.add({ id: 'b', userId: 'y', side: 'ask', priceCents: 101, remaining: 3 });
    b.add({ id: 'c', userId: 'z', side: 'ask', priceCents: 102, remaining: 1 });
    expect(b.matches('bid', 101, 4, 'z').fills.map((f) => f.order.id)).toEqual(['a', 'b']);
    expect(b.quote('bid', 7)).toMatchObject({
      filledQuantity: 6,
      insufficientLiquidity: true,
      estimatedValueCents: '607',
    });
    expect(b.depth().asks).toEqual([
      { price: 1.01, quantity: 5 },
      { price: 1.02, quantity: 1 },
    ]);
    expect(b.matches('bid', 101, 1, 'x').selfCross).toBe(true);
  });
});
describeDb('PostgreSQL trading integration', () => {
  beforeAll(async () => {
    const target = new URL(TEST_URL);
    if (
      !/(_test|test_)/.test(target.pathname) ||
      !['localhost', '127.0.0.1'].includes(target.hostname)
    )
      throw new Error('TEST_DATABASE_URL must be a local isolated test database');
    const { Client } = require('pg');
    const reset = new Client({ connectionString: TEST_URL });
    await reset.connect();
    try {
      await reset.query('DROP SCHEMA public CASCADE');
      await reset.query('CREATE SCHEMA public');
    } finally {
      await reset.end();
    }
    process.env.DATABASE_URL = TEST_URL;
    process.env.DIRECT_DATABASE_URL = TEST_URL;
    process.env.JWT_SECRET = 'test-jwt-secret-with-sufficient-length';
    process.env.WEBHOOK_SECRET = 'test-webhook-secret';
    ({ db, engine } = await start());
    users = [
      await account('buyer-' + crypto.randomUUID() + '@example.test', 1000, 0),
      await account('seller-' + crypto.randomUUID() + '@example.test', 0, 10),
    ];
  });
  afterAll(async () => {
    await stop();
  });
  test('authentication, reservation, partial fill, price improvement, cancel and duplicate', async () => {
    const [buyer, seller] = users;
    expect((await order(buyer, 'bid', 100, 11)).status).toBe(409);
    const ask = await order(seller, 'ask', 90, 5);
    expect(ask.status).toBe(200);
    const buy = await order(buyer, 'bid', 100, 3);
    expect(buy.body.filledQuantity).toBe(3);
    const b = engine.balance(buyer.userId),
      s = engine.balance(seller.userId);
    expect(b.usdAvailable).toBe(73000);
    expect(b.sharesAvailable).toBe(3);
    expect(s.usdAvailable).toBe(27000);
    expect(engine.orders.get(ask.body.orderId).remaining).toBe(2);
    const cancel = await request(app)
      .delete('/order/' + ask.body.orderId)
      .set('Authorization', 'Bearer ' + seller.token);
    expect(cancel.status).toBe(200);
    expect(engine.balance(seller.userId).sharesAvailable).toBe(7);
    expect(
      (
        await request(app)
          .delete('/order/' + ask.body.orderId)
          .set('Authorization', 'Bearer ' + seller.token)
      ).status
    ).toBe(409);
    expect(
      (
        await request(app)
          .get('/balance/' + seller.userId)
          .set('Authorization', 'Bearer ' + buyer.token)
      ).status
    ).toBe(403);
    expect(
      (await request(app).post('/order').send({ side: 'bid', price: 1, quantity: 1 })).status
    ).toBe(401);
    const key = crypto.randomUUID();
    const first = await order(buyer, 'bid', 1, 1, key);
    const again = await order(buyer, 'bid', 1, 1, key);
    expect(first.body.orderId).toBe(again.body.orderId);
    expect(again.body.duplicate).toBe(true);
  });
  test('self crossing cancels only the incoming remainder', async () => {
    const seller = users[1];
    const ask = await order(seller, 'ask', 2, 1);
    expect(ask.status).toBe(200);
    const bid = await order(seller, 'bid', 2, 1);
    expect(bid.body).toMatchObject({
      filledQuantity: 0,
      remainingQuantity: 0,
      status: 'CANCELLED',
    });
    expect(engine.orders.get(ask.body.orderId).remaining).toBe(1);
    await request(app)
      .delete('/order/' + ask.body.orderId)
      .set('Authorization', 'Bearer ' + seller.token)
      .expect(200);
  });
  test('concurrent requests cannot overspend; webhook is durable and idempotent', async () => {
    const buyer = users[0];
    const results = await Promise.all(
      Array.from({ length: 20 }, () => order(buyer, 'bid', 100, 1))
    );
    expect(results.filter((r) => r.status === 200).length).toBe(7);
    const payload = JSON.stringify({
        id: crypto.randomUUID(),
        type: 'payment.succeeded',
        data: { userId: buyer.userId, amount: 0.29 },
      }),
      ts = String(Date.now()),
      sig = crypto
        .createHmac('sha256', process.env.WEBHOOK_SECRET)
        .update(ts + '.' + payload)
        .digest('hex');
    const send = () =>
      request(app)
        .post('/webhook/payment')
        .set('Content-Type', 'application/json')
        .set('x-timestamp', ts)
        .set('x-signature', sig)
        .send(payload);
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    expect(engine.balance(buyer.userId).usdAvailable).toBe(2929);
    expect(
      (
        await request(app)
          .post('/webhook/payment')
          .set('Content-Type', 'application/json')
          .set('x-timestamp', ts)
          .set('x-signature', '0'.repeat(64))
          .send(payload)
      ).status
    ).toBe(401);
  });
  test('journal replay restores orders, balances and projections', async () => {
    await engine.project();
    const { Engine } = require('../src/engine');
    const replay = new Engine(db);
    await replay.recover();
    expect(replay.balance(users[0].userId)).toEqual(engine.balance(users[0].userId));
    expect(replay.book.depth()).toEqual(engine.book.depth());
    const count = await db.pool.query('SELECT count(*)::int AS count FROM trades');
    expect(count.rows[0].count).toBeGreaterThan(0);
  });
  test('snapshot restores pending orders and conserved total USD', async () => {
    const state = {
      acceptance: engine.acceptance,
      balances: Object.fromEntries(engine.balances),
      orders: [...engine.orders.values()],
    };
    await db.saveSnapshot(engine.sequence, state);
    const { Engine } = require('../src/engine');
    const restored = new Engine(db);
    await restored.recover();
    expect(restored.book.depth()).toEqual(engine.book.depth());
    expect(
      [...restored.balances.values()].reduce((sum, b) => sum + b.usdAvailable + b.usdReserved, 0)
    ).toBe(100029);
  });
  test('failed commit leaves live state unchanged', async () => {
    const buyer = users[0],
      before = JSON.stringify(engine.balance(buyer.userId)),
      old = db.append;
    db.append = async () => {
      throw new Error('injected failure');
    };
    try {
      await expect(
        engine.funding(buyer.userId, 100, 'failure:' + crypto.randomUUID())
      ).rejects.toThrow('injected');
      expect(JSON.stringify(engine.balance(buyer.userId))).toBe(before);
    } finally {
      db.append = old;
    }
  });
  test('uncertain response after commit stops trading and replay recovers', async () => {
    const buyer = users[0],
      old = db.append,
      before = engine.balance(buyer.userId).usdAvailable;
    db.append = async (...args) => {
      await old.apply(db, args);
      const err = new Error('simulated lost commit response');
      err.uncertain = true;
      throw err;
    };
    try {
      await expect(engine.funding(buyer.userId, 1, 'lost:' + crypto.randomUUID())).rejects.toThrow(
        'lost commit'
      );
      expect(engine.ready).toBe(false);
      const { Engine } = require('../src/engine');
      const recovered = new Engine(db);
      await recovered.recover();
      expect(recovered.balance(buyer.userId).usdAvailable).toBe(before + 1);
    } finally {
      db.append = old;
    }
  });
});
