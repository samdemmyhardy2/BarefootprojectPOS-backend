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
export type OrderNumberState = { next: number; used: Map<number, string> };

export const newOrderNumberState = (): OrderNumberState => ({ next: 0, used: new Map() });

async function takeOrderNumber(tx: Sql, state: OrderNumberState) {
  if (state.next <= 0) {
    const rows = await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT coalesce(max(number), 0)::int AS n FROM "Order"`);
    state.next = (rows[0]?.n ?? 0) + 1;
  }
  while (state.used.has(state.next)) state.next += 1;
  const assigned = state.next;
  state.next += 1;
  state.used.set(assigned, "");
  return assigned;
}

/**
 * Two orders can share a number when each laptop minted its own. Both orders are kept.
 * The order that already has the number keeps it, and the other one gets the next free number.
 * When `preferIncoming` is set, the incoming order keeps the number and the local one moves.
 */
export async function resolveOrderNumber(tx: Sql, row: Record<string, unknown>, state: OrderNumberState, preferIncoming: boolean): Promise<OrderRenumber | null> {
  const id = row.id == null ? '' : String(row.id);
  const number = typeof row.number === 'number' ? row.number : Number(row.number);
  if (!id || !Number.isInteger(number)) return null;
  const holders = await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT id AS id FROM "Order" WHERE number = $1::int AND id <> $2`, number, id);
  const claimedBy = state.used.get(number);
  if (!holders.length && (!claimedBy || claimedBy === id)) {
    state.used.set(number, id);
    return null;
  }
  if (preferIncoming && holders.length) {
    const assigned = await takeOrderNumber(tx, state);
    await tx.$executeRawUnsafe(`SET LOCAL sync.disabled = 'off'`);
    await tx.$executeRawUnsafe(`UPDATE "Order" SET number = $1::int, "updatedAt" = CURRENT_TIMESTAMP WHERE id = $2`, assigned, holders[0].id);
    await tx.$executeRawUnsafe(`SET LOCAL sync.disabled = 'on'`);
    state.used.set(number, id);
    return { id: holders[0].id, number: assigned };
  }
  const assigned = await takeOrderNumber(tx, state);
  row.number = assigned;
  return { id, number: assigned };
}

/** Fix order numbers in a snapshot chunk before the rows are inserted together. */
export async function prepareOrderSnapshot(tx: Sql, rows: Record<string, unknown>[], state: OrderNumberState, preferIncoming: boolean) {
  const renumbered: OrderRenumber[] = [];
  for (const row of rows) {
    const renumber = await resolveOrderNumber(tx, row, state, preferIncoming);
    if (!renumber) continue;
    renumbered.push(renumber);
    if (!preferIncoming && renumber.id === String(row.id)) {
      const newer = await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT id AS id FROM "Order" WHERE id = $1 AND "updatedAt" IS NOT NULL AND "updatedAt" > $2::timestamp`, row.id, row.updatedAt ?? '1970-01-01');
      if (!newer.length) await tx.$executeRawUnsafe(`INSERT INTO "SyncChange" ("table", op, "row") VALUES ('Order', 'U', $1::jsonb)`, JSON.stringify(row));
    }
  }
  return renumbered;
}

/** Apply one remote change unless this database already has a newer change for the same row. */
export async function applyRemoteChange(tx: Sql, table: TableInfo, change: RemoteChange, state = newOrderNumberState(), preferIncoming = false) {
  if (!table.primaryKey.length) return null;
  if (change.createdAt) {
    const newer = await tx.$queryRawUnsafe<{ id: string }[]>(newerLocalChangeSql(table), table.name, change.createdAt, ...primaryKeyValues(table, change.row));
    if (newer.length) return null;
  }
  let renumber: OrderRenumber | null = null;
  if (table.name === 'Order' && change.op !== 'D') renumber = await resolveOrderNumber(tx, change.row, state, preferIncoming);
  const written = await tx.$executeRawUnsafe(change.op === 'D' ? deleteSql(table) : upsertSql(table), JSON.stringify(change.row));
  if (change.createdAt) await tx.$executeRawUnsafe(dropOlderLocalChangesSql(table), table.name, change.createdAt, ...primaryKeyValues(table, change.row));
  const wrote = Number(written ?? 1);
  if (!wrote) return preferIncoming ? renumber : null;
  if (!preferIncoming && renumber && renumber.id === String(change.row.id)) {
    await tx.$executeRawUnsafe(`INSERT INTO "SyncChange" ("table", op, "row") VALUES ('Order', 'U', $1::jsonb)`, JSON.stringify(change.row));
  }
  return renumber;
}
