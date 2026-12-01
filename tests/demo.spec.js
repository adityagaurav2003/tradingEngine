const request = require('supertest');
const jwt = require('jsonwebtoken');
const { app } = require('../server');
const { DEMO_PASSWORD } = require('../src/demo');

beforeAll(() => { process.env.JWT_SECRET = 'demo-test-secret'; });
const connect = () => request(app).post('/demo/session').send({ password: DEMO_PASSWORD });
const call = (token, method, path) => request(app)[method](path).set('Authorization', 'Bearer ' + token);

test('demo password and JWT are required', async () => {
  expect((await request(app).post('/demo/session').send({ password: 'wrong' })).status).toBe(401);
  expect((await request(app).get('/demo/depth')).status).toBe(401);
  const invalid = jwt.sign({ demo: 'missing' }, 'wrong-secret');
  expect((await call(invalid, 'get', '/demo/depth')).status).toBe(401);
});

test('visitors have fresh independent books and balances; trades and cancellation work', async () => {
  const first = (await connect()).body.accounts;
  const second = (await connect()).body.accounts;
  const [buyer, seller] = first;
  const balance = async (u) => (await call(u.token, 'get', '/demo/balance/' + u.userId)).body;
  expect((await balance(buyer)).available).toEqual({ USD: 50000, GOOGLE: 10 });
  const ask = await call(seller.token, 'post', '/demo/order').send({ side: 'ask', price: 100, quantity: 3 });
  expect(ask.status).toBe(200);
  expect((await call(second[0].token, 'get', '/demo/depth')).body.asks).toEqual([]);
  const quote = await call(buyer.token, 'post', '/demo/quote').send({ side: 'bid', quantity: 1 });
  expect(quote.body.quote).toBe(100);
  const fill = await call(buyer.token, 'post', '/demo/order').send({ side: 'bid', price: 105, quantity: 1 });
  expect(fill.body.status).toBe('FILLED');
  expect((await balance(buyer)).available).toEqual({ USD: 49900, GOOGLE: 11 });
  expect((await balance(second[0])).available).toEqual({ USD: 50000, GOOGLE: 10 });
  expect((await call(second[0].token, 'get', '/demo/order/' + ask.body.orderId)).status).toBe(404);
  expect((await call(buyer.token, 'get', '/demo/balance/' + seller.userId)).status).toBe(403);
  expect((await call(seller.token, 'delete', '/demo/order/' + ask.body.orderId)).status).toBe(200);
  expect((await balance(seller)).reserved.GOOGLE).toBe(0);
  // Demo JWTs cannot act on the persistent API.
  expect((await call(buyer.token, 'get', '/balance/' + buyer.userId)).status).toBe(401);
  const expired = jwt.sign({ demo: jwt.decode(buyer.token).demo }, process.env.JWT_SECRET,
    { subject: buyer.userId, expiresIn: -1 });
  expect((await call(expired, 'get', '/demo/depth')).status).toBe(401);
  const fresh = (await connect()).body.accounts[0];
  expect((await balance(fresh)).available.USD).toBe(50000);
});
