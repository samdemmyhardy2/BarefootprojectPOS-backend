import { PrismaService } from '../../utils/prisma/prisma.service';
import { quote, type TableInfo } from './sync-tables';

export type RemoteChange = { table: string; op: 'U' | 'D'; row: Record<string, unknown>; createdAt?: string | null };
type Sql = Pick<PrismaService, '$executeRawUnsafe' | '$queryRawUnsafe'>;

const sqlText = (value: string) => `'${value.replace(/'/g, "''")}'`;

export function databaseMessage(error: unknown) {
  const cause = (error as { meta?: { driverAdapterError?: { cause?: { originalMessage?: string } } } })?.meta?.driverAdapterError?.cause;
  return cause?.originalMessage ?? (error instanceof Error ? error.message.split('\n').filter(Boolean).pop() ?? error.message : 'Unknown database error');
}

/** Insert or overwrite one row. A table with updatedAt keeps the row that was written later. */
export function upsertSql(table: TableInfo) {
  const name = quote(table.name);
  const keys = table.primaryKey.map(quote).join(', ');
  const rest = table.columns.filter((column) => !table.primaryKey.includes(column));
  const newer = table.columns.includes('updatedAt') ? ` WHERE ${name}."updatedAt" IS NULL OR EXCLUDED."updatedAt" >= ${name}."updatedAt"` : '';
  const action = rest.length ? `DO UPDATE SET ${rest.map((column) => `${quote(column)} = EXCLUDED.${quote(column)}`).join(', ')}${newer}` : 'DO NOTHING';
  return `INSERT INTO ${name} SELECT * FROM jsonb_populate_record(NULL::${name}, $1::jsonb) ON CONFLICT (${keys}) ${action}`;
}

export function deleteSql(table: TableInfo) {
  const name = quote(table.name);
  const keys = table.primaryKey.map(quote).join(', ');
  const newer = table.columns.includes('updatedAt')
    ? ` AND (${name}."updatedAt" IS NULL OR ${name}."updatedAt" <= (SELECT "updatedAt" FROM jsonb_populate_record(NULL::${name}, $1::jsonb)))`
    : '';
  return `DELETE FROM ${name} WHERE (${keys}) = (SELECT ${keys} FROM jsonb_populate_record(NULL::${name}, $1::jsonb))${newer}`;
}

/** Copy a snapshot onto this database. Tables without updatedAt are left as they are when the row already exists. */
export function mergeSnapshotSql(table: TableInfo) {
  const name = quote(table.name);
  const keys = table.primaryKey.map(quote).join(', ');
  const rest = table.columns.filter((column) => !table.primaryKey.includes(column));
  if (!rest.length || !table.columns.includes('updatedAt')) {
    return `INSERT INTO ${name} SELECT * FROM jsonb_populate_recordset(NULL::${name}, $1::jsonb) ON CONFLICT (${keys}) DO NOTHING`;
  }
  const sets = rest.map((column) => `${quote(column)} = EXCLUDED.${quote(column)}`).join(', ');
  return `INSERT INTO ${name} SELECT * FROM jsonb_populate_recordset(NULL::${name}, $1::jsonb) ON CONFLICT (${keys}) DO UPDATE SET ${sets} WHERE ${name}."updatedAt" IS NULL OR EXCLUDED."updatedAt" >= ${name}."updatedAt"`;
}

/** Drop laptop changes that the newer server row already supersedes, so they are not pushed back. */
export function dropAdoptedChangesSql(table: TableInfo) {
  const columns = table.primaryKey.map((column) => `${quote(column)} text`).join(', ');
  const match = table.primaryKey.map((column) => `c."row"->>${sqlText(column)} = s.${quote(column)}`).join(' AND ');
  const timed = table.columns.includes('updatedAt')
    ? ` AND ((c."row"->>'updatedAt') IS NULL OR (c."row"->>'updatedAt')::timestamp <= nullif(s."updatedAt", '')::timestamp)`
    : '';
  const record = table.columns.includes('updatedAt') ? `${columns}, "updatedAt" text` : columns;
  return `DELETE FROM "SyncChange" c WHERE c."table" = ${sqlText(table.name)} AND EXISTS (SELECT 1 FROM jsonb_to_recordset($1::jsonb) AS s(${record}) WHERE ${match}${timed})`;
}

export function newerLocalChangeSql(table: TableInfo) {
  const match = table.primaryKey.map((column, index) => `c."row"->>${sqlText(column)} = $${index + 3}`).join(' AND ');
  return `SELECT c.id::text AS id FROM "SyncChange" c WHERE c."table" = $1 AND c."createdAt" > $2::timestamp AND ${match} LIMIT 1`;
}

export function dropOlderLocalChangesSql(table: TableInfo) {
  const match = table.primaryKey.map((column, index) => `"row"->>${sqlText(column)} = $${index + 3}`).join(' AND ');
  return `DELETE FROM "SyncChange" WHERE "table" = $1 AND "createdAt" <= $2::timestamp AND ${match}`;
}

