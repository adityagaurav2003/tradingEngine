CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS events (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  command_id text NOT NULL UNIQUE,
  kind text NOT NULL,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS events_kind_idx ON events(kind,sequence);

CREATE TABLE IF NOT EXISTS snapshots (
  sequence bigint PRIMARY KEY REFERENCES events(sequence),
  state jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS projection_cursor (
  id integer PRIMARY KEY CHECK(id=1),
  sequence bigint NOT NULL DEFAULT 0
);

INSERT INTO projection_cursor(id,sequence) VALUES(1,0) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS balances (
  user_id uuid PRIMARY KEY REFERENCES users(id),
  usd_available bigint NOT NULL DEFAULT 0 CHECK(usd_available>=0),
  usd_reserved bigint NOT NULL DEFAULT 0 CHECK(usd_reserved>=0),
  shares_available bigint NOT NULL DEFAULT 0 CHECK(shares_available>=0),
  shares_reserved bigint NOT NULL DEFAULT 0 CHECK(shares_reserved>=0)
);

CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  side text NOT NULL CHECK(side IN ('bid','ask')),
  price_cents bigint NOT NULL CHECK(price_cents>0),
  quantity bigint NOT NULL CHECK(quantity>0),
  remaining bigint NOT NULL CHECK(remaining>=0),
  status text NOT NULL,
  acceptance_sequence bigint NOT NULL
);

CREATE INDEX IF NOT EXISTS orders_open_idx ON orders(side,price_cents,acceptance_sequence) WHERE status IN ('OPEN','PARTIALLY_FILLED');

CREATE TABLE IF NOT EXISTS trades (
  id uuid PRIMARY KEY,
  buy_order_id uuid NOT NULL REFERENCES orders(id),
  sell_order_id uuid NOT NULL REFERENCES orders(id),
  price_cents bigint NOT NULL,
  quantity bigint NOT NULL,
  event_sequence bigint NOT NULL REFERENCES events(sequence)
);

CREATE TABLE IF NOT EXISTS payment_events (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  amount_cents bigint NOT NULL CHECK(amount_cents>0),
  event_sequence bigint NOT NULL UNIQUE REFERENCES events(sequence)
);

-- Each username owns a saved pair of trading accounts and an isolated market.
CREATE TABLE IF NOT EXISTS workspaces (
  id uuid PRIMARY KEY,
  username text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  buyer_id uuid NOT NULL,
  seller_id uuid NOT NULL,
  auth_version integer NOT NULL DEFAULT 0,
  snapshot_sequence bigint NOT NULL DEFAULT 0,
  snapshot_state jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS workspace_events (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  command_id text NOT NULL,
  kind text NOT NULL,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(workspace_id, command_id)
);
CREATE INDEX IF NOT EXISTS workspace_events_replay_idx ON workspace_events(workspace_id, sequence);
