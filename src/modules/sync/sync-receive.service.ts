import { BadRequestException, ConflictException, Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { PrismaService } from '../../utils/prisma/prisma.service';
import { quote, schemaVersion, syncTables, type TableInfo } from './sync-tables';
import { applyRemoteChange, databaseMessage, dropBlockedOrderChildren, mergeSnapshotSql, newOrderNumberState, prepareOrderSnapshot, type RemoteChange } from './sync-sql';

export type PushedChange = RemoteChange & { id: string };
const CHUNK = 500;

/** Runs on the hosted server. Laptop changes and server changes are both kept; neither side replaces the other. */
@Injectable()
export class SyncReceiveService {
  private readonly logger = new Logger(SyncReceiveService.name);
  private tables: Map<string, TableInfo> | null = null;
  private lastReceivedAt: Date | null = null;

  constructor(private readonly prisma: PrismaService) {}

  private async known() {
    this.tables ??= new Map((await syncTables(this.prisma)).map((table) => [table.name, table]));
    return this.tables;
  }

  private async checkVersion(version: string) {
    const mine = await schemaVersion(this.prisma);
    if (version !== mine) throw new ConflictException(`The server database is at migration ${mine || 'none'} but the laptop is at ${version || 'none'}. Run the same migrations on both.`);
  }

  async ping() {
    return { ok: true, schema: await schemaVersion(this.prisma), lastReceivedAt: this.lastReceivedAt };
  }

  /** Changes made on this server, in the order they happened. */
  async pull(after: string) {
    const cursor = /^\d+$/.test(after) ? after : '0';
    const changes = await this.prisma.$queryRawUnsafe<PushedChange[]>(
      `SELECT id::text AS id, "table", op, "row", to_char("createdAt", 'YYYY-MM-DD HH24:MI:SS.MS') AS "createdAt" FROM "SyncChange" WHERE id > $1::bigint ORDER BY id LIMIT ${CHUNK}`,
      cursor,
    );
    return { changes };
  }

  /** Forget changes the laptop has already applied. Ids above `through` stay queued. */
  async acknowledge(through: string) {
    if (!/^\d+$/.test(through)) return { ok: true };
    await this.prisma.$executeRawUnsafe(`DELETE FROM "SyncChange" WHERE id <= $1::bigint`, through);
    return { ok: true };
  }

  /** A consistent copy of this server, plus the latest change id included in that copy. */
  async snapshot() {
    return this.prisma.$transaction(async (tx) => {
      const cursor = (await tx.$queryRawUnsafe<{ id: string | null }[]>(`SELECT coalesce(max(id)::text, '0') AS id FROM "SyncChange"`))[0]?.id ?? '0';
      const tables: { name: string; rows: Record<string, unknown>[] }[] = [];
      for (const table of await syncTables(tx)) {
        const [result] = await tx.$queryRawUnsafe<{ rows: Record<string, unknown>[] }[]>(`SELECT coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) AS rows FROM ${quote(table.name)} t`);
        tables.push({ name: table.name, rows: result.rows });
      }
      return { cursor, tables };
    }, { isolationLevel: 'RepeatableRead', timeout: 120_000 });
  }

  /**
   * Adds the laptop's rows that this server is missing, and updates a row only when the laptop copy is newer.
   * Rows that exist only here are kept.
   */
  async full(version: string, tables: { name: string; rows: Record<string, unknown>[] }[]) {
    await this.checkVersion(version);
    const known = await this.known();
    for (const table of tables) if (!known.has(table.name)) throw new BadRequestException(`Unknown table ${table.name}`);
    let count = 0;
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL sync.disabled = 'on'`);
      const orderNumbers = newOrderNumberState();
      const blockedOrders = new Set<string>();
      for (const table of tables) {
        const info = known.get(table.name)!;
        for (let at = 0; at < table.rows.length; at += CHUNK) {
          const rows = table.rows.slice(at, at + CHUNK);
          if (!rows.length) continue;
          if (info.name === 'Order') await prepareOrderSnapshot(tx, rows, orderNumbers, false, blockedOrders);
          const payload = dropBlockedOrderChildren(info, rows, blockedOrders);
          if (!payload.length) continue;
          await tx.$executeRawUnsafe(mergeSnapshotSql(info), JSON.stringify(payload));
          count += payload.length;
        }
      }
      if (blockedOrders.size) this.logger.log(`Blocked ${blockedOrders.size} old orders. An existing order id was updated, and an older order was not created again.`);
    }, { timeout: 300_000, maxWait: 30_000 });
    this.lastReceivedAt = new Date();
    this.logger.log(`Merged ${count} rows from the laptop. Server-only rows were kept.`);
    return { ok: true, rows: count };
  }

  /** Applies laptop changes that are not older than a change already made on this server. */
  async changes(version: string, changes: PushedChange[]) {
    await this.checkVersion(version);
    const known = await this.known();
    for (const change of changes) if (!known.has(change.table) || (change.op !== 'U' && change.op !== 'D')) throw new BadRequestException(`Unknown change for table ${change.table}`);
    const renumbered: { id: string; number: number }[] = [];
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL sync.disabled = 'on'`);
        const orderNumbers = newOrderNumberState();
        const blockedOrders = new Set<string>();
        for (const change of changes) {
          const renumber = await applyRemoteChange(tx, known.get(change.table)!, change, orderNumbers, false, blockedOrders);
          if (renumber) renumbered.push(renumber);
        }
        if (blockedOrders.size) this.logger.log(`Blocked ${blockedOrders.size} old orders. An existing order id was updated, and an older order was not created again.`);
      }, { timeout: 120_000, maxWait: 30_000 });
    } catch (error) {
      const message = databaseMessage(error);
      this.logger.error(`Could not apply ${changes.length} changes from the laptop: ${message}`);
      if (/violates (foreign key|unique) constraint/.test(message)) throw new ConflictException({ message: `A change from the laptop did not fit the server (${message}).`, outOfSync: true });
      throw new InternalServerErrorException(message);
    }
    this.lastReceivedAt = new Date();
    if (renumbered.length) this.logger.log(`Kept both orders where the bill number was already used. Renumbered ${renumbered.map((item) => item.number).join(', ')}.`);
    return { ok: true, applied: changes.map((change) => change.id), renumbered };
  }
}
