import { randomUUID } from 'node:crypto';
import { MemoryLedgerStore } from './testing/ledger-store.js';
import { SignedDeletionLedger } from './deletion-ledger.js';
const at = new Date('2026-11-29T12:00:00Z');
it('falla cerrado con ausencia, firma alterada y registro obsoleto', async () => {
  const store = new MemoryLedgerStore(),
    ledger = new SignedDeletionLedger(
      store,
      Buffer.alloc(32, 1),
      randomUUID(),
      () => at,
    );
  await expect(ledger.read()).rejects.toThrow();
  await ledger.initialize();
  expect((await ledger.read(true)).document.records).toEqual([]);
  const saved = Buffer.from(store.body!);
  store.body = Buffer.from(saved.toString().replace('2026', '2025'));
  await expect(ledger.read()).rejects.toThrow('LEDGER_SIGNATURE_INVALID');
  store.body = saved;
  const late = new SignedDeletionLedger(
    store,
    Buffer.alloc(32, 1),
    (await ledger.read()).document.installationId,
    () => new Date(+at + 300001),
  );
  await expect(late.read(true)).rejects.toThrow('LEDGER_STALE');
});
it('las escrituras simultáneas CAS no pierden eliminaciones ni reinician fechas originales', async () => {
  const store = new MemoryLedgerStore(),
    ledger = new SignedDeletionLedger(
      store,
      Buffer.alloc(32, 1),
      randomUUID(),
      () => at,
    );
  await ledger.initialize();
  const row = {
    id: randomUUID(),
    accountId: randomUUID(),
    registeredAt: at.toISOString(),
    purgedAt: at.toISOString(),
  };
  await Promise.all([
    ledger.record(row),
    ledger.record({ ...row, id: randomUUID(), accountId: randomUUID() }),
  ]);
  expect((await ledger.read()).document.records).toHaveLength(2);
  await ledger.record({ ...row, purgedAt: null });
  expect(
    (await ledger.read()).document.records.find((r) => r.id === row.id)
      ?.purgedAt,
  ).toBe(row.purgedAt);
  await expect(
    ledger.record({ ...row, purgedAt: new Date(+at + 1).toISOString() }),
  ).rejects.toThrow('LEDGER_RECORD_CONFLICT');
});
it('no retira marcas antes de sesenta días ni sin desaparición verificada de copias', async () => {
  const store = new MemoryLedgerStore();
  let now = at;
  const ledger = new SignedDeletionLedger(
    store,
    Buffer.alloc(32, 1),
    randomUUID(),
    () => now,
  );
  await ledger.initialize();
  const row = {
    id: randomUUID(),
    accountId: randomUUID(),
    registeredAt: at.toISOString(),
    purgedAt: at.toISOString(),
  };
  await ledger.record(row);
  await expect(ledger.retire(row.id, new Date(+at + 1))).rejects.toThrow(
    'LEDGER_RETENTION_NOT_SATISFIED',
  );
  now = new Date(+at + 61 * 86400000);
  await expect(ledger.retire(row.id, new Date(+at - 1))).rejects.toThrow(
    'LEDGER_RETENTION_NOT_SATISFIED',
  );
  await ledger.retire(row.id, new Date(+at + 1));
  const doc = (await ledger.read()).document;
  expect(doc.records).toHaveLength(0);
  expect(doc.retiredBefore).toBe(at.toISOString());
  await expect(ledger.record(row)).rejects.toThrow('LEDGER_RETIRED_HISTORY');
});
