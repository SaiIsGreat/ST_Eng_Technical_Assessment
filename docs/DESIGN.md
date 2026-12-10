# Design Plan: CSV Collaboration App

Draft, 2026-12-10. The "Why" notes are the answers to give in the interview.

## 1. Stack

| Layer | Choice | Why |
|---|---|---|
| Frontend | React + Vite + TypeScript, TanStack Query | Query handles caching, keeping the previous page visible while the next loads, and refetching when an SSE event says data changed |
| Backend | Node + Express + TypeScript | Required by the brief; Express is small and familiar |
| DB | PostgreSQL 16 | Transactions and row locks for concurrent uploads, `pg_trgm` for substring search |
| Real-time | **SSE** (server→browser) + **REST** (browser→server) | Every user action is already a REST call, so only the server→browser direction needs pushing. SSE is plain HTTP, built into browsers, reconnects by itself, and needs no extra library |
| CSV parsing | `csv-parse` (streaming) | Handles quoted fields, embedded commas/newlines, CRLF, and BOM stripping (`bom: true`) |
| Tests | Vitest + Supertest (server), Vitest + React Testing Library (client) | One test runner for both halves |
| Packaging | Docker Compose: `db`, `server`, `client` (nginx) | One `docker compose up` for the demo |

## 2. Repository layout

```
/client               React app
  src/api/            REST client + SSE hook (useEventStream)
  src/components/     UploadPanel, RecordsTable, EditableRow, SearchBar, ConflictPanel, DiffCard
/server
  src/routes/         uploads, records, conflicts, events
  src/services/       csvParser, validator, differ, uploadService, conflictService, recordService
  src/events/         sseHub (connected clients + broadcast)
  src/db/             pool, migrations/
  test/               unit + integration
docker-compose.yml
README.md
```

Parser, validator and differ are **pure functions** with no DB or HTTP calls, so most edge-case tests are fast unit tests.

## 3. Data model

```sql
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE records (
  id          INTEGER PRIMARY KEY,          -- CSV "id": the unique identifier
  post_id     INTEGER NOT NULL,
  name        TEXT    NOT NULL,
  email       TEXT    NOT NULL,
  body        TEXT    NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,   -- bumped on every change (optimistic concurrency)
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by  TEXT,                         -- client_id of the last editor/resolver
  source_upload_id UUID
);
CREATE INDEX records_search_trgm ON records
  USING gin ((name || ' ' || email || ' ' || body) gin_trgm_ops);

CREATE TABLE uploads (
  id          UUID PRIMARY KEY,
  filename    TEXT NOT NULL,
  client_id   TEXT NOT NULL,                -- which browser tab uploaded it
  status      TEXT NOT NULL,                -- processing | completed | failed
  total_rows  INTEGER DEFAULT 0,
  inserted    INTEGER DEFAULT 0,
  unchanged   INTEGER DEFAULT 0,
  conflicted  INTEGER DEFAULT 0,
  invalid     INTEGER DEFAULT 0,
  errors      JSONB  DEFAULT '[]',          -- first 1,000 [{row, field, message}] + per-type counts
  created_at  TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE upload_rejected_rows (
  upload_id   UUID    NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
  row_number  INTEGER NOT NULL,
  raw         JSONB   NOT NULL,             -- the row as parsed from the file
  error       TEXT    NOT NULL,
  PRIMARY KEY (upload_id, row_number)
);

CREATE TABLE conflicts (
  id            BIGSERIAL PRIMARY KEY,
  record_id     INTEGER NOT NULL REFERENCES records(id),
  upload_id     UUID    NOT NULL REFERENCES uploads(id),
  incoming      JSONB   NOT NULL,           -- the row from the new file
  base_version  INTEGER NOT NULL,           -- records.version when the diff was computed
  status        TEXT    NOT NULL DEFAULT 'pending',
                -- pending | kept_current | took_incoming | superseded
  resolved_by   TEXT,                       -- client_id
  resolved_at   TIMESTAMPTZ,
  UNIQUE (record_id, upload_id)
);
CREATE INDEX conflicts_pending ON conflicts (record_id) WHERE status = 'pending';
```

