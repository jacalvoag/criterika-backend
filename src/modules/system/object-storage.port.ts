/**
 * Contract the file-deletion process needs from private object storage. The
 * concrete storage is not chosen yet; nothing in the application wires an
 * implementation, so file deletion cannot run by accident.
 */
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
