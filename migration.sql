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
