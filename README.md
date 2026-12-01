# GOOGLE Trading Engine

A JavaScript trading demo for one stock symbol, **GOOGLE**, priced in **USD**. Includes a browser interface for orders, balances, market depth, quotes, and cancellation. This is a portfolio project, not a real-money exchange.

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

**Local Docker demo:** `compose.yaml` sets `DEMO_RESET_ON_START=true`. Every API start clears the original email API trading history, restores its empty order book, and gives each seeded email account **$50,000 and 10 GOOGLE shares**. User IDs remain stable. Saved username workspaces and their trading history are unaffected by this local reset.

**Deployment:** The reset mode is disabled in production. Render and Neon use the journal and snapshots to recover committed state after a restart. Losing the engine's database lock makes readiness fail until recovery succeeds.

## Browser demo

Open the app locally or on Render and enter a username and password. A new username creates a saved workspace containing a buyer and seller, each funded once with $50,000 and 10 GOOGLE shares. Existing usernames require the correct password and restore their previous balances, orders and market depth. Usernames are case insensitive and use 3 to 32 letters, numbers, underscores or hyphens. Passwords require 10 to 128 characters.

Each username has its own order book. Buyer and Seller are page labels; either account can buy or sell. For a quick trade, place a seller ask for 3 shares at $100, then the buyer bid prepared by the page for 1 share at $105. The fill executes at the resting price of $100. The remaining 2 shares stay open until filled or cancelled.

Browser trading uses PostgreSQL: `workspaces` stores hashed credentials, account IDs, a password version, and a recovery snapshot; `workspace_events` durably stores balance changes, orders, and trades before acknowledgement. The existing matching engine restores a workspace from its snapshot and event journal on first use. Workspace events are separate from the original API's projection tables. Up to 100 markets are cached in memory; idle markets can be evicted and restored from PostgreSQL. They do not expire or lose their data. Reloading requires connecting again; saved balances and orders survive reloads and server restarts. Starting funds are never added again at login.

The **Forgot password?** form requires only the username and a new password. It preserves trading data and invalidates existing JWTs. This is intentionally unverified recovery for simulated demo accounts: anyone who knows a username can reset its password. JWTs last one hour and authorize only the workspace/account they were issued for. Browser credentials do not use `SEED_PASSWORD`. The original email-based API remains separate.

## API

Private routes require `Authorization: Bearer <JWT>`. Use an `Idempotency-Key` header when retrying an order request.

| Route | What it does |
| --- | --- |
| `POST /workspace/connect` | Create a new username or log in to a saved workspace; returns two JWTs |
| `POST /workspace/password` | Reset a demo password using username and newPassword only; revoke old JWTs |
| `/workspace/order`, `/workspace/order/:orderId` | Place, read or cancel orders using workspace JWTs |
| `GET /workspace/orders` | List the token account's saved orders |
| `GET /workspace/balance/:userId` | Read the token account's saved balance |
| `GET /workspace/depth`, `POST /workspace/quote` | Read depth or quote within the authenticated workspace |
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

Prices and payment amounts use at most two decimal places. The payment webhook verifies HMAC-SHA256 over `<x-timestamp>.<raw request body>`, requires a timestamp within five minutes, and records the payment ID to prevent duplicate credits. A cold start can delay a webhook response; a sender should retry with the same event ID.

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

## Deploy to Render and Neon

1. Create a **Free** Neon project in a region close to your Render service. In **Connect**, copy the pooled connection string into `DATABASE_URL` and the direct connection string into `DIRECT_DATABASE_URL`. Use both URLs from the same database and branch, with `sslmode=require`. The direct hostname must not contain `-pooler` because the engine uses a session advisory lock.

2. **Optional: persistent API test accounts.** The public browser demo does not need this step. To prepare funded accounts for testing the persistent API before starting Render, Create a private `.env.deploy.local` in this project with the following values, replacing the placeholders. This file is excluded from Git and Docker builds.

   ```dotenv
   DATABASE_URL=YOUR_NEON_POOLED_URL
   DIRECT_DATABASE_URL=YOUR_NEON_DIRECT_URL
   JWT_SECRET=YOUR_LONG_RANDOM_SECRET
   WEBHOOK_SECRET=YOUR_DIFFERENT_LONG_RANDOM_SECRET
   SEED_PASSWORD=YOUR_DEMO_PASSWORD_AT_LEAST_10_CHARACTERS
   NODE_ENV=development
   DEMO_RESET_ON_START=false
   ```

   Run from PowerShell using Node.js 22 and installed dependencies:

   ```powershell
   npm ci
   node --env-file=.env.deploy.local tools.js seed
   ```

   The command creates tables and persistent API test accounts, credits their initial funds once, then exits. These accounts are separate from visitor demos. `NODE_ENV=development` here permits this explicit one-time seed only; Render must use `production`. Do not run the seed while another engine uses that Neon database. Keep your local Docker `.env` pointing to its existing local database.

3. Push the current code to GitHub and wait for CI to pass. In Render, choose **New > Blueprint**, connect your GitHub repository, select `main`, and use its `render.yaml`. It defines one free Docker web service. Supply the two Neon URLs when prompted. Render generates `JWT_SECRET` and `WEBHOOK_SECRET`; no Render PostgreSQL service is needed.

4. Verify the service settings: `NODE_ENV=production`, `DEMO_RESET_ON_START=false`, health path `/health/ready`, and auto-deploy **Off**. The Dockerfile starts the server using Render's `PORT`. No frontend build command or disk is required.

5. After deployment, open `https://YOUR_SERVICE.onrender.com/health/ready`; expect `{"ready":true}`. Open the service root and connect using a new or existing username and your chosen password. Browser demos do not require seeding; the seed command is only for testing the persistent API. Render restarts preserve data; the local Docker reset behavior does not apply.

For later deploys, this engine's advisory lock can conflict with Render's overlapping old and new instances. Suspend the existing service to release ownership, then resume/deploy after CI passes. Expect downtime during this handover. Free instances sleep after inactivity and may take around a minute to wake; webhook senders should retry using the same event ID.

References: [Render Blueprint settings](https://render.com/docs/blueprint-spec), [Render free service limits](https://render.com/docs/free), and [Neon connection pooling](https://neon.com/docs/connect/connection-pooling).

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

4. Open **http://localhost:10000/**. Choose a username and a password of at least 10 characters, then click **Connect**. If the page is still starting, check `http://localhost:10000/health/ready`.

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
