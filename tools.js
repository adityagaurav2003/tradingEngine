// Local maintenance commands. npm scripts select one command below.
if (process.argv[2] === 'migrate') {
  const { Pool } = require('pg');
  const fs = require('fs');
  const path = require('path');
  (async () => {
    if (!process.env.DIRECT_DATABASE_URL) throw new Error('Missing DIRECT_DATABASE_URL');
    const url = new URL(process.env.DIRECT_DATABASE_URL),
      secure = url.searchParams.get('sslmode') === 'require';
    url.searchParams.delete('sslmode');
    const pool = new Pool({
      connectionString: url.toString(),
      ssl: secure ? { rejectUnauthorized: true } : undefined,
    });
    try {
      await pool.query(fs.readFileSync(path.join(__dirname, 'migration.sql'), 'utf8'));
      console.log('Migrations complete');
    } finally {
      await pool.end();
    }
  })().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
} else if (process.argv[2] === 'seed') {
  // Development-only demo funding. Never run against a production database.
  const crypto = require('crypto');
  const bcrypt = require('bcryptjs');
  const { start, stop } = require('./server');
  (async () => {
    if (process.env.NODE_ENV === 'production') throw new Error('Seed disabled in production');
    const { db, engine } = await start();
    try {
      for (const email of ['demo1@example.test', 'demo2@example.test']) {
        const password = process.env.SEED_PASSWORD;
        if (!password || password.length < 10)
          throw new Error('Set SEED_PASSWORD (10+ characters)');
        const hash = await bcrypt.hash(password, 12);
        const id = crypto.randomUUID();
        const result = await db.pool.query(
          'INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3) ON CONFLICT(email) DO UPDATE SET password_hash=EXCLUDED.password_hash RETURNING id',
          [id, email, hash]
        );
        await engine.funding(result.rows[0].id, 5_000_000, 'seed:' + email, 10);
      }
      await engine.project();
      console.log('Demo accounts funded');
    } finally {
      await stop();
    }
  })().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
} else if (process.argv[2] === 'benchmark') {
  const crypto = require('crypto');
  const { Book } = require('./src/book');
  const { start, stop } = require('./server');
  const { performance } = require('perf_hooks');
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !/_test|test_/.test(new URL(url).pathname))
    throw new Error('Set TEST_DATABASE_URL to an isolated test database');
  process.env.DATABASE_URL = url;
  process.env.DIRECT_DATABASE_URL = url;
  process.env.JWT_SECRET = 'benchmark-only-secret';
  process.env.WEBHOOK_SECRET = 'benchmark-only-webhook-secret';

  function report(name, times, elapsed) {
    const sorted = [...times].sort((a, b) => a - b);
    const at = (p) => sorted[Math.ceil(sorted.length * p) - 1].toFixed(3);
    console.log(
      `${name}: ${times.length} orders, ${((times.length / elapsed) * 1000).toFixed(1)} orders/s, avg ${(times.reduce((a, b) => a + b, 0) / times.length).toFixed(3)} ms, p95 ${at(0.95)} ms, p99 ${at(0.99)} ms`
    );
  }
  (async () => {
    const book = new Book();
    for (let i = 0; i < 5000; i++)
      book.add({
        id: String(i),
        userId: 'seller',
        side: 'ask',
        priceCents: 10000 + (i % 25),
        remaining: 2,
      });
    const memory = [];
    let started = performance.now();
    for (let i = 0; i < 1000; i++) {
      let t = performance.now();
      const m = book.matches('bid', 10025, 1, 'buyer');
      if (!m.fills.length) throw new Error('No liquidity');
      const o = m.fills[0].order;
      book.remove(o);
      if (o.remaining > 1) book.add({ ...o, remaining: o.remaining - 1 });
      memory.push(performance.now() - t);
    }
    report('In-memory match', memory, performance.now() - started);
    const { db, engine } = await start();
    try {
      const buyer = crypto.randomUUID(),
        seller = crypto.randomUUID();
      for (const [id, email] of [
        [buyer, 'benchmark-buyer'],
        [seller, 'benchmark-seller'],
      ])
        await db.pool.query('INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3)', [
          id,
          email + '-' + id + '@example.test',
          'benchmark-only',
        ]);
      await engine.funding(buyer, 10_000_000, 'bench-fund:' + buyer);
      await engine.funding(seller, 0, 'bench-fund:' + seller, 1000);
      const times = [];
      started = performance.now();
      for (let i = 0; i < 200; i++) {
        const t = performance.now();
        if (i % 5 === 4) {
          const prior = [...engine.orders.values()].find(
            (o) => o.userId === seller && o.remaining && o.status !== 'CANCELLED'
          );
          if (prior) await engine.cancel(seller, prior.id, 'bench-cancel:' + i + ':' + seller);
          else
            await engine.place(
              seller,
              { side: 'ask', price: 100, quantity: 1 },
              'bench-sell:' + i + ':' + seller
            );
        } else if (i % 2 === 0)
          await engine.place(
            seller,
            { side: 'ask', price: 100, quantity: 1 },
            'bench-sell:' + i + ':' + seller
          );
        else
          await engine.place(
            buyer,
            { side: 'bid', price: 101, quantity: 1 },
            'bench-buy:' + i + ':' + buyer
          );
        times.push(performance.now() - t);
      }
      for (let batch = 0; batch < 10; batch++)
        await Promise.all(
          Array.from({ length: 10 }, async (_, j) => {
            const i = batch * 10 + j,
              t = performance.now();
            await engine.place(
              j % 2 ? buyer : seller,
              { side: j % 2 ? 'bid' : 'ask', price: j % 2 ? 101 : 100, quantity: 1 },
              'bench-concurrent:' + i + ':' + buyer
            );
            times.push(performance.now() - t);
          })
        );
      report('Durable command', times, performance.now() - started);
    } finally {
      await stop();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
} else {
  console.error('Usage: node tools.js <migrate|seed|benchmark>');
  process.exitCode = 1;
}
