import { PrismaService } from '../../utils/prisma/prisma.service';

/** The latest stay that has started in each room, when that guest has not checked out. An older booking stays off this list once a later guest has checked in. */
export async function currentOccupantStayIds(db: Pick<PrismaService, '$queryRaw'>, now = new Date()) {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM (
      SELECT DISTINCT ON ("roomId") id, "checkedOutAt"
      FROM "RoomStay"
      WHERE "cancelledAt" IS NULL
        AND "roomId" IS NOT NULL
        AND "checkedInAt" <= ${now}
      ORDER BY "roomId", "checkedInAt" DESC
    ) latest
    WHERE "checkedOutAt" IS NULL
  `;
  return rows.map((row) => row.id);
}
