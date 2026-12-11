import { dropBlockedOrderChildren, incomingOrderIsStale, syncStamp } from './sync-sql';

describe('order sync by id', () => {
  it('treats an older status as stale and a newer one as current', () => {
    expect(incomingOrderIsStale(
      { updatedAt: '2026-12-10T02:00:00.000Z', status: 'PENDING' },
      { updatedAt: '2026-12-11T02:00:00.000Z', status: 'COMPLETED' },
    )).toBe(true);
    expect(incomingOrderIsStale(
      { updatedAt: '2026-12-11T03:00:00.000Z', status: 'PREPARING' },
      { updatedAt: '2026-12-11T02:00:00.000Z', status: 'PENDING' },
    )).toBe(false);
  });

  it('blocks an older status written at the same time and keeps a real undo', () => {
    expect(incomingOrderIsStale(
      { updatedAt: '2026-12-11T02:00:00.000Z', status: 'PENDING' },
      { updatedAt: '2026-12-11T02:00:00.000Z', status: 'COMPLETED' },
    )).toBe(true);
    expect(incomingOrderIsStale(
      { updatedAt: '2026-12-11T02:00:00.000Z', status: 'PREPARING' },
      { updatedAt: '2026-12-11T02:00:00.000Z', status: 'READY' },
    )).toBe(true);
    expect(incomingOrderIsStale(
      { updatedAt: '2026-12-11T04:00:00.000Z', status: 'PREPARING' },
      { updatedAt: '2026-12-11T02:00:00.000Z', status: 'READY' },
    )).toBe(false);
  });

  it('reads the database wall clock as UTC', () => {
    expect(syncStamp('2026-12-11 02:08:48.541')).toBe(Date.parse('2026-12-11T02:08:48.541Z'));
    expect(syncStamp('2026-12-11T02:08:48.541Z')).toBe(Date.parse('2026-12-11T02:08:48.541Z'));
  });

  it('does not copy dishes for an order that was refused', () => {
    const rows = [
      { id: 'item-1', orderId: 'old-order' },
      { id: 'item-2', orderId: 'kept-order' },
      { id: 'charge-1', orderId: null },
    ];
    expect(dropBlockedOrderChildren(
      { name: 'OrderItem', primaryKey: ['id'], columns: ['id', 'orderId'] },
      rows,
      new Set(['old-order']),
    )).toEqual([
      { id: 'item-2', orderId: 'kept-order' },
      { id: 'charge-1', orderId: null },
    ]);
  });
});
