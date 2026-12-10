# CSV Collaboration

A web app for uploading CSV data into a shared database, then browsing, searching and editing it with other people in real time. When an upload changes records that already exist, every open browser tab sees a live diff of the changes, and anyone can decide which version to keep. The decision shows up in every other tab within milliseconds.

- **Frontend:** React 19 + TypeScript (Vite), TanStack Query
- **Backend:** Node 22 + Express 5 + TypeScript
- **Database:** PostgreSQL 16
- **Real-time:** Server-Sent Events from server to browser, REST from browser to server

The original brief is in [docs/ASSIGNMENT.md](docs/ASSIGNMENT.md). The full design, including why each decision was made, is in [docs/DESIGN.md](docs/DESIGN.md).

---

## Quick start

You need Docker with Docker Compose v2. Nothing else is required.

```bash
docker compose up --build
```

Open **http://localhost:8080**. Then upload [`data.csv`](data.csv) from the left panel, or with:

```bash
curl -F file=@data.csv http://localhost:8080/api/uploads
```

To stop the stack:

```bash
docker compose down
```

To stop it and also delete the database:

```bash
docker compose down -v
```

| Service | What it runs | Port |
|---|---|---|
| `client` | nginx serving the built React app and proxying `/api` to the server | **8080** (public) |
| `server` | Node API; applies database migrations on startup | 3000 (internal only) |
| `db` | PostgreSQL 16 with a named volume | 5433 on `127.0.0.1` only, for tests and `psql` |

---

## Two-tab conflict demo

1. Open http://localhost:8080 in **two browser windows** side by side. Each window gets its own name, shown in the top bar (for example `you are tab-3f9a`).
2. In window A, upload `data.csv`. Window B's table fills in, and B shows "tab-… imported 500 new records".
3. In window A, upload [`samples/data-edits.csv`](samples/data-edits.csv). That file contains:
   - 4 edited rows: a changed name, a changed body, an email whose case changed, and a changed postId
   - 1 unchanged row
   - 2 new rows
   - 1 invalid row
4. **Both windows** open the conflict panel with no page refresh. Each card shows what's stored next to what was uploaded, with the changed fields (and changed words in the body) highlighted.
5. While those are pending, upload [`samples/data-edits-tab2.csv`](samples/data-edits-tab2.csv) in window B. That puts a second, different edit on records 1 and 2.
6. Resolve a card in one window: it disappears from the other window, with a toast saying who resolved it.
7. On record 1, click **Take uploaded** in both windows at the same time. One wins. The other card shows "This record changed since you looked" with the fresh diff, and nothing is overwritten.
8. Open a record for inline editing (**Edit**) in both windows, then save in one. The other window warns "Changed by tab-…" and keeps the unsaved input. Saving there anyway gets a choice: **Overwrite with mine** or **Discard mine**.

---

## Features (mapped to the brief)

| Requirement | How it's met |
|---|---|
| 1. Upload CSV with progress, stored in a DB | Drag-and-drop or file picker. Two progress bars: bytes sent, then rows written, streamed over SSE. Rows are written to Postgres in 500-row transactions. |
| 2. List with pagination | Paging happens in the database (`LIMIT`/`OFFSET`), with page size 10 to 100. The browser only ever holds one page. |
| 3. Responsive search | Search waits 300 ms after typing stops, then sends one request. Stale requests are cancelled, and the previous page stays visible while the next loads. The match is a case-insensitive substring over name, email and body, backed by a `pg_trgm` index. A number also matches `id` / `postId` exactly. |
| 4. Proper handling and checks | File-level problems reject the whole file and store nothing: wrong type, over 10 MB, empty, missing or duplicate columns, malformed quoting. Row-level problems skip just that row and report it with a line number: bad ids, missing fields, invalid email, too long, duplicate id within the file, broken encoding. The rejected rows can be downloaded as a CSV, fixed and re-uploaded. |
| 5. Real-time collaboration and conflicts | Uploads that change existing ids create *pending conflicts*; nothing is overwritten. Every tab gets a live diff panel. Anyone can keep the stored or the uploaded version, one record at a time or in bulk, and every tab updates within milliseconds. Inline editing uses the same rules. |

---

## Conflict resolution strategy

