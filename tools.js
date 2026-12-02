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
    const { workspaces, writer } = await start();
    try {
      const { row } = await workspaces.connect('benchmark_' + crypto.randomBytes(6).toString('hex'), 'benchmark-password');
      const engine = await workspaces.engine(row.id);
      const buyer = row.buyer_id, seller = row.seller_id;
      await writer.queue(() => engine.payment('benchmark-funds', buyer, 5_000_000));
      const times = [];
      const place = (...args) => writer.queue(() => engine.place(...args));
      started = performance.now();
      // Alternate ownership each pair so the workload can reuse the initial shares.
      for (let i = 0; i < 200; i++) {
        const t = performance.now();
        const reverse = Math.floor(i / 2) % 2 === 1;
        const sell = reverse ? buyer : seller;
        const buy = reverse ? seller : buyer;
        await place(i % 2 ? buy : sell,
          { side: i % 2 ? 'bid' : 'ask', price: i % 2 ? 101 : 100, quantity: 1 },
          'bench:' + i + ':' + buyer);
        times.push(performance.now() - t);
      }
      for (let batch = 0; batch < 10; batch++)
        await Promise.all(Array.from({ length: 10 }, async (_, j) => {
          const t = performance.now();
          const reverse = batch % 2 === 1;
          const sell = reverse ? buyer : seller;
          const buy = reverse ? seller : buyer;
          await place(j % 2 ? buy : sell,
            { side: j % 2 ? 'bid' : 'ask', price: j % 2 ? 101 : 100, quantity: 1 },
            'bench-batch:' + batch + ':' + j + ':' + buyer);
          times.push(performance.now() - t);
        }));
      report('Durable command', times, performance.now() - started);
    } finally {
      await stop();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
} else {
  console.error('Usage: node tools.js <migrate|benchmark>');
  process.exitCode = 1;
}
