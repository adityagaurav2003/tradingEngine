# GOOGLE Trading Engine

A JavaScript trading demo for one stock symbol, **GOOGLE**, priced in **USD**. The browser page lets you sign in as two demo accounts, place buy and sell orders, view balances and market depth, request quotes, and cancel open orders. This is a portfolio project, not a real-money exchange.

## Technology

- **Frontend:** HTML, CSS, and vanilla JavaScript served by Express
- **Backend:** Node.js and Express
- **Database:** PostgreSQL through the `pg` package
- **Authentication and security:** bcrypt, JWT, Zod, Helmet, and rate limiting
- **Tests:** Jest and Supertest
- **Local environment:** Docker Compose
- **CI and deployment configuration:** GitHub Actions, Render, and Neon

## How trading works

```mermaid
flowchart LR
  Browser[Browser demo / API client] --> API[Express API]
  API --> Queue[Single-writer command queue]
  Queue --> Book[In-memory order book and balances]
  Queue --> Journal[(PostgreSQL event journal)]
  Journal --> Worker[Projection worker]
  Worker --> Tables[(Orders, trades, balances, payments)]
  Journal --> Snapshots[(Recovery snapshots)]
```

The matching engine holds active orders and balances in memory. Price levels use a treap; orders at the same price follow first-in, first-out order. A buy order matches the lowest eligible sell price, and a sell order matches the highest eligible buy price. Trades execute at the **resting order's price**. The price shown on an order card is its *limit price*, which can differ from the trade price.

A buy order reserves enough USD for its unfilled shares at its limit price. A sell order reserves the shares. Partial fills keep the remaining reservation; cancellation releases it. The engine checks available balances to prevent overspending and overselling. It cancels an incoming order's remaining quantity if it would trade with the same account.

The single-writer queue serializes orders, cancellations, funding, and webhook credits. It is bounded at 1,000 pending commands. The book uses expected O(log P) price-level insertion and removal, O(1) order lookup, and O(log P + L + F) matching for P price levels, L crossed levels, and F fills. Depth visits all price levels. Treap priorities use deterministic price hashes, so worst-case height can be O(P).

## Storage and restarts

The application-level event journal records accepted commands in PostgreSQL before the API acknowledges them. It is separate from PostgreSQL's internal WAL. A projection worker updates the orders, trades, balances, and payment tables in sequence. Snapshots are taken every 100 events; normal recovery loads a snapshot and replays later events, or replays the full journal if there is no snapshot. One PostgreSQL advisory lock allows only one active matching engine.

**Local Docker demo:** `compose.yaml` sets `DEMO_RESET_ON_START=true`. Every API start clears trading history, restores an empty order book, and gives each demo account **$50,000 and 10 GOOGLE shares**. It keeps the user records so the account IDs remain stable. This is why `docker compose restart api` returns the interview demo to its starting state.

**Deployment:** The reset mode is disabled in production. Render and Neon use the journal and snapshots to recover committed state after a restart. Losing the engine's database lock makes readiness fail until recovery succeeds.

## Browser demo

Open `http://localhost:10000/` and enter the `SEED_PASSWORD` from your local `.env` file. The page connects `demo1@example.test` and `demo2@example.test`. “Buyer” and “Seller” are page labels; **either account can buy or sell** if it has enough available USD or shares.

For a quick trade, place a seller ask for **3 shares at $100**, then place the buyer bid prepared by the page for **1 share at $105**. The trade executes at **$100**, because the seller's order was resting first. The remaining 2 shares stay open until filled or cancelled. The page shows balances, reserved funds and shares, depth, quotes, and the orders placed during that browser session. A page reload clears its local activity list and requires signing in again.

## API

Private routes require `Authorization: Bearer <JWT>`. Use an `Idempotency-Key` header when retrying an order request.

