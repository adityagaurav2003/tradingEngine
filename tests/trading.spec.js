const request = require('supertest');
const { app } = require('../server');
const { Book } = require('../src/book');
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
