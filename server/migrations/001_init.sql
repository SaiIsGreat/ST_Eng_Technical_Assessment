-- Schema from docs/DESIGN.md §3 and §6.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE uploads (
  id          UUID PRIMARY KEY,
  filename    TEXT NOT NULL,
  client_id   TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('processing', 'completed', 'failed')),
  total_rows  INTEGER NOT NULL DEFAULT 0,
  inserted    INTEGER NOT NULL DEFAULT 0,
  unchanged   INTEGER NOT NULL DEFAULT 0,
  conflicted  INTEGER NOT NULL DEFAULT 0,
  invalid     INTEGER NOT NULL DEFAULT 0,
  errors      JSONB   NOT NULL DEFAULT '[]',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE records (
  id               INTEGER PRIMARY KEY,
  post_id          INTEGER NOT NULL,
  name             TEXT    NOT NULL,
  email            TEXT    NOT NULL,
  body             TEXT    NOT NULL,
  version          INTEGER NOT NULL DEFAULT 1,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by       TEXT,
  source_upload_id UUID REFERENCES uploads(id) ON DELETE SET NULL
);

-- Substring search over name/email/body (DESIGN.md §9). Queries must use the
-- same expression for the index to apply.
CREATE INDEX records_search_trgm ON records
  USING gin ((name || ' ' || email || ' ' || body) gin_trgm_ops);

CREATE TABLE upload_rejected_rows (
  upload_id   UUID    NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
  row_number  INTEGER NOT NULL,
  raw         JSONB   NOT NULL,
  error       TEXT    NOT NULL,
  PRIMARY KEY (upload_id, row_number)
);

CREATE TABLE conflicts (
  id            BIGSERIAL PRIMARY KEY,
  record_id     INTEGER NOT NULL REFERENCES records(id),
  upload_id     UUID    NOT NULL REFERENCES uploads(id),
  incoming      JSONB   NOT NULL,
  base_version  INTEGER NOT NULL,
  status        TEXT    NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'kept_current', 'took_incoming', 'superseded')),
  resolved_by   TEXT,
  resolved_at   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (record_id, upload_id)
);
CREATE INDEX conflicts_pending ON conflicts (record_id) WHERE status = 'pending';