| Route | What it does |
| --- | --- |
| `POST /auth/register` | Register an account |
| `POST /auth/login` | Return a JWT valid for one hour |
| `POST /order` | Place a bid or ask with `side`, `price`, and integer `quantity` |
| `GET /order/:orderId` | Read one of your orders |
| `DELETE /order/:orderId` | Cancel your open order remainder |
| `GET /balance/:userId` | Read your available and reserved USD and GOOGLE |
| `GET /depth` | Get aggregated bids and asks |
| `POST /quote` | Estimate a buy or sell for an integer `quantity` without placing an order |
| `POST /webhook/payment` | Credit USD for a signed simulated payment event |
| `GET /health/live` | Process liveness |
| `GET /health/ready` | Trading readiness; returns 503 until startup completes |

Prices and payment amounts use at most two decimal places. The payment webhook verifies HMAC-SHA256 over `<x-timestamp>.<raw request body>`, requires a timestamp within five minutes, and records the payment ID to prevent duplicate credits. A cold start can delay a webhook response; a sender should retry with the same event ID. The browser demo does not expose the webhook secret.

## Tests and deployment

`migration.sql` defines users, balances, orders, trades, payment events, the event journal, snapshots, and a projection cursor. `npm run migrate` is repeatable. Tests use a **separate local test database** and cover matching, balances, partial fills, cancellation, concurrent requests, authentication, webhooks, replay, snapshots, and failed commits.

A local benchmark on **28 November 2026** measured the following sample workloads. Results depend on the machine and database:

| Workload | Throughput | Average | p95 | p99 |
| --- | ---: | ---: | ---: | ---: |
| 1,000 in-memory matches | 404,956.7 orders/s | 0.002 ms | 0.003 ms | 0.010 ms |
| 300 durable commands | 156.0 commands/s | 15.345 ms | 53.224 ms | 60.831 ms |

The durable workload includes PostgreSQL commits, queue time, buys, sells, fills, cancellations, and concurrent batches. `npm run benchmark` reruns it against a test database.

GitHub Actions runs `npm ci`, migrations, Jest/Supertest tests, and a Docker build on pushes and pull requests. It does not deploy automatically. For deployment, Render hosts the Docker web service and Neon hosts PostgreSQL. Set `DATABASE_URL` to Neon's pooled URL, `DIRECT_DATABASE_URL` to its direct URL, and add `sslmode=require` to both. Provide `JWT_SECRET` and `WEBHOOK_SECRET` in Render. Deploy manually after CI passes; `render.yaml` provides the service configuration. Overlapping instances cannot both own the matching engine, so stop the old instance before retrying a conflicting deploy.

The project supports one symbol, one currency, and one active engine. It does not include withdrawals, an external payment provider, or real-money safeguards.

## Run locally

1. Install and start **Docker Desktop**.
2. Open PowerShell in the project folder:

   ```powershell
   cd 'D:\my project\tradingEngine'
   Copy-Item .env.example .env
   notepad .env
   ```

   If `.env` already exists, skip the copy. In `.env`, replace `JWT_SECRET` and `WEBHOOK_SECRET` with different long values and set a `SEED_PASSWORD` of at least 10 characters.

3. Start the API and PostgreSQL:

   ```powershell
   docker compose up -d --build
   ```

4. Open **http://localhost:10000/**. Enter your `SEED_PASSWORD` and click **Connect both accounts**. If the page is still starting, check `http://localhost:10000/health/ready`.

Useful commands:

```powershell
docker compose ps           # Check containers
docker compose logs -f api  # View API logs
docker compose restart api  # Reset the local demo to default balances
docker compose down         # Stop the project
```

To run the automated tests, create an isolated database and set its URL in PowerShell:

```powershell
docker compose exec db createdb -U trading trading_test
npm ci
$env:TEST_DATABASE_URL = 'postgres://trading:trading@localhost:5432/trading_test'
npm test
```

The test suite resets the `trading_test` database. Do not point `TEST_DATABASE_URL` at your demo or deployed database.