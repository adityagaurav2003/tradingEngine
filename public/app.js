const accounts = { buyer: null, seller: null };
const orders = [];
const $ = (id) => document.getElementById(id);
const usd = (value) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value);

function announce(message, error = false) {
  const notice = $('notice');
  notice.textContent = message;
  notice.classList.toggle('error', error);
  notice.hidden = false;

  const item = document.createElement('li');
  item.textContent = `${new Date().toLocaleTimeString()} · ${message}`;
  $('activity').prepend(item);
}

async function api(path, options = {}) {
  const response = await fetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

function tokenUserId(token) {
  const part = token.split('.')[1];
  const padded = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=');
  return JSON.parse(atob(padded)).sub;
}

function headers(account) {
  return { Authorization: `Bearer ${account.token}` };
}

function showBalances(name, data) {
  const target = $(`${name}-balances`);
  target.replaceChildren();
  for (const [label, symbol, formatter] of [
    ['USD', 'USD', usd],
    ['GOOGLE', 'GOOGLE', (value) => `${value} shares`],
  ]) {
    const box = document.createElement('div');
    box.className = 'balance';
    const title = document.createElement('span');
    title.textContent = label;
    const amount = document.createElement('strong');
    amount.textContent = formatter(data.available[symbol]);
    const reserved = document.createElement('small');
    reserved.textContent = `Reserved: ${formatter(data.reserved[symbol])}`;
    box.append(title, amount, reserved);
    target.append(box);
  }
}

async function refreshBalances() {
  await Promise.all(
    Object.entries(accounts).map(async ([name, account]) => {
      if (!account) return;
      const data = await api(`/balance/${account.userId}`, { headers: headers(account) });
      showBalances(name, data);
    })
  );
}

function showLevels(id, levels) {
  const target = $(id);
  target.replaceChildren();
  target.className = levels.length ? '' : 'empty';
  if (!levels.length) {
    target.textContent = `No ${id}`;
    return;
  }
  for (const level of levels) {
    const row = document.createElement('div');
    row.className = 'level';
    const price = document.createElement('span');
    price.textContent = usd(level.price);
    const quantity = document.createElement('span');
    quantity.textContent = `${level.quantity} shares`;
    row.append(price, quantity);
    target.append(row);
  }
}

async function refreshDepth() {
  const depth = await api('/depth');
  showLevels('bids', depth.bids);
  showLevels('asks', depth.asks);
}

function renderOrders() {
  const target = $('orders');
  target.replaceChildren();
  if (!orders.length) {
    target.className = 'empty';
    target.textContent = 'No orders placed yet.';
    return;
  }
  target.className = '';
  for (const entry of [...orders].reverse()) {
    const row = document.createElement('div');
    row.className = 'order';
    const detail = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = `${entry.account === 'buyer' ? 'Buyer' : 'Seller'} · ${entry.side === 'bid' ? 'Buy' : 'Sell'} ${entry.quantity} at ${usd(entry.price)}`;
    const status = document.createElement('small');
    status.textContent = `${entry.status} · ${entry.remaining} remaining · ${entry.id.slice(0, 8)}…`;
    detail.append(title, status);
    row.append(detail);
    if (entry.remaining > 0 && entry.status !== 'CANCELLED') {
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'danger';
      cancel.textContent = 'Cancel';
      cancel.addEventListener('click', () => cancelOrder(entry));
      row.append(cancel);
    }
    target.append(row);
  }
}

async function refreshOrders() {
  await Promise.all(
    orders.map(async (entry) => {
      const account = accounts[entry.account];
      if (!account) return;
      const data = await api(`/order/${entry.id}`, { headers: headers(account) });
      entry.status = data.status;
      entry.remaining = data.remaining;
    })
  );
  renderOrders();
}

async function refreshAll() {
  await Promise.all([refreshDepth(), refreshBalances(), refreshOrders()]);
}

async function cancelOrder(entry) {
  try {
    const account = accounts[entry.account];
    await api(`/order/${entry.id}`, {
      method: 'DELETE',
      headers: { ...headers(account), 'Idempotency-Key': crypto.randomUUID() },
    });
    announce(`Cancelled ${entry.account}'s unfilled order.`);
    await refreshAll();
  } catch (error) {
    announce(error.message, true);
  }
}

$('connect-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  try {
    const password = $('demo-password').value;
    const [buyer, seller] = await Promise.all(
      ['demo1@example.test', 'demo2@example.test'].map((email) =>
        api('/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password }),
        })
      )
    );
    accounts.buyer = { token: buyer.token, userId: tokenUserId(buyer.token) };
    accounts.seller = { token: seller.token, userId: tokenUserId(seller.token) };
    $('demo-password').value = '';
    $('buyer-pill').textContent = 'Connected';
    $('seller-pill').textContent = 'Connected';
    $('buyer-pill').classList.remove('off');
    $('seller-pill').classList.remove('off');
    await refreshAll();
    announce('Both demo accounts connected. Place a seller ask to begin.');
  } catch (error) {
    announce(`${error.message}. Check that the accounts were seeded and the password matches.`, true);
  } finally {
    button.disabled = false;
  }
});

$('order-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const accountName = $('order-account').value;
  const account = accounts[accountName];
  if (!account) return announce('Connect the demo accounts first.', true);
  const side = $('order-side').value;
  const price = Number($('order-price').value);
  const quantity = Number($('order-quantity').value);
  const button = event.submitter;
  button.disabled = true;
  try {
    const result = await api('/order', {
      method: 'POST',
      headers: {
        ...headers(account),
        'Content-Type': 'application/json',
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify({ side, price, quantity }),
    });
    orders.push({ id: result.orderId, account: accountName, side, price, quantity });
    announce(`${accountName === 'buyer' ? 'Buyer' : 'Seller'} order ${result.status.toLowerCase().replace('_', ' ')}; ${result.filledQuantity} filled.`);
    await refreshAll();
    if (accountName === 'seller' && side === 'ask') {
      $('order-account').value = 'buyer';
      $('order-side').value = 'bid';
      $('order-price').value = (price + 5).toFixed(2);
      $('order-quantity').value = '1';
    }
  } catch (error) {
    announce(error.message, true);
  } finally {
    button.disabled = false;
  }
});

$('quote-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const side = $('quote-side').value;
    const quantity = Number($('quote-quantity').value);
    const quote = await api('/quote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ side, quantity }),
    });
    $('quote-result').textContent = quote.filledQuantity
      ? `${quote.filledQuantity} of ${quantity} shares · estimated ${usd(quote.quote)} · average ${usd(quote.weightedAveragePrice)}${quote.insufficientLiquidity ? ' · insufficient liquidity' : ''}`
      : 'No available liquidity for this quote.';
  } catch (error) {
    announce(error.message, true);
  }
});

$('refresh').addEventListener('click', () => refreshAll().catch((error) => announce(error.message, true)));

async function checkReady() {
  try {
    const response = await fetch('/health/ready');
    $('status-dot').classList.toggle('ready', response.ok);
    $('status-text').textContent = response.ok ? 'Engine ready' : 'Engine starting';
    if (response.ok) await refreshDepth();
  } catch {
    $('status-text').textContent = 'Engine unavailable';
  }
}

checkReady();