export function primaryKeyValues(table: TableInfo, row: Record<string, unknown>) {
  return table.primaryKey.map((column) => row[column] == null ? '' : String(row[column]));
}

export type OrderRenumber = { id: string; number: number };
type NumberHolder = { id: string; at: number | null };
export type OrderNumberState = { next: number; used: Map<number, NumberHolder> };

export const newOrderNumberState = (): OrderNumberState => ({ next: 0, used: new Map() });

const STATUS_RANK: Record<string, number> = { PENDING: 0, PREPARING: 1, READY: 2, SERVED: 3, COMPLETED: 4, CANCELLED: 4 };

/** Parse a sync timestamp. Naive strings are the UTC wall clock stored in the database. */
export function syncStamp(value: unknown): number | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value == null || value === '') return null;
  const text = String(value).trim();
  if (!text) return null;
  const withT = text.includes('T') ? text : text.replace(' ', 'T');
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(withT) ? withT : `${withT}Z`;
  const parsed = Date.parse(zoned);
  return Number.isNaN(parsed) ? null : parsed;
}

function rowTime(row: { updatedAt?: unknown; createdAt?: unknown }) {
  return syncStamp(row.updatedAt) ?? syncStamp(row.createdAt);
}

function statusRank(value: unknown) {
  return STATUS_RANK[String(value)] ?? -1;
}

/**
 * An incoming order or status is old when it was written before the copy already stored,
 * or when both were written at the same time and the incoming status is behind.
 */
export function incomingOrderIsStale(incoming: { updatedAt?: unknown; createdAt?: unknown; status?: unknown }, current: { updatedAt?: unknown; createdAt?: unknown; status?: unknown }) {
  const incomingAt = rowTime(incoming);
  const currentAt = rowTime(current);
  if (incomingAt == null) return true;
  if (currentAt == null) return false;
  if (incomingAt < currentAt) return true;
  return incomingAt === currentAt && statusRank(incoming.status) >= 0 && statusRank(current.status) >= 0 && statusRank(incoming.status) < statusRank(current.status);
}

async function takeOrderNumber(tx: Sql, state: OrderNumberState) {
  if (state.next <= 0) {
    const rows = await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT coalesce(max(number), 0)::int AS n FROM "Order"`);
    state.next = (rows[0]?.n ?? 0) + 1;
  }
  while (state.used.has(state.next)) state.next += 1;
  const assigned = state.next;
  state.next += 1;
  state.used.set(assigned, { id: '', at: null });
  return assigned;
}

async function numberHolders(tx: Sql, number: number, exceptId: string) {
  const rows = await tx.$queryRawUnsafe<{ id: string; updatedAt: unknown; createdAt: unknown }[]>(
    `SELECT id, "updatedAt", "createdAt" FROM "Order" WHERE number = $1::int AND id <> $2`,
    number,
    exceptId,
  );
  return rows.map((row) => ({ id: row.id, at: rowTime(row) }));
}

/**
 * Decide from the order id. The same id is updated, or blocked when the payload is older.
 * An id this database does not have is created. It is blocked when its bill number already
 * belongs to a newer order, so a laptop that was behind cannot insert that old order again.
 * Two orders minted together can still share a number: both are kept, and one number moves.
 */
export async function prepareIncomingOrder(tx: Sql, row: Record<string, unknown>, state: OrderNumberState, preferIncoming: boolean): Promise<{ action: 'create' | 'update' | 'block'; missing: boolean; renumber: OrderRenumber | null }> {
  const id = row.id == null ? '' : String(row.id);
  const number = typeof row.number === 'number' ? row.number : Number(row.number);
  if (!id || !Number.isInteger(number)) return { action: 'block', missing: true, renumber: null };
  const incomingAt = rowTime(row);
  const existing = await tx.$queryRawUnsafe<{ id: string; number: number; status: string; updatedAt: unknown; createdAt: unknown }[]>(
    `SELECT id, number::int AS number, status::text AS status, "updatedAt", "createdAt" FROM "Order" WHERE id = $1`,
    id,
  );
  const claimed = state.used.get(number);
  const claimedByOther = claimed?.id && claimed.id !== id ? claimed : undefined;
  if (existing.length) {
    const local = existing[0];
    if (incomingOrderIsStale(row, local)) return { action: 'block', missing: false, renumber: null };
    const holders = await numberHolders(tx, number, id);
    if (holders.length || claimedByOther) row.number = Number(local.number);
    state.used.set(Number(row.number), { id, at: incomingAt });
    return { action: 'update', missing: false, renumber: null };
  }
  const holders = await numberHolders(tx, number, id);
  if (!holders.length && !claimedByOther) {
    state.used.set(number, { id, at: incomingAt });
    return { action: 'create', missing: true, renumber: null };
  }
  const newest = Math.max(...[...holders.map((holder) => holder.at ?? Number.NEGATIVE_INFINITY), claimedByOther?.at ?? Number.NEGATIVE_INFINITY]);
  if (incomingOrderIsStale(row, { updatedAt: Number.isFinite(newest) ? newest : null })) return { action: 'block', missing: true, renumber: null };
  if (preferIncoming && holders.length) {
    const assigned = await takeOrderNumber(tx, state);
    await tx.$executeRawUnsafe(`SET LOCAL sync.disabled = 'off'`);
    await tx.$executeRawUnsafe(`UPDATE "Order" SET number = $1::int, "updatedAt" = CURRENT_TIMESTAMP WHERE id = $2`, assigned, holders[0].id);
    await tx.$executeRawUnsafe(`SET LOCAL sync.disabled = 'on'`);
    state.used.set(number, { id, at: incomingAt });
    state.used.set(assigned, { id: holders[0].id, at: null });
    return { action: 'create', missing: true, renumber: { id: holders[0].id, number: assigned } };
  }
  const assigned = await takeOrderNumber(tx, state);
  row.number = assigned;
  state.used.set(assigned, { id, at: incomingAt });
  return { action: 'create', missing: true, renumber: { id, number: assigned } };
}

/** Leave out dishes, tickets, charges, and print jobs for an order this exchange refused. */
export function dropBlockedOrderChildren(table: TableInfo, rows: Record<string, unknown>[], blocked: Set<string>) {
  if (!blocked.size || table.name === 'Order' || !table.columns.includes('orderId')) return rows;
  return rows.filter((row) => {
    const orderId = row.orderId == null ? '' : String(row.orderId);
    return !orderId || !blocked.has(orderId);
  });
}

/** Fix order numbers in a snapshot chunk before the rows are inserted together. Orders this side refuses are removed. */
export async function prepareOrderSnapshot(tx: Sql, rows: Record<string, unknown>[], state: OrderNumberState, preferIncoming: boolean, blocked: Set<string>) {
  const renumbered: OrderRenumber[] = [];
  const kept: Record<string, unknown>[] = [];
  for (const row of rows) {
    const decision = await prepareIncomingOrder(tx, row, state, preferIncoming);
    if (decision.action === 'block') {
      if (row.id != null) blocked.add(String(row.id));
      continue;
    }
    kept.push(row);
    if (!decision.renumber) continue;
    renumbered.push(decision.renumber);
    if (!preferIncoming && decision.renumber.id === String(row.id)) {
      const newer = await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT id AS id FROM "Order" WHERE id = $1 AND "updatedAt" IS NOT NULL AND "updatedAt" > $2::timestamp`, row.id, row.updatedAt ?? '1970-01-01');
      if (!newer.length) await tx.$executeRawUnsafe(`INSERT INTO "SyncChange" ("table", op, "row") VALUES ('Order', 'U', $1::jsonb)`, JSON.stringify(row));
    }
  }
  rows.splice(0, rows.length, ...kept);
  return renumbered;
}

