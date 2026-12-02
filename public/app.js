const accounts = { buyer: null, seller: null };
const orders = [];
let depositAttempt = null;
const $ = (id) => document.getElementById(id);
const usd = (value) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value);

function announce(message, error = false) {
  const notice = $('notice');
  notice.textContent = message;
  notice.classList.toggle('error', error);
  notice.hidden = false;

  const item = document.createElement('li');
  item.textContent = `${new Date().toLocaleTimeString()} - ${message}`;
  $('activity').prepend(item);
}

async function api(path, options = {}) {
  if (!path.startsWith('/workspace/')) path = '/workspace' + path;
  if (!options.headers?.Authorization && accounts.buyer)
    options.headers = { ...options.headers, ...headers(accounts.buyer) };
  const response = await fetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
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
    title.textContent = `${entry.account === 'buyer' ? 'Buyer' : 'Seller'} - ${entry.side === 'bid' ? 'Buy' : 'Sell'} ${entry.quantity} at ${usd(entry.price)}`;
    const status = document.createElement('small');
    status.textContent = `${entry.status} - ${entry.remaining} remaining - ${entry.id.slice(0, 8)}...`;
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
  const lists = await Promise.all(Object.entries(accounts).map(async ([name, account]) => {
    if (!account) return [];
    const saved = await api('/orders', { headers: headers(account) });
    return saved.map((order) => ({ ...order, account: name, price: order.priceCents / 100 }));
  }));
  orders.splice(0, orders.length, ...lists.flat().sort((a, b) => a.acceptanceSequence - b.acceptanceSequence));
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
    const username = $('username').value.trim();
    const session = await api('/workspace/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    [accounts.buyer, accounts.seller] = session.accounts;
    orders.length = 0;
    $('demo-password').value = '';
    $('connected-user').textContent = `Connected as ${session.username}`;
    $('buyer-pill').textContent = 'Connected';
    $('seller-pill').textContent = 'Connected';
    $('buyer-pill').classList.remove('off');
    $('seller-pill').classList.remove('off');
    await refreshAll();
    announce(session.created ? 'Account created. Both trading accounts are funded and ready.' : 'Welcome back. Your saved balances and orders are restored.');
  } catch (error) {
    announce(error.message, true);
  } finally {
    button.disabled = false;
  }
});

$('password-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  try {
    await api('/workspace/password', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: $('reset-username').value.trim(),
        newPassword: $('new-password').value,
      }),
    });
    event.target.reset();
    accounts.buyer = null;
    accounts.seller = null;
    orders.length = 0;
    renderOrders();
    for (const name of ['buyer', 'seller']) {
      $(`${name}-pill`).textContent = 'Disconnected';
      $(`${name}-pill`).classList.add('off');
      $(`${name}-balances`).replaceChildren();
    }
    $('connected-user').textContent = '';
    showLevels('bids', []);
    showLevels('asks', []);
    announce('Password updated. Connect again using your new password.');
  } catch (error) {
    announce(error.message, true);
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

$('deposit-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = $('deposit-account').value;
  const account = accounts[name];
  if (!account) return announce('Connect your accounts first.', true);
  const amount = Number($('deposit-amount').value);
  if (!depositAttempt || depositAttempt.userId !== account.userId || depositAttempt.amount !== amount)
    depositAttempt = { userId: account.userId, amount, key: crypto.randomUUID() };
  const button = event.submitter;
  button.disabled = true;
  try {
    const result = await api('/deposit', {
      method: 'POST',
      headers: { ...headers(account), 'Content-Type': 'application/json', 'Idempotency-Key': depositAttempt.key },
      body: JSON.stringify({ amount }),
    });
    depositAttempt = null;
    $('deposit-result').textContent = `${result.duplicate ? 'Already credited' : 'Deposit credited'}: ${usd(amount)} to ${name}. Payment ID: ${result.paymentId}`;
    announce(`${name === 'buyer' ? 'Buyer' : 'Seller'} deposit confirmed.`);
    await refreshBalances();
  } catch (error) {
    announce(`${error.message} Retry with the same account and amount if needed.`, true);
  } finally { button.disabled = false; }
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
      ? `${quote.filledQuantity} of ${quantity} shares - estimated ${usd(quote.quote)} - average ${usd(quote.weightedAveragePrice)}${quote.insufficientLiquidity ? ' - insufficient liquidity' : ''}`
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
    if (response.ok && accounts.buyer) await refreshDepth();
  } catch {
    $('status-text').textContent = 'Engine unavailable';
  }
}

checkReady();
