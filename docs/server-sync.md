# Syncing the restaurant laptop to the hosted server

The restaurant laptop and the hosted server each have their own PostgreSQL database. Changes move both ways. Neither side replaces the other: a newer row is kept, and a row that exists on only one side is copied to the other.

## How it works

- **Every change is recorded.** The `server_sync` migration adds a `sync_capture` trigger to every table. Each insert, update, or delete writes the row into `SyncChange`, in the same transaction as the change itself. Tables added by later migrations get the trigger when the backend starts.
- **Changes wait while offline.** Every 5 seconds the laptop pings the server. When the server answers, the laptop pulls changes made there and then sends its own waiting changes. While the server cannot be reached, laptop changes stay in `SyncChange`, also across restarts, and are sent when it answers again.
- **The first sync fills in missing rows.** The laptop pulls a snapshot from the server and sends its own snapshot back. Rows are inserted where they are missing. Where both sides have the row, the newer `updatedAt` wins. Rows are not deleted on the other side.
- **Later edits travel as changes.** Every few seconds the laptop pulls changes made on the server and writes them locally, then pushes changes made on the laptop. A change that is older than one already recorded on the other side is skipped.
- **Versions must match.** Both databases must have the same migrations applied. If they differ, nothing is sent and the Sync card says which migration each side is at.
- **The server accepts edits.** With `SYNC_ROLE=server`, staff can change data there. Those changes are stored and pulled by the laptop. The server does not import reservation emails; the laptop does, and the imported rows sync up.

Uploaded files under `uploads/` (menu photos, logos, avatars) are not copied. Only database rows are.

## Laptop setup

Add to the laptop backend `.env`, then restart:

```
SYNC_SERVER_URL=https://your-server.example.com/api
SYNC_TOKEN=<long random secret, the same on both sides>
```

`SYNC_SERVER_URL` is the server's API base, the same address the app uses ending in `/api`.

## Server setup

On the server, deploy this backend and frontend, run `npx prisma migrate deploy`, and add to its `.env`:

```
SYNC_ROLE=server
SYNC_TOKEN=<the same secret>
```

Make sure the server's reverse proxy allows request bodies of at least 50 MB on `/api/sync/receive/`, for the first full copy (for nginx: `client_max_body_size 50m;`).

## In the app

Administrators see a **Server sync** card in the sidebar on the laptop: synced, changes waiting, offline, or a problem (hover for the details). Its button syncs now. On the server the card says changes are sent to the restaurant laptop.

## Endpoints

- Laptop, admin sign-in: `GET /api/sync/status`, `POST /api/sync/run` (sync now), `POST /api/sync/full` (send a full copy).
- Server, `Authorization: Bearer <SYNC_TOKEN>`: `GET /api/sync/receive/ping`, `GET /api/sync/receive/snapshot`, `POST /api/sync/receive/pull`, `POST /api/sync/receive/ack`, `POST /api/sync/receive/changes`, `POST /api/sync/receive/full`.