/** A dish, ticket, charge, or print job cannot create an order that this exchange refused. */
async function missingOrderParent(tx: Sql, table: TableInfo, change: RemoteChange) {
  if (change.op === 'D' || !table.columns.includes('orderId') || table.name === 'Order') return false;
  const orderId = change.row.orderId == null ? '' : String(change.row.orderId);
  if (!orderId) return false;
  const parents = await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM "Order" WHERE id = $1`, orderId);
  return parents.length === 0;
}

/** Apply one remote change unless this database already has a newer change for the same row. */
export async function applyRemoteChange(tx: Sql, table: TableInfo, change: RemoteChange, state = newOrderNumberState(), preferIncoming = false, blocked: Set<string> = new Set()) {
  if (!table.primaryKey.length) return null;
  if (change.createdAt) {
    const newer = await tx.$queryRawUnsafe<{ id: string }[]>(newerLocalChangeSql(table), table.name, change.createdAt, ...primaryKeyValues(table, change.row));
    if (newer.length) return null;
  }
  let renumber: OrderRenumber | null = null;
  if (table.name === 'Order' && change.op !== 'D') {
    const decision = await prepareIncomingOrder(tx, change.row, state, preferIncoming);
    if (decision.action === 'block') {
      if (decision.missing && change.row.id != null) blocked.add(String(change.row.id));
      return null;
    }
    renumber = decision.renumber;
  } else if (await missingOrderParent(tx, table, change)) return null;
  const written = await tx.$executeRawUnsafe(change.op === 'D' ? deleteSql(table) : upsertSql(table), JSON.stringify(change.row));
  if (change.createdAt) await tx.$executeRawUnsafe(dropOlderLocalChangesSql(table), table.name, change.createdAt, ...primaryKeyValues(table, change.row));
  const wrote = Number(written ?? 1);
  if (!wrote) return preferIncoming ? renumber : null;
  if (!preferIncoming && renumber && renumber.id === String(change.row.id)) {
    await tx.$executeRawUnsafe(`INSERT INTO "SyncChange" ("table", op, "row") VALUES ('Order', 'U', $1::jsonb)`, JSON.stringify(change.row));
  }
  return renumber;
}
