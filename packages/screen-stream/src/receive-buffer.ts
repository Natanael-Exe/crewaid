/**
 * The bytes of a stream that have arrived and are not yet consumed.
 *
 * The sender decides how finely a message is cut up, so joining each piece onto
 * a fresh copy of everything before it lets one-byte pieces cost the square of
 * the message. Room is left to grow into instead.
 *
 * Memory that has been handed out is never written again: a consumed message
 * can still be on its way to a viewer when the next piece arrives.
 */
export class ReceiveBuffer {
  /** Unconsumed bytes: always the tail of what `store` holds, when there is one. */
  private unread: Buffer = Buffer.alloc(0);
  private store: Buffer | null = null;
  /** Where the next piece goes in `store`. */
  private end = 0;

  get bytes(): Buffer {
    return this.unread;
  }

  get length(): number {
    return this.unread.length;
  }

  append(chunk: Buffer): void {
    if (this.unread.length === 0) {
      this.unread = chunk;
      this.store = null;
      return;
    }
    const pending = this.unread.length;
    if (this.store === null || this.end + chunk.length > this.store.length) {
      this.store = Buffer.allocUnsafeSlow(Math.max(pending * 2, pending + chunk.length));
      this.unread.copy(this.store);
      this.end = pending;
    }
    chunk.copy(this.store, this.end);
    this.end += chunk.length;
    this.unread = this.store.subarray(this.end - pending - chunk.length, this.end);
  }

  /** Take the first `count` bytes. */
  consume(count: number): Buffer {
    const head = this.unread.subarray(0, count);
    this.unread = this.unread.subarray(count);
    return head;
  }
}
