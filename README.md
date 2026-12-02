# Limit Order Book Trading Engine

A stock trading simulator for Google shares. It matches buy and sell orders using price-time priority, manages account balances, and restores trading state after server restarts.

**[Live Demo](https://tradingengine-b8tg.onrender.com/)**

## Tech Stack

Node.js · Express.js · PostgreSQL · JWT · HMAC-SHA256 · Jest · Supertest · Docker · GitHub Actions

## System Architecture

```mermaid
flowchart TD
    UI[Browser UI] --> API[Express REST API]
    API --> AUTH[Authentication and Validation]
    AUTH --> WM[Workspace Manager]
    WM -->|Write commands| Q[Single-Writer Queue]
    Q --> E[In-Memory Matching Engine]
    WM -->|Read requests| E
    E --> OB[Order Book - Treap and FIFO]
    E --> B[Orders and Balances]
    E -->|Persist events| DB[(PostgreSQL)]
    DB -.->|Snapshot and event replay| E
    API -->|Simulated deposit| WH[Signed Payment Webhook]
    WH -->|Verified payment| Q
```

The application runs as a modular monolith. Each workspace has an independent order book and two trading accounts. A shared command queue serializes trading writes, while PostgreSQL stores the events needed to recover state.

## How an Order Is Processed

```mermaid
flowchart TD
    A[Place Buy or Sell Order] --> B[Validate Request]
    B --> C[Single-Writer Queue]
    C --> D{Sufficient Balance?}
    D -->|No| X[Reject Order]
    D -->|Yes| E[Calculate Matches and Reservations]
    E --> F[Persist Event in PostgreSQL]
    F --> G[Apply Changes to In-Memory State]
    G --> H[Return Order Status]
```

Buy orders match the lowest eligible sell price, and sell orders match the highest eligible buy price. At the same price, the oldest order is matched first. Unfilled quantities remain open unless cancelled or prevented by the self-trade rule.

## Engineering Concepts

| Concept | Implementation |
| --- | --- |
| Order matching | Treap for price levels and FIFO linked lists for orders |
| Concurrency | Bounded single-writer command queue |
| Balance consistency | Integer-based money calculations and balance reservations |
| Durability | PostgreSQL event journal; changes persisted before acknowledgement |
| Crash recovery | Snapshots and event replay |
| Idempotency | Command IDs and payment IDs prevent duplicate processing |
| Isolation | Independent trading workspaces |
| Security | JWT, bcrypt, input validation and HMAC-signed webhooks |

## Crash Recovery

```mermaid
flowchart LR
    A[Server Restart] --> B[Load Latest Snapshot]
    B --> C[Replay Remaining Events]
    C --> D[Restore Orders and Balances]
    D --> E[Resume Trading]
```

If no snapshot exists, the engine replays the full workspace journal.

## Deployment

```mermaid
flowchart LR
    G[GitHub] --> CI[GitHub Actions - Tests and Build]
    CI -.->|Manual deployment| R[Render - Node.js / Docker]
    R <--> N[(Neon PostgreSQL)]
```

## Run Locally

Clone the repository and create a `.env` file from `.env.example`. Set different random values for `JWT_SECRET` and `WEBHOOK_SECRET`.

```bash
docker compose up -d --build
```

Open [http://localhost:10000](http://localhost:10000) and create a workspace.

### Tests

Use an isolated local PostgreSQL database, not the deployed database. Set `TEST_DATABASE_URL` to its connection string, then run:

```bash
npm ci
npm test
```

## Scope

This project focuses on order matching, concurrency, data consistency and crash recovery. It supports one stock symbol and one active application instance. It is not designed for distributed matching or horizontal scaling. A local benchmark script is included, but production load testing has not been performed.

All trades, balances and deposits are simulated. Password reset is demo-only and does not verify account ownership.
