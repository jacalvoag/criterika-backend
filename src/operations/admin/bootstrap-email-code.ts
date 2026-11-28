import {
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';

/** Privileged offline enrollment only; not a public login/recovery challenge. */
export class BootstrapEmailCode {
  #key = randomBytes(32);
  #code: string;
  #verifier: Buffer;
  #deadline: number;
  #sent = false;
  #deliveryStarted = false;
  #used = false;
  #closed = false;
  #failures = 0;
  #verified = false;

  constructor(
    private readonly clock: () => number = () => performance.now(),
    generate: () => string = () =>
      randomInt(1_000_000).toString().padStart(6, '0'),
  ) {
    this.#code = generate();
    if (!/^\d{6}$/.test(this.#code))
      throw new Error('ADMIN_EMAIL_CODE_INVALID');
    this.#verifier = this.digest(this.#code);
    this.#deadline = clock() + 600_000;
  }

  private digest(code: string) {
    return createHmac('sha256', this.#key).update(code).digest();
  }

  async deliver(send: (code: string) => Promise<unknown>) {
    if (this.#closed || this.#deliveryStarted)
      throw new Error('ADMIN_EMAIL_CODE_USED');
    this.#deliveryStarted = true;
    try {
      await send(this.#code);
      this.#sent = true;
    } finally {
      this.#code = '';
    }
  }

  accept(
    code: string,
  ): 'verified' | 'invalid' | 'locked' | 'expired' | 'used' | 'not_sent' {
    if (this.#closed || this.#used) return 'used';
    if (this.clock() >= this.#deadline) return 'expired';
    if (this.#failures >= 5) return 'locked';
    if (!this.#sent) return 'not_sent';
    if (
      /^\d{6}$/.test(code) &&
      timingSafeEqual(this.digest(code), this.#verifier)
    ) {
      this.#used = this.#verified = true;
      return 'verified';
    }
    this.#failures++;
    return this.#failures === 5 ? 'locked' : 'invalid';
  }

  /** Recheck after SQL lock waits and before transaction completion. */
  remainingMilliseconds() {
    return Math.max(0, this.#deadline - this.clock());
  }

  valid() {
    return !this.#closed && this.#verified && this.clock() < this.#deadline;
  }

  close() {
    this.#closed = true;
    this.#verified = false;
    this.#code = '';
    this.#key.fill(0);
    this.#verifier.fill(0);
  }
}
