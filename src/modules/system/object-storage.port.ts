/** Private object deletion, including historical versions and delete markers. */
export interface ObjectStorage {
  /**
   * Deletes the binary behind an opaque object key. It must be idempotent:
   * a key that is already gone resolves as `ABSENT`, never as an error, so a
   * retry after a crash converges. Any other failure must reject.
   */
  delete(
    objectKey: string,
    signal?: AbortSignal,
  ): Promise<'DELETED' | 'ABSENT'>;
}

/** Private write of an opaque, immutable object; the bytes are never logged. */
export interface WritableObjectStorage extends ObjectStorage {
  /** Prefix every key must start with. */
  readonly prefix: string;
  /** Creates the object and fails when the key already exists. */
  put(
    objectKey: string,
    body: Buffer,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<void>;
}
