const crypto = require('crypto');
const { Book } = require('./book');
const { CommandQueue } = require('./queue');
const empty = () => ({ usdAvailable: 0, usdReserved: 0, sharesAvailable: 0, sharesReserved: 0 });

function safe(big) {
  if (big < 0n || big > BigInt(Number.MAX_SAFE_INTEGER))
    throw Object.assign(new Error('Amount out of range'), { status: 400 });
  return Number(big);
}
const money = (price) => {
  if (
    typeof price !== 'number' ||
    !Number.isFinite(price) ||
    price <= 0 ||
    !/^\d+(\.\d{1,2})?$/.test(String(price))
  )
    throw Object.assign(new Error('Price must have at most two decimals'), { status: 400 });
  const [whole, fraction = ''] = String(price).split('.');
  return safe(BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0') || '0'));
};

function checkBalances(balances) {
  for (const b of Object.values(balances))
    for (const value of Object.values(b))
      if (!Number.isSafeInteger(value) || value < 0)
        throw Object.assign(new Error('Balance exceeds safe integer range'), { status: 400 });
}

class Engine extends CommandQueue {
  constructor(db) {
    super(db);
    this.book = new Book();
    this.balances = new Map();
    this.orders = new Map();
    this.sequence = 0;
    this.acceptance = 0;
  }

  apply(row) {
    const d = row.data;
    for (const [id, b] of Object.entries(d.balances || {})) this.balances.set(id, b);
    for (const o of d.orders || []) {
      const old = this.orders.get(o.id);
      if (old && old.remaining) this.book.remove(old);
      this.orders.set(o.id, o);
      if (o.remaining && o.status !== 'CANCELLED') this.book.add(o);
      this.acceptance = Math.max(this.acceptance, o.acceptanceSequence);
    }
    this.sequence = Number(row.sequence);
  }

  async recover() {
    const snapshot = await this.db.snapshot();
    if (snapshot) {
      const s = snapshot.state;
      this.sequence = Number(snapshot.sequence);
      this.acceptance = s.acceptance;
      this.balances = new Map(Object.entries(s.balances));
      for (const o of s.orders) {
        this.orders.set(o.id, o);
        if (o.remaining && o.status !== 'CANCELLED') this.book.add(o);
      }
    }
    for (const row of await this.db.eventsAfter(this.sequence)) this.apply(row);
    this.ready = true;
  }

  async commit(id, kind, data) {
    checkBalances(data.balances || {});
    let result;
    try {
      result = await this.db.append(id, kind, data);
    } catch (e) {
      // A lost response to COMMIT is ambiguous; stop until replay resolves it.
      if (e.uncertain || !this.db.owned || e.code?.startsWith('08')) this.ready = false;
      throw e;
    }
    if (result.duplicate) return { ...result.row.data.response, duplicate: true };
    try {
      this.apply(result.row);
    } catch (e) {
      this.ready = false;
      throw e;
    }
    if (this.sequence % 100 === 0) {
      const state = {
        acceptance: this.acceptance,
        balances: Object.fromEntries(this.balances),
        orders: [...this.orders.values()],
      };
      this.db.saveSnapshot(this.sequence, state).catch(() => {});
    }
    return data.response;
  }

  balance(id) {
    return this.balances.get(id) || empty();
  }

  async place(userId, input, commandId) {
    return this.queue(async () => {
      const prior = await this.db.findCommand([
        commandId,
      ]);
      if (prior.rowCount) return { ...prior.rows[0].data.response, duplicate: true };
      const priceCents = money(input.price),
        qty = input.quantity,
        side = input.side;
      const b = { ...this.balance(userId) };
      if (side === 'bid') {
        const required = safe(BigInt(priceCents) * BigInt(qty));
        if (b.usdAvailable < required)
          throw Object.assign(new Error('Insufficient USD'), { status: 409 });
        b.usdAvailable -= required;
        b.usdReserved += required;
      } else {
        if (b.sharesAvailable < qty)
          throw Object.assign(new Error('Insufficient shares'), { status: 409 });
        b.sharesAvailable -= qty;
        b.sharesReserved += qty;
      }
      const balances = { [userId]: b },
        changes = [],
        trades = [];
      const order = {
        id: crypto.randomUUID(),
        userId,
        side,
        priceCents,
        quantity: qty,
        remaining: qty,
        status: 'OPEN',
        acceptanceSequence: this.acceptance + 1,
      };
      const plan = this.book.matches(side, priceCents, qty, userId);
      for (const fill of plan.fills) {
        const resting = { ...fill.order };
        resting.remaining -= fill.qty;
        resting.status = resting.remaining ? 'PARTIALLY_FILLED' : 'FILLED';
        changes.push(resting);
        order.remaining -= fill.qty;
        const counterId = resting.userId,
          counter = { ...(balances[counterId] || this.balance(counterId)) };
        const actual = safe(BigInt(fill.qty) * BigInt(fill.priceCents));
        if (side === 'bid') {
          const reserved = safe(BigInt(fill.qty) * BigInt(priceCents));
          b.usdReserved -= reserved;
          b.usdAvailable += reserved - actual;
          b.sharesAvailable += fill.qty;
          counter.sharesReserved -= fill.qty;
          counter.usdAvailable += actual;
        } else {
          b.sharesReserved -= fill.qty;
          b.usdAvailable += actual;
          const reserved = safe(BigInt(fill.qty) * BigInt(resting.priceCents));
          counter.usdReserved -= reserved;
          counter.usdAvailable += reserved - actual;
          counter.sharesAvailable += fill.qty;
        }
        balances[counterId] = counter;
        trades.push({
          id: crypto.randomUUID(),
          buyOrderId: side === 'bid' ? order.id : resting.id,
          sellOrderId: side === 'ask' ? order.id : resting.id,
          priceCents: fill.priceCents,
          quantity: fill.qty,
        });
      }
      if (plan.selfCross && order.remaining) {
        if (side === 'bid') {
          const release = safe(BigInt(order.remaining) * BigInt(priceCents));
          b.usdReserved -= release;
          b.usdAvailable += release;
        } else {
          b.sharesReserved -= order.remaining;
          b.sharesAvailable += order.remaining;
        }
        order.remaining = 0;
        order.status = 'CANCELLED';
      } else
        order.status =
          order.remaining === 0 ? 'FILLED' : order.remaining === qty ? 'OPEN' : 'PARTIALLY_FILLED';
      changes.push(order);
      return this.commit(commandId, 'order', {
        balances,
        orders: changes,
        trades,
        response: {
          orderId: order.id,
          filledQuantity: qty - plan.left,
          remainingQuantity: order.remaining,
          status: order.status,
        },
      });
    });
  }

  async cancel(userId, id, commandId) {
    return this.queue(async () => {
      const order = this.orders.get(id);
      if (!order) throw Object.assign(new Error('Order not found'), { status: 404 });
      if (order.userId !== userId) throw Object.assign(new Error('Forbidden'), { status: 403 });
      if (!order.remaining || order.status === 'CANCELLED')
        throw Object.assign(new Error('Order already closed'), { status: 409 });
      const b = { ...this.balance(userId) };
      if (order.side === 'bid') {
        const amount = safe(BigInt(order.remaining) * BigInt(order.priceCents));
        b.usdReserved -= amount;
        b.usdAvailable += amount;
      } else {
        b.sharesReserved -= order.remaining;
        b.sharesAvailable += order.remaining;
      }
      const updated = { ...order, status: 'CANCELLED', remaining: 0 };
      return this.commit(commandId, 'cancel', {
        balances: { [userId]: b },
        orders: [updated],
        response: { orderId: id, status: 'CANCELLED' },
      });
    });
  }

  async payment(id, userId, cents) {
    return this.queue(async () => {
      const previous = await this.db.findCommand([
        'payment:' + id,
      ]);
      if (previous.rowCount) return { ...previous.rows[0].data.response, duplicate: true };
      const b = { ...this.balance(userId) };
      b.usdAvailable = safe(BigInt(b.usdAvailable) + BigInt(cents));
      return this.commit('payment:' + id, 'payment', {
        balances: { [userId]: b },
        payment: { id, userId, amountCents: cents },
        response: { ok: true },
      });
    });
  }

}
module.exports = { Engine, money };
