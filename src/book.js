// A treap indexes price levels; linked lists preserve FIFO within each level.
function priority(price) {
  let x = price | 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d);
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b);
  return (x ^ (x >>> 16)) >>> 0;
}

function rotateRight(n) {
  const l = n.left;
  n.left = l.right;
  l.right = n;
  return l;
}

function rotateLeft(n) {
  const r = n.right;
  n.right = r.left;
  r.left = n;
  return r;
}

function insert(n, item) {
  if (!n) return item;
  if (item.price < n.price) {
    n.left = insert(n.left, item);
    if (n.left.priority < n.priority) n = rotateRight(n);
  } else {
    n.right = insert(n.right, item);
    if (n.right.priority < n.priority) n = rotateLeft(n);
  }
  return n;
}

function remove(n, price) {
  if (!n) return null;
  if (price < n.price) n.left = remove(n.left, price);
  else if (price > n.price) n.right = remove(n.right, price);
  else if (!n.left) return n.right;
  else if (!n.right) return n.left;
  else if (n.left.priority < n.right.priority) {
    n = rotateRight(n);
    n.right = remove(n.right, price);
  } else {
    n = rotateLeft(n);
    n.left = remove(n.left, price);
  }
  return n;
}

class Side {
  constructor(bid) {
    this.bid = bid;
    this.root = null;
    this.levels = new Map();
    this.orders = new Map();
  }

  add(order) {
    let level = this.levels.get(order.priceCents);
    if (!level) {
      level = {
        price: order.priceCents,
        priority: priority(order.priceCents),
        left: null,
        right: null,
        quantity: 0,
        head: null,
        tail: null,
      };
      this.levels.set(order.priceCents, level);
      this.root = insert(this.root, level);
    }
    const node = { order, level, prev: level.tail, next: null };
    if (level.tail) level.tail.next = node;
    else level.head = node;
    level.tail = node;
    level.quantity += order.remaining;
    this.orders.set(order.id, node);
  }

  remove(id) {
    const n = this.orders.get(id);
    if (!n) return;
    const l = n.level;
    if (n.prev) n.prev.next = n.next;
    else l.head = n.next;
    if (n.next) n.next.prev = n.prev;
    else l.tail = n.prev;
    l.quantity -= n.order.remaining;
    if (!l.head) {
      this.levels.delete(l.price);
      this.root = remove(this.root, l.price);
    }
    this.orders.delete(id);
  }

  *ordered() {
    const stack = [];
    let n = this.root;
    while (n || stack.length) {
      while (n) {
        stack.push(n);
        n = this.bid ? n.right : n.left;
      }
      n = stack.pop();
      yield n;
      n = this.bid ? n.left : n.right;
    }
  }
}

class Book {
  constructor() {
    this.bids = new Side(true);
    this.asks = new Side(false);
  }

  side(side) {
    return side === 'bid' ? this.bids : this.asks;
  }

  add(order) {
    this.side(order.side).add(order);
  }

  remove(order) {
    this.side(order.side).remove(order.id);
  }

  // Read-only matching plan. The engine commits the plan before changing live nodes.
  matches(side, limit, quantity, userId) {
    const opposite = this.side(side === 'bid' ? 'ask' : 'bid');
    const fills = [];
    let left = quantity;
    for (const level of opposite.ordered()) {
      if (side === 'bid' ? level.price > limit : level.price < limit) break;
      for (let n = level.head; n && left; n = n.next) {
        // Cancel the incoming remainder on self-cross: deterministic and no self execution.
        if (n.order.userId === userId) return { fills, left, selfCross: true };
        const qty = Math.min(left, n.order.remaining);
        fills.push({ order: n.order, qty, priceCents: level.price });
        left -= qty;
      }
      if (!left) break;
    }
    return { fills, left, selfCross: false };
  }

  quote(side, quantity) {
    const opposite = this.side(side === 'bid' ? 'ask' : 'bid');
    let left = quantity,
      total = 0n;
    for (const l of opposite.ordered()) {
      const q = Math.min(left, l.quantity);
      total += BigInt(q) * BigInt(l.price);
      left -= q;
      if (!left) break;
    }
    return {
      filledQuantity: quantity - left,
      insufficientLiquidity: left > 0,
      estimatedValueCents: total.toString(),
      weightedAveragePrice: quantity - left ? Number(total) / 100 / (quantity - left) : null,
    };
  }

  depth() {
    return {
      bids: Array.from(this.bids.ordered(), (l) => ({
        price: l.price / 100,
        quantity: l.quantity,
      })),
      asks: Array.from(this.asks.ordered(), (l) => ({
        price: l.price / 100,
        quantity: l.quantity,
      })),
    };
  }
}
module.exports = { Book };
