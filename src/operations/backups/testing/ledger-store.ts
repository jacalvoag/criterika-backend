import type { LedgerStore } from '../deletion-ledger.js';
/** Test-only CAS object service, not a production provider. */
export class MemoryLedgerStore implements LedgerStore {
  body?: Buffer;
  revision = 0;
  async get() {
    if (!this.body) throw new Error('missing');
    return { body: Buffer.from(this.body), etag: String(this.revision) };
  }
  async put(
    _key: string,
    body: Buffer,
    condition: { etag: string } | { create: true },
  ) {
    if (
      'create' in condition
        ? this.body !== undefined
        : condition.etag !== String(this.revision)
    )
      throw new Error('precondition');
    this.body = Buffer.from(body);
    this.revision++;
    return {};
  }
}