**Why stage conflicts in their own table and not overwrite?** The brief asks to *detect* conflicts and *show a diff*, which means nothing gets lost until a person decides. The live `records` table always holds the agreed state, and pending changes sit next to it.

## 4. Upload pipeline

```
Browser                       Server                                    DB
  │ POST /api/uploads (multipart, X-Client-Id)
  │──────────────────────────▶ validate file (type, size, non-empty)
  │◀── 202 {uploadId} ─────── create uploads row (status=processing)
  │                           stream-parse → validate rows → batches of 500
  │◀═ SSE upload:progress ═══   per batch: classify + write in one txn ──▶
  │◀═ SSE conflict:detected ═   (to ALL tabs) staged conflicts + diffs
  │◀═ SSE records:changed ═══   (to ALL tabs) so lists refetch
  │◀═ SSE upload:completed ══ summary {inserted, unchanged, conflicted, invalid, errors}
```

**Request flow:** the whole file is parsed and validated while the request is open. A file-level problem gets an immediate `400`/`413`/`415` and nothing is stored. A usable file gets `202 {uploadId, total, invalid, warnings}` straight away, and rows are written in the background with progress over SSE. If the server restarts mid-import, the upload is marked `failed` on startup ("finished batches were kept"), so it never sits in `processing` forever.

**Progress has two phases:**
1. **Transfer:** axios `onUploadProgress` (bytes sent).
2. **Processing:** SSE `upload:progress {processed, total}` after each batch.

On a file this small processing is nearly instant, but the same pipeline works for large files.

### Row classification (per batch, one transaction)

For each valid row, keyed by `id`:

| Case | Action |
|---|---|
| `id` not in DB | **Insert** |
| `id` exists, all fields equal | **Unchanged**: skip and count. Re-uploading the same file is a no-op, not 500 conflicts |
| `id` exists, any field differs | **Conflict**: stage in `conflicts` and leave `records` untouched |
| `id` exists *and already has a pending conflict* with the same incoming values | Skip (dedupe) |

Implementation, safe under concurrent uploads:

```sql
-- 1. Try to insert everything new; first writer wins
INSERT INTO records (...) VALUES ... ON CONFLICT (id) DO NOTHING RETURNING id;
-- 2. Rows not returned already exist: lock them in id order (avoids deadlocks)
SELECT * FROM records WHERE id = ANY($ids) ORDER BY id FOR UPDATE;
-- 3. Compare in code (differ.ts) → insert into conflicts for the ones that differ
```

**Why partial commit (new rows commit, conflicts wait)?** One disputed row shouldn't block 499 good ones. Each upload's summary says exactly what happened to every row.

## 5. Conflict-resolution strategy

### Rules
1. **The unique identifier is `id`.** `postId` repeats (100 distinct values across 500 rows), so it can't be the key.
2. **Conflicts are shared.** Every connected tab sees every pending conflict. This is a collaboration app, so the uploader isn't the only one who cares.
3. **Anyone can resolve, and the first resolution wins.** Each resolve is one transaction that locks the record row, then its pending conflict rows (`FOR UPDATE`), and only then checks the conflict's status. A double click, or two tabs clicking together, can't both get through: the second waits for the lock, sees the conflict already resolved, and gets `409 already_resolved` naming who resolved it, with their outcome.
4. **"Take incoming" needs the version the user was shown.** The request is `{choice: "incoming", expectedVersion}`, where `expectedVersion` is the `currentVersion` from the diff on screen. Under the lock:
   - record already equals the incoming values → close as `superseded` (`200`)
   - record version ≠ `expectedVersion` → `409 stale` with the fresh diff; **nothing is written**. The user decides again against the real current values.
   - otherwise → write the incoming values, `version + 1`, mark `took_incoming`

   **Why the client's version, not a stored one?** An earlier draft compared against a `base_version` stored on the conflict and re-based it when the record changed. That fails a race: if two conflicts on the same record are taken at once, the first resolve re-bases the second, so the second click looks up to date and overwrites a change its user never saw. Comparing against what the user actually saw closes that hole. Tests cover the race.