Full rules, trade-offs and rejected alternatives are in [docs/DESIGN.md §5](docs/DESIGN.md#5-conflict-resolution-strategy).

- **Identity is the CSV `id` column.** `postId` repeats (100 distinct values across 500 rows), so it can't be the key.
- **Each row of an upload is one of:** inserted (new id), unchanged (identical, skipped), a **conflict** (different values, staged in a `conflicts` table while the record stays as it was), or already pending (the same change is already waiting).
- **Values are trimmed and otherwise compared exactly.** Whitespace-only differences don't count; case does, because the app stores what the file says.
- **Conflicts are shared.** Every tab sees every pending conflict, and anyone can resolve it.
- **The first click wins.** Each resolve locks the record and then its conflicts before checking the status, so a double click or two tabs clicking together can't both succeed. The second gets `409 already_resolved`, naming who resolved it.
- **No overwriting unseen changes (optimistic concurrency).** Every record has a `version`. "Take uploaded" and inline saves send the version the user was shown, and apply only if the record is still at that version. Otherwise the server answers `409 stale` with the fresh state and the user decides again.
- **A change re-checks the record's other conflicts.** Any whose uploaded values now match are closed as superseded; the rest get a refreshed diff in every tab.
- **Same lock order everywhere** (record, then its conflicts) for uploads, resolves and edits, so they can't deadlock each other.
- **New rows import even when others conflict.** One disputed row doesn't block the rest.

Integration tests run these races against real Postgres: two uploads of the same new ids, two tabs resolving one conflict, eight simultaneous clicks, two conflicts on one record taken from the same diff, and an edit racing a resolve.

---

## Running the tests

| Suite | Command | Needs |
|---|---|---|
| Server unit tests: parser, validator, differ, SSE hub, query parsing, config | `cd server && npm ci && npm test` | Node 22 |
| Server integration tests: HTTP routes against real Postgres, including concurrency | `cd server && npm run test:integration` | the compose database: `docker compose up -d db` |
| Client tests: components, hooks and helpers (Testing Library) | `cd client && npm ci && npm test` | Node 22 |

The integration tests create and use a separate `csvapp_test` database on `127.0.0.1:5433`, so they never touch the app's data. Point them elsewhere with `TEST_DATABASE_URL`.

---

## Local development (without building images)

```bash
docker compose up -d db
```

```bash
cd server && npm ci && npm run dev
```

The server listens on :3000 and connects to `localhost:5433` by default.

```bash
cd client && npm ci && npm run dev
```

Open http://localhost:5173. Vite proxies `/api` to :3000.

### Configuration

| Variable | Default | Used by |
|---|---|---|
| `PORT` | `3000` | server |
| `DATABASE_URL` | `postgres://csvapp:csvapp@localhost:5433/csvapp` | server (compose sets it to the `db` service) |
| `TEST_DATABASE_URL` | `postgres://csvapp:csvapp@localhost:5433/csvapp_test` | integration tests |

---

## API

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/uploads` | multipart `file`. Returns `202 {uploadId, total, invalid, warnings}`, or `400`/`413`/`415` for file-level problems |
| `GET` | `/api/uploads/:id` | status, counts, row errors (first 1,000 in detail, exact counts per type) |
| `GET` | `/api/uploads/:id/errors.csv` | rejected rows as uploaded, plus `line` and `error` columns |
| `POST` | `/api/uploads/:id/resolve-all` | `{choice: "current" \| "incoming"}`: bulk resolve one upload's conflicts |
| `GET` | `/api/records?page=&pageSize=&q=` | paginated list and search |
| `GET` | `/api/records/:id` | one record |
| `PATCH` | `/api/records/:id` | inline edit `{postId, name, email, body, version}`. Returns `200`, `400`, `404`, or `409 stale` with the current record |
| `GET` | `/api/conflicts?page=&pageSize=&uploadId=` | pending conflicts with stored and uploaded values and changed fields |
| `POST` | `/api/conflicts/:id/resolve` | `{choice, expectedVersion}`. Returns `200`, `409 already_resolved` or `409 stale` |
| `GET` | `/api/events?clientId=` | SSE stream: `upload:*`, `records:changed`, `conflict:detected/updated/resolved/bulk-resolved` |
| `GET` | `/api/health` | `200` when the database is reachable, `503` when it isn't |

Requests can send `X-Client-Id` (the tab's name). It only labels who did what; it's not authentication.

---

## Project structure

```
client/               React app (Vite); nginx config for the container
  src/api/            typed API client, server event types
  src/components/     UploadPanel, RecordsTable, EditableRow, ConflictPanel, DiffCard, Toasts
  src/hooks/          useEventStream (SSE), useUploadActivity, useDebouncedValue
  src/lib/            client-side validation, word diff, formatting
server/
  migrations/         SQL schema, applied in order on startup
  src/routes/         uploads, records, conflicts, events
  src/services/       csvParser, validator, differ, uploadService, conflictService, recordService
  src/events/         SseHub (connected tabs + broadcast)
  test/               unit tests; test/integration/ runs against Postgres
samples/              conflicting edit files for the two-tab demo
docs/                 DESIGN.md (design and rationale), ASSIGNMENT.md (brief)
docker-compose.yml
```

---

## Known limitations and next steps

- **No authentication.** Tabs are identified by a random per-page-load name. Real users would need login, and probably permissions on who may resolve conflicts.
- **One server instance.** The SSE hub lives in memory, so running several server replicas would need Postgres `LISTEN/NOTIFY` or Redis pub/sub to share events between them.
- **`OFFSET` pagination** gets slower on very deep pages. Keyset pagination (`WHERE id > last_id`) would fix that if the data grew to millions of rows.
- **Uploads are parsed in memory.** That is bounded by the 10 MB limit. Much larger files would need streaming to a temporary file first.
- **Short searches** (one or two characters) can't use the trigram index and fall back to a sequential scan. That's fine at this size.
- **`errors.csv` writes cells exactly as uploaded.** A cell starting with `=` could be treated as a formula when opened in a spreadsheet; escaping that would change the data on re-upload, so it's left as-is.

---

## Troubleshooting

- **Port 8080 or 5433 is already in use:** change the left-hand side of the `ports:` entry in `docker-compose.yml`.
- **`permission denied ... docker.sock` on Linux/WSL:** run `sudo usermod -aG docker $USER`, then open a new terminal.
- **The top bar shows "Reconnecting…":** the browser lost its SSE connection. It retries every 3 seconds and refetches everything once it's back.
