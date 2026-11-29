import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type {
  DeletionLedger,
  DeletionRecord,
} from '../privacy/deletion-work.js';
import { PrivacyOperationError } from '../privacy/admin-authorization.js';
export interface LedgerStore {
  get(key: string): Promise<{ body: Buffer; etag: string }>;
  put(
    key: string,
    body: Buffer,
    condition: { etag: string } | { create: true },
  ): Promise<unknown>;
}
export interface LedgerDocument {
  format: 1;
  installationId: string;
  revision: number;
  updatedAt: string;
  records: DeletionRecord[];
  retiredBefore: string | null;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validTime = (v: unknown) =>
  typeof v === 'string' &&
  Number.isFinite(Date.parse(v)) &&
  new Date(v).toISOString() === v;
/** Separate private bucket; one signed, conditional document is the completeness boundary. */
export class SignedDeletionLedger implements DeletionLedger {
  readonly objectKey = 'ledger/deletions-v1.json';
  constructor(
    private readonly store: LedgerStore,
    private readonly secret: Buffer,
    private readonly installationId: string,
    private readonly clock = () => new Date(),
  ) {
    if (secret.length !== 32 || !UUID.test(installationId))
      throw new PrivacyOperationError('LEDGER_CONFIGURATION_INVALID');
  }
  async initialize() {
    const document: LedgerDocument = {
      format: 1,
      installationId: this.installationId,
      revision: 1,
      updatedAt: this.clock().toISOString(),
      records: [],
      retiredBefore: null,
    };
    await this.store.put(this.objectKey, this.encode(document), {
      create: true,
    });
  }
  private encode(document: LedgerDocument) {
    const payload = JSON.stringify(document);
    return Buffer.from(
      JSON.stringify({
        payload,
        mac: createHmac('sha256', this.secret).update(payload).digest('base64'),
      }),
    );
  }
  async read(fresh = false) {
    const object = await this.store.get(this.objectKey);
    let envelope: unknown;
    try {
      envelope = JSON.parse(object.body.toString('utf8'));
    } catch {
      throw new PrivacyOperationError('LEDGER_INVALID');
    }
    const { payload, mac } = envelope as { payload?: unknown; mac?: unknown };
    if (typeof payload !== 'string' || typeof mac !== 'string')
      throw new PrivacyOperationError('LEDGER_INVALID');
    const actual = Buffer.from(mac, 'base64'),
      expected = createHmac('sha256', this.secret).update(payload).digest();
    if (actual.length !== 32 || !timingSafeEqual(actual, expected))
      throw new PrivacyOperationError('LEDGER_SIGNATURE_INVALID');
    const d = JSON.parse(payload) as LedgerDocument;
    if (
      d.format !== 1 ||
      d.installationId !== this.installationId ||
      !Number.isSafeInteger(d.revision) ||
      d.revision < 1 ||
      !validTime(d.updatedAt) ||
      !Array.isArray(d.records) ||
      d.records.length > 20000 ||
      (d.retiredBefore !== null && !validTime(d.retiredBefore))
    )
      throw new PrivacyOperationError('LEDGER_INVALID');
    const ids = new Set<string>(),
      accounts = new Set<string>();
    for (const row of d.records) {
      if (
        !UUID.test(row.id) ||
        !UUID.test(row.accountId) ||
        !validTime(row.registeredAt) ||
        (row.purgedAt !== null &&
          (!validTime(row.purgedAt) ||
            Date.parse(row.purgedAt) < Date.parse(row.registeredAt))) ||
        ids.has(row.id) ||
        accounts.has(row.accountId)
      )
        throw new PrivacyOperationError('LEDGER_INVALID');
      ids.add(row.id);
      accounts.add(row.accountId);
    }
    const age = +this.clock() - Date.parse(d.updatedAt);
    if (age < -60000 || (fresh && age > 300000))
      throw new PrivacyOperationError('LEDGER_STALE');
    return {
      document: d,
      etag: object.etag,
      sha256: createHash('sha256').update(object.body).digest(),
    };
  }
  private async mutate(change: (d: LedgerDocument) => void) {
    // CAS failures retry from the latest complete document, never overwrite a competing deletion.
    for (let attempt = 0; attempt < 4; attempt++) {
      const current = await this.read();
      change(current.document);
      current.document.revision++;
      current.document.updatedAt = this.clock().toISOString();
      try {
        await this.store.put(this.objectKey, this.encode(current.document), {
          etag: current.etag,
        });
        return;
      } catch {
        if (attempt === 3)
          throw new PrivacyOperationError('LEDGER_WRITE_FAILED');
      }
    }
  }
  async record(row: DeletionRecord) {
    await this.mutate((d) => {
      const existing = d.records.find(
        (r) => r.accountId === row.accountId || r.id === row.id,
      );
      if (existing) {
        if (
          existing.accountId !== row.accountId ||
          existing.id !== row.id ||
          existing.registeredAt !== row.registeredAt ||
          (existing.purgedAt &&
            row.purgedAt &&
            existing.purgedAt !== row.purgedAt)
        )
          throw new PrivacyOperationError('LEDGER_RECORD_CONFLICT');
        existing.purgedAt ??= row.purgedAt;
      } else {
        if (
          d.retiredBefore &&
          Date.parse(row.registeredAt) <= Date.parse(d.retiredBefore)
        )
          throw new PrivacyOperationError('LEDGER_RETIRED_HISTORY');
        d.records.push({ ...row });
        d.records.sort((a, b) => a.id.localeCompare(b.id));
      }
    });
  }
  async heartbeat() {
    await this.mutate(() => {});
  }
  /** Only a complete inventory proves no surviving copy predates the cutoff. */
  async retire(id: string, verifiedNoCopiesBefore: Date) {
    await this.mutate((d) => {
      const row = d.records.find((r) => r.id === id);
      if (!row) return;
      if (
        !row.purgedAt ||
        Date.parse(row.purgedAt) + 60 * 86400000 > +this.clock() ||
        +verifiedNoCopiesBefore < Date.parse(row.purgedAt)
      )
        throw new PrivacyOperationError('LEDGER_RETENTION_NOT_SATISFIED');
      d.records = d.records.filter((r) => r.id !== id);
      const cutoff = row.purgedAt;
      if (!d.retiredBefore || d.retiredBefore < cutoff)
        d.retiredBefore = cutoff;
    });
  }
}