5. **A record change re-checks its other pending conflicts.** Inside the same transaction:
   - incoming now equals the record → mark `superseded` (auto-closed, shown as such)
   - still differs → stays pending, and every tab gets `conflict:updated` with the fresh diff (nothing to write: the diff is computed live from the record)
6. **"Keep current" never changes the record**, so it goes through even if the record changed meanwhile: the decision "don't apply this upload's value" still holds.
7. **Bulk actions** (`POST /api/uploads/:id/resolve-all {choice}`): every pending conflict from that upload goes through the same rules, each in its own transaction. "Take all incoming" uses the version from when the upload *detected* each conflict (`base_version`), so it never overwrites a record changed after that: those come back counted as `stale` and stay pending for individual review. One `conflict:bulk-resolved` summary event replaces hundreds of per-conflict events, and tabs refetch.
8. **Inline edits follow the same version rule.** See §5a. An inline edit is just another change to a record, so it bumps `version` and triggers rule 5 for any pending upload conflicts on that `id`.

### 5a. Inline editing

**Flow:**
1. User clicks **Edit** on a row. The row switches to inputs pre-filled with the current values and the `version` it was loaded at.
2. **Save** sends `PATCH /api/records/:id` with `{postId, name, email, body, version}`. `id` is not editable: it's the identity used for conflict matching.
3. The server validates the fields with the **same row validator** used for uploads, then:
   ```sql
   UPDATE records SET post_id=$2, name=$3, email=$4, body=$5,
          version = version + 1, updated_at = now(), updated_by = $client
   WHERE id = $1 AND version = $expected_version
   RETURNING *;
   ```
   - 1 row → `200` with the new record; broadcast `records:changed`; re-check pending conflicts on that `id` (rule 5).
   - 0 rows, record exists → `409 {current}`: someone changed it since this user started editing.
   - Record doesn't exist → `404`.
   - Fields identical to current → `200 {result: "unchanged"}`, no version bump, no broadcast (a no-op save isn't a change). This is checked *before* the version, so a stale save that happens to match what's stored succeeds: there is nothing to overwrite.

   In practice this runs as: lock the record (`FOR UPDATE`), compare, update, then lock and re-check its pending conflicts, all in one transaction and in the same lock order as conflict resolution (§5 rule 3).
4. **On 409**, the row stays in edit mode and shows a mini diff of *your edit* vs *their saved version*, with:
   - **Overwrite with mine:** re-send with the new `version` (a deliberate choice, made with their change visible)
   - **Discard mine:** load their version
   - Users can also merge by hand: edit the fields, then save against the new version

**Early warning:** if a `records:changed` event arrives for a row the user is editing, the row immediately shows "Changed by the other session" with the new values, before the user even clicks Save. The 409 is the safety net; the warning is the friendly path.

**Why optimistic, not locking?** Locking a row while someone types needs lock expiry, a heartbeat, and handling of abandoned tabs. Version checks need none of that, never block anyone, and conflicts on a single row are rare. When they happen, the user sees exactly what changed and decides.

**Why reuse the version column?** Upload conflicts, conflict resolutions and inline edits all change records through one rule ("apply only if the version matches"). That gives a single concurrency story to explain, and the three paths can't trample each other.

### Conflict lifecycle

```mermaid
stateDiagram-v2
  [*] --> pending: upload differs from current
  pending --> kept_current: user keeps current
  pending --> took_incoming: user takes incoming (version matches what they saw)
  pending --> pending: version stale → 409 with fresh diff, nothing written
  pending --> superseded: record now equals incoming
```

### Demo scenarios to rehearse

| Scenario | What happens |
|---|---|
| Tab A uploads `data.csv`, then Tab B uploads the same file | All 500 rows unchanged, 0 conflicts |
| Tab B uploads a file with 5 edited rows + 3 new ids | 3 inserted, 5 conflicts; **both** tabs show the diff panel live |
| A and B upload different edits of the same `id` at the same moment | Row locks serialize the batches; two pending conflicts for that `id`, each diffed against current |
| A takes incoming for id 7; B was looking at its own conflict for id 7 | B's card updates in place with a fresh diff (or auto-closes if it now matches) |
| A and B click "resolve" on the same conflict together | One wins; the other gets 409 → toast "Resolved by other session"; both UIs agree within milliseconds |
| A and B both edit row 12 inline; A saves first | A's save succeeds; B's row shows "changed by the other session" at once; if B saves anyway → 409 with A's version and a mini diff; B picks overwrite or discard |
| A edits row 7 inline while B's upload has a pending conflict on row 7 | A's save bumps the version → B's conflict card is re-diffed against A's edit (or auto-closes if they now match) |
| Tab B reloads or loses its connection mid-demo | On reconnect it refetches `GET /api/conflicts?status=pending` and the current page, so nothing is missed |

## 6. Validation (requirement 4)

**File level:** reject the whole file if any of these fail.
- `.csv` extension / `text/csv` type, size ≤ 10 MB, not empty
- UTF-8; BOM stripped (`data.csv` starts with one)
- Header contains `postId,id,name,email,body` (trimmed, any order). Missing column → reject. Extra columns → ignore, with a warning
- At least one data row
- Quoting follows RFC 4180. Malformed quoting (`"x"y`, an unclosed quote, a stray quote inside an unquoted field) rejects the file, with the line number. After a bad quote the parser can't tell where the next record starts, so every later row is suspect, the same reason as a broken header.
- The whole file is parsed and validated **before anything is written**, so a file-level error imports nothing. The 10 MB limit keeps this in memory.

Blank lines, and rows where every cell is blank (spreadsheet exports often end with `,,,,` rows), are skipped silently. Line numbers in errors are file lines (header = line 1), counted from where a record *starts*, even when earlier fields contained line breaks.

**Row level:** skip the bad row, keep going, and report `{row, field, message}`.
- Column count matches the header
- `id`, `postId`: positive integers
- `name`, `email`, `body`: non-empty after trim, length caps (e.g. 255 / 255 / 10 000)
- `email`: basic format check
- Duplicate `id` **within the same file**: keep the first, report the later ones

**Why skip and report, not reject the file?** On a 100,000-row file, making the user fix every bad row before anything imports is hostile. Good rows go in, and bad rows come back as a precise to-do list. Header problems still reject the whole file, because a broken header means every row would be misread.

**Making the report usable at scale:**
- **Downloadable error file:** `GET /api/uploads/:id/errors.csv` returns the rejected rows *as they appeared in the file*, plus `row` and `error` columns. The user fixes just those rows and uploads that small file. Rows already imported count as unchanged, so re-uploading the full corrected file is also safe.
- **Bounded storage:** `uploads.errors` keeps the first 1,000 errors in detail plus total counts per error type (e.g. "2,314 × invalid email"), so a badly broken file can't bloat the DB or the UI. The raw rejected rows go to an `upload_rejected_rows` table so the error file stays complete.
- **Summary first:** the upload dialog leads with counts (inserted / unchanged / conflicted / invalid), then errors grouped by type, then a paginated row list.
- **Sanity warning:** if more than 50% of rows are invalid, the summary warns "This may be the wrong file". Valid rows are still imported, but the warning stands out.

**Email case:** compared exactly, so `A@x.com` → `a@x.com` shows up as a conflict. Why:
- **The app stores what the file says.** It's a data tool, not a mail system. If someone uploads a file with different casing, that is a real difference in the data, and silently lowercasing would change values without telling anyone.
- **The standard allows case-sensitive mailboxes.** RFC 5321 says the part before `@` *may* be case-sensitive (the domain never is). Gmail and Outlook ignore case, but the app can't assume every address belongs to such a provider.
- **The cost is small:** a case-only change produces a conflict card that the diff makes obvious, and the user resolves it in one click.

**Normalization:** trim surrounding whitespace on ingest so the diff doesn't flag whitespace-only changes. `body` keeps its literal `\n` sequences in storage (faithful to the source) and the UI renders them as line breaks.

## 7. API

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/uploads` | multipart `file`; header `X-Client-Id` → `202 {uploadId}` |
| GET | `/api/uploads/:id` | status + summary + row errors |
| GET | `/api/uploads/:id/errors.csv` | rejected rows + `row`, `error` columns, ready to fix and re-upload |
| GET | `/api/records?page=1&pageSize=20&q=` | paginated list/search → `{items, total, page, pageSize}` (each item includes `version`) |
| PATCH | `/api/records/:id` | inline edit `{postId, name, email, body, version}` → 200 / 400 / 404 / 409 `{current}` |
| GET | `/api/conflicts?status=pending` | pending conflicts with `{current, incoming, changedFields}` |
| POST | `/api/conflicts/:id/resolve` | `{choice: "current" \| "incoming", expectedVersion}` → 200 / 409 `already_resolved` / 409 `stale` |
| POST | `/api/uploads/:id/resolve-all` | bulk resolve |
| GET | `/api/events` | SSE stream |
| GET | `/api/health` | for the compose healthcheck |

### SSE events

| Event | Payload | Client reaction |
|---|---|---|
| `upload:started` | `{uploadId, filename, clientId, total, invalid}` | other tabs can show "Tab A is uploading…" |
| `upload:progress` | `{uploadId, clientId, processed, total}` | progress bar (uploader's tab) |
| `upload:failed` | `{uploadId, clientId, message}` | error toast |
| `upload:completed` | summary | toast + summary dialog |
| `conflict:detected` | `{uploadId, filename, by, count}` | open ConflictPanel in every tab; it fetches `GET /api/conflicts` (events carry counts, not row lists, so a 100k-row upload can't produce a giant event) |
| `conflict:updated` | conflict with fresh diff | replace card |
| `conflict:resolved` | `{id, recordId, uploadId, status, by}` | remove card ("resolved by …") |
| `conflict:bulk-resolved` | `{uploadId, choice, by, resolved, superseded, stale, alreadyResolved}` | refetch conflicts |
| `records:changed` | `{by, source: "upload" \| "edit" \| "resolve", uploadId?, ids?}` (`ids` for edits/resolves only) | invalidate the records query → refetch the current page; if a changed id is being edited in this tab, show the "changed by the other session" warning |

SSE details: each event gets an `id:`; send a `:ping` comment every 20 s; set `X-Accel-Buffering: no`; exclude the route from compression; one stream per tab. `client_id` is a UUID kept in `sessionStorage`, so two tabs count as two collaborators. There is no login: authentication is out of scope and the README says so.

## 8. Frontend

- **Layout:** upload panel (top), search + paginated table (main), ConflictPanel drawer that slides in when conflicts exist (badge with count).
- **Responsiveness:**
  - search debounced 300 ms
  - stale requests cancelled with `AbortController`
  - TanStack Query `placeholderData: keepPreviousData` so the table never blanks
  - pagination done on the server
  - loading states on the table and buttons
- **DiffCard:** a field / current / incoming table with changed fields highlighted (word-level diff for `body`), uploader label, timestamp, and **Keep current** / **Take incoming** buttons. Disabled while a request is in flight; handles 409 gracefully.
- **EditableRow:** Edit / Save / Cancel; client-side validation mirrors the server's (server stays authoritative); Save disabled while in flight; recently changed rows briefly highlighted so the other tab's edits are visible.
- **Live updates:** `records:changed` refetches the current page without jumping back to page 1. A row in edit mode keeps the user's unsaved input when the refetch lands, and only the warning banner appears.

## 9. Search

`ILIKE '%q%'` over `name`, `email`, `body`, backed by the `pg_trgm` GIN index, so substring matches (part of an email address, part of a word) work. A purely numeric `q` also matches `id` / `postId` exactly. Results are paginated the same way as the list.

**Why trigram and not full-text search (`tsvector`)?** Users search for emails and fragments. Full-text search tokenizes and stems words, which handles `Eliseo@gard` poorly.

## 10. Testing plan (requirement 2)

**Unit (pure):**
- `csvParser`: BOM, quoted commas, embedded real newlines, literal `\n`, CRLF vs LF, empty file, header only, trailing blank line, unicode
- `validator`: each rule above, plus boundary lengths, `id=0`, negative ids, `"1.5"`, `" 12 "`, missing/extra/reordered headers, duplicate ids within the file
- `differ`: identical rows, one field changed, all fields changed, whitespace-only differences (should match after normalization), case differences in email
- `classify`: new / unchanged / conflict / duplicate-pending
- `sseHub`: register, broadcast, cleanup when a client disconnects

**Integration (Supertest + real Postgres via the compose test DB):**
- upload `data.csv` → 500 inserted; re-upload → 500 unchanged
- modified file → correct conflict count and diffs
- two concurrent uploads of the same new ids → exactly one insert per id, the rest conflicts, no deadlock
- file with a mix of valid and invalid rows → valid rows imported, invalid rows reported with correct row numbers; `errors.csv` round-trips (fix it, upload it → rows imported)
- more than 1,000 invalid rows → detail capped, counts exact; header-only problems → whole file rejected, nothing imported
- double resolve → one 200, one 409
- stale `base_version` → re-diff, no overwrite
- resolving one conflict supersedes or updates its siblings
- pagination bounds (page 0, a page past the end, pageSize caps), search with SQL wildcard characters (`%`, `_`) escaped
- inline edit: success bumps version; stale version → 409 with current; two concurrent PATCHes with the same version → one 200, one 409; invalid fields → 400 with field errors; unknown id → 404; attempt to change `id` → ignored/400; no-op save → no version bump
- inline edit vs pending upload conflict: edit re-diffs the conflict, or supersedes it when values now match

**Client (RTL):** upload progress rendering, the search debounce sends one request, DiffCard highlights changed fields, 409 shows the toast, EditableRow keeps unsaved input on refetch and shows overwrite/discard on 409.

## 11. Docker Compose

- `db`: `postgres:16-alpine`, volume, `pg_isready` healthcheck
- `server`: builds `/server`, waits for `db` to be healthy, runs migrations on start, exposes 3000 internally
- `client`: multi-stage build → nginx serving the static app and proxying `/api` to `server` (`proxy_buffering off` for `/api/events`)
- One public port: `http://localhost:8080`

## 12. Schedule (3 days)

| Day | Deliverables |
|---|---|
| 1 | Scaffold both apps + compose + migrations; parser, validator, upload (no conflicts yet), list, search; unit tests for parser/validator |
| 2 | Differ, classification, conflicts table, SSE hub, ConflictPanel/DiffCard, resolve flow + concurrency rules, inline edit (PATCH + EditableRow); integration tests |
| 3 | Edge-case polish, client tests, README, sample conflict CSVs for the demo, two-tab rehearsal |

## 13. Open questions

1. ~~Inline row editing?~~ **Decided: yes** (§5a).
2. ~~Invalid rows?~~ **Decided: skip and report** (§6), with a downloadable error file.
3. ~~Email case?~~ **Decided: exact compare** (see §6, "Email case"). Original question:  treat `A@x.com` vs `a@x.com` as a change (this plan: yes, exact compare) or normalize to lowercase?
