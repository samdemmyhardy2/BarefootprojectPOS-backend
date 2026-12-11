import { ConflictException, HttpException, Injectable, Logger, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { gzipSync } from 'node:zlib';
import { PrismaService } from '../../utils/prisma/prisma.service';
import { applyRemoteChange, dropAdoptedChangesSql, dropBlockedOrderChildren, mergeSnapshotSql, newOrderNumberState, prepareOrderSnapshot } from './sync-sql';
import { quote, schemaVersion, syncRole, syncTables } from './sync-tables';

const TICK_MS = 5_000;
const IDLE_PING_MS = 60_000;
const BATCH = 500;
const FULL_KEY = 'fullSyncedAt';
const MERGED_KEY = 'twoWayMergedAt';
const CURSOR_KEY = 'serverChangeCursor';

type Change = { id: string; table: string; op: 'U' | 'D'; row: Record<string, unknown>; createdAt: string };
type RemoteChange = Change;
type Snapshot = { cursor: string; tables: { name: string; rows: Record<string, unknown>[] }[] };

/**
 * Runs on the restaurant laptop. Changes made here are pushed to the hosted server. Changes made on the server are
 * pulled and written here. A newer row is kept; a full copy no longer wipes the other side.
 */
@Injectable()
export class SyncPushService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SyncPushService.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;
  private online: boolean | null = null;
  private lastPingAt: Date | null = null;
  private lastPushAt: Date | null = null;
  private lastPullAt: Date | null = null;
  private lastError: string | null = null;
  private twoWay: boolean | null = null;
  private twoWayRetryAt = 0;

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit() {
    await this.prisma.$executeRawUnsafe('SELECT sync_install_triggers()').catch((error: unknown) => this.logger.warn(`Could not install sync triggers: ${error instanceof Error ? error.message : String(error)}`));
    const role = syncRole();
    if (role === 'off') {
      await this.prisma.syncChange.deleteMany().catch(() => undefined);
      return;
    }
    if (role === 'server') {
      this.logger.log('Server sync is on: changes made here are sent to the restaurant laptop.');
      return;
    }
    this.logger.log(`Server sync is on: exchanging changes with ${this.serverUrl()}.`);
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private serverUrl() {
    return (process.env.SYNC_SERVER_URL ?? '').trim().replace(/\/+$/, '');
  }

  private async request<T>(path: string, init: RequestInit = {}, timeoutMs = 10_000) {
    const response = await fetch(`${this.serverUrl()}/sync/receive/${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: `Bearer ${process.env.SYNC_TOKEN?.trim() ?? ''}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await response.json().catch(() => null) as (T & { message?: unknown; outOfSync?: unknown }) | null;
    if (!response.ok) {
      const message = Array.isArray(body?.message) ? body.message.join(', ') : typeof body?.message === 'string' ? body.message : `HTTP ${response.status}`;
      throw new ServerError(message, response.status, body?.outOfSync === true);
    }
    return body as T;
  }

  private send<T>(path: string, payload: unknown, timeoutMs: number) {
    return this.request<T>(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }, body: gzipSync(JSON.stringify(payload)) }, timeoutMs);
  }

  private async pending() {
    return this.prisma.syncChange.count();
  }

  private async state(key: string) {
    return (await this.prisma.syncState.findUnique({ where: { key } }))?.value ?? null;
  }

  private async saveState(key: string, value: string) {
    await this.prisma.syncState.upsert({ where: { key }, create: { key, value }, update: { value } });
  }

  async status() {
    const role = syncRole();
    if (role !== 'client') return { role };
    let host = this.serverUrl();
    try { host = new URL(host).host; } catch { /* Shown as configured. */ }
    return {
      role,
      server: host,
      online: this.online,
      syncing: this.running !== null,
      pending: await this.pending(),
      fullSyncedAt: await this.state(FULL_KEY),
      lastPingAt: this.lastPingAt,
      lastPushAt: this.lastPushAt,
      lastPullAt: this.lastPullAt,
      lastError: this.lastError,
    };
  }

  private async tick() {
    if (this.running) return;
    try {
      const idle = (await this.pending()) === 0 && (await this.state(MERGED_KEY)) !== null;
      if (idle && this.lastPingAt && Date.now() - this.lastPingAt.getTime() < IDLE_PING_MS) return;
      await this.sync(false);
    } catch {
      // The error is kept in lastError and shown in the app.
    }
  }

  /** Pings the server, pulls its changes, then sends changes made on this laptop. */
  sync(full: boolean, pingOnly = false) {
    this.running ??= this.run(full, pingOnly).finally(() => { this.running = null; });
    return this.running.then(() => this.status());
  }

  private async run(full: boolean, pingOnly: boolean) {
    if (syncRole() !== 'client') throw new ServiceUnavailableException('Server sync is not configured on this backend.');
    try {
      const server = await this.request<{ schema: string }>('ping', {}, 5_000).catch((error: unknown) => {
        if (error instanceof ServerError && error.status === 404) throw new ServerError(`No sync endpoint at ${this.serverUrl()}. SYNC_SERVER_URL must be the server's API address, ending in /api, and the server needs SYNC_ROLE=server.`, 404);
        throw error;
      });
      this.online = true;
      this.lastPingAt = new Date();
      const version = await schemaVersion(this.prisma);
      if (server.schema !== version) throw new ConflictException(`The server database is at migration ${server.schema || 'none'} but this laptop is at ${version || 'none'}. Run the same migrations on the server.`);
      if (pingOnly) { this.lastError = null; return; }
      if (full || !(await this.state(MERGED_KEY))) await this.reconcile(version);
      await this.pullRemote();
      try {
        await this.pushChanges(version);
      } catch (error) {
        if (!(error instanceof ServerError && error.outOfSync)) throw error;
        this.logger.warn(`${error.message} Pulling the server copy instead of replacing it.`);
        await this.pullRemote();
        await this.reconcile(version);
        await this.pushChanges(version);
      }
      this.lastError = null;
    } catch (error) {
      if (!(error instanceof ServerError) && !(error instanceof ConflictException)) this.online = false;
      this.lastError = error instanceof Error ? error.message : 'Sync failed';
      if (this.online === false) this.lastError = `The server cannot be reached. Changes are kept on this laptop and sent when it answers. (${this.lastError})`;
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException(this.lastError);
    }
  }

  /** Writes the server's current rows onto this laptop, then fills the server with rows that exist only here. */
  private async reconcile(version: string) {
    if (this.twoWay === false && Date.now() < this.twoWayRetryAt) return;
    let remote: Snapshot;
    try {
      remote = await this.request<Snapshot>('snapshot', {}, 300_000);
    } catch (error) {
      if (error instanceof ServerError && error.status === 404) {
        this.twoWay = false;
        this.twoWayRetryAt = Date.now() + 60_000;
        this.logger.warn('The hosted server does not exchange changes yet. Update it before server edits can reach this laptop.');
        if (!(await this.state(FULL_KEY))) await this.pushFull(version);
        return;
      }
      throw error;
    }
    this.twoWay = true;
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL sync.disabled = 'on'`);
      const incoming = new Map(remote.tables.map((table) => [table.name, table.rows]));
      const orderNumbers = newOrderNumberState();
      const blockedOrders = new Set<string>();
      for (const table of await syncTables(tx)) {
        const rows = incoming.get(table.name) ?? [];
        for (let at = 0; at < rows.length; at += BATCH) {
          const slice = rows.slice(at, at + BATCH);
          if (!slice.length || !table.primaryKey.length) continue;
          if (table.name === 'Order') await prepareOrderSnapshot(tx, slice, orderNumbers, true, blockedOrders);
          const payload = dropBlockedOrderChildren(table, slice, blockedOrders);
          if (!payload.length) continue;
          await tx.$executeRawUnsafe(mergeSnapshotSql(table), JSON.stringify(payload));
          if (table.columns.includes('updatedAt')) await tx.$executeRawUnsafe(dropAdoptedChangesSql(table), JSON.stringify(payload));
        }
      }
      if (blockedOrders.size) this.logger.log(`Left out ${blockedOrders.size} old orders. An existing order id was updated, and an older order was not created again.`);
    }, { timeout: 300_000, maxWait: 30_000 });
    await this.pushMerge(version);
    if (/^\d+$/.test(remote.cursor)) {
      await this.send('ack', { through: remote.cursor }, 60_000);
      await this.saveState(CURSOR_KEY, remote.cursor);
    }
    const now = new Date().toISOString();
    await this.saveState(MERGED_KEY, now);
    await this.saveState(FULL_KEY, now);
    this.lastPullAt = new Date();
    this.logger.log('Merged the server copy into this laptop. Newer rows were kept on each side.');
  }

  /** Pulls changes made on the server and writes them here. */
  private async pullRemote() {
    if (this.twoWay === false && Date.now() < this.twoWayRetryAt) return;
    try {
      for (;;) {
        const after = (await this.state(CURSOR_KEY)) ?? '0';
        const page = await this.send<{ changes: RemoteChange[] }>('pull', { after }, 120_000);
        if (!page.changes.length) return;
        await this.prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL sync.disabled = 'on'`);
          const known = new Map((await syncTables(tx)).map((table) => [table.name, table]));
          const orderNumbers = newOrderNumberState();
          const blockedOrders = new Set<string>();
          for (const change of page.changes) {
            const table = known.get(change.table);
            if (table && (change.op === 'U' || change.op === 'D')) await applyRemoteChange(tx, table, change, orderNumbers, true, blockedOrders);
          }
          if (blockedOrders.size) this.logger.log(`Left out ${blockedOrders.size} old orders. An existing order id was updated, and an older order was not created again.`);
        }, { timeout: 120_000 });
        const cursor = page.changes[page.changes.length - 1]?.id ?? after;
        if (/^\d+$/.test(cursor)) {
          await this.send('ack', { through: cursor }, 60_000);
          await this.saveState(CURSOR_KEY, cursor);
        }
        this.lastPullAt = new Date();
        this.twoWay = true;
      }
    } catch (error) {
      if (error instanceof ServerError && error.status === 404) {
        this.twoWay = false;
        this.twoWayRetryAt = Date.now() + 60_000;
        this.logger.warn('The hosted server does not send its changes yet. Update it so edits made there also change this laptop.');
        return;
      }
      throw error;
    }
  }

  /** Sends rows that the server is missing, or that are newer here. Does not delete server-only rows. */
  private async pushMerge(version: string) {
    const snapshot = await this.snapshotTables();
    await this.send('full', { schema: version, tables: snapshot.tables }, 300_000);
    this.lastPushAt = new Date();
  }

  /** First copy, used only when the hosted server has not been updated to two-way sync. */
  private async pushFull(version: string) {
    const snapshot = await this.prisma.$transaction(async (tx) => {
      const ids = (await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT id::text AS id FROM "SyncChange"`)).map((row) => row.id);
      const tables: { name: string; rows: Record<string, unknown>[] }[] = [];
      for (const table of await syncTables(tx)) {
        const [result] = await tx.$queryRawUnsafe<{ rows: Record<string, unknown>[] }[]>(`SELECT coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) AS rows FROM ${quote(table.name)} t`);
        tables.push({ name: table.name, rows: result.rows });
      }
      return { ids, tables };
    }, { isolationLevel: 'RepeatableRead', timeout: 120_000 });
    const result = await this.send<{ rows: number }>('full', { schema: version, tables: snapshot.tables }, 300_000);
    for (let at = 0; at < snapshot.ids.length; at += 5_000) await this.prisma.$executeRawUnsafe(`DELETE FROM "SyncChange" WHERE id = ANY($1::bigint[])`, snapshot.ids.slice(at, at + 5_000));
    await this.saveState(FULL_KEY, new Date().toISOString());
    this.lastPushAt = new Date();
    this.logger.log(`Sent a full copy to the server: ${result.rows} rows.`);
  }

  private async snapshotTables() {
    return this.prisma.$transaction(async (tx) => {
      const tables: { name: string; rows: Record<string, unknown>[] }[] = [];
      for (const table of await syncTables(tx)) {
        const [result] = await tx.$queryRawUnsafe<{ rows: Record<string, unknown>[] }[]>(`SELECT coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) AS rows FROM ${quote(table.name)} t`);
        tables.push({ name: table.name, rows: result.rows });
      }
      return { tables };
    }, { isolationLevel: 'RepeatableRead', timeout: 120_000 });
  }

  private async pushChanges(version: string) {
    for (;;) {
      const changes = await this.prisma.$queryRawUnsafe<Change[]>(`SELECT id::text AS id, "table", op, "row", to_char("createdAt", 'YYYY-MM-DD HH24:MI:SS.MS') AS "createdAt" FROM "SyncChange" ORDER BY id LIMIT ${BATCH}`);
      if (!changes.length) return;
      const result = await this.send<{ applied: string[]; renumbered?: { id: string; number: number }[] }>('changes', { schema: version, changes }, 120_000);
      if (result.renumbered?.length) {
        await this.prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL sync.disabled = 'on'`);
          for (const item of result.renumbered ?? []) {
            await tx.$executeRawUnsafe(`UPDATE "Order" SET number = $1::int, "updatedAt" = CURRENT_TIMESTAMP WHERE id = $2 AND number IS DISTINCT FROM $1::int`, item.number, item.id);
            await tx.$executeRawUnsafe(`UPDATE "SyncChange" SET "row" = jsonb_set("row", '{number}', to_jsonb($1::int), false) WHERE "table" = 'Order' AND "row"->>'id' = $2`, item.number, item.id);
          }
        });
        this.logger.log(`The server kept both orders and moved the repeated bill numbers to ${result.renumbered.map((item) => item.number).join(', ')}.`);
      }
      await this.prisma.$executeRawUnsafe(`DELETE FROM "SyncChange" WHERE id = ANY($1::bigint[])`, result.applied);
      this.lastPushAt = new Date();
    }
  }
}

/** The server answered but refused; it is online, so this is not a connection problem. */
class ServerError extends Error {
  constructor(message: string, readonly status: number, readonly outOfSync = false) {
    super(message);
  }
}
