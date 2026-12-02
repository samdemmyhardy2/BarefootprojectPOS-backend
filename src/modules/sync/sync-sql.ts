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

/** Apply one remote change unless this database already has a newer change for the same row. */
export async function applyRemoteChange(tx: Sql, table: TableInfo, change: RemoteChange) {
  if (!table.primaryKey.length) return;
  if (change.createdAt) {
    const newer = await tx.$queryRawUnsafe<{ id: string }[]>(newerLocalChangeSql(table), table.name, change.createdAt, ...primaryKeyValues(table, change.row));
    if (newer.length) return;
  }
  await tx.$executeRawUnsafe(change.op === 'D' ? deleteSql(table) : upsertSql(table), JSON.stringify(change.row));
  if (change.createdAt) await tx.$executeRawUnsafe(dropOlderLocalChangesSql(table), table.name, change.createdAt, ...primaryKeyValues(table, change.row));
}
