export class AiRateLimit {
  private clients = new Map<
    string,
    { start: number; count: number }
  >();

  private global = { start: 0, count: 0 };
  private active = 0;

  constructor(
    private readonly perMinute = 6,
    private readonly globalPerMinute = 30,
    private readonly concurrent = 2,
    private readonly maximumClients = 2000
  ) {}

  acquire(
    client: string,
    now = Date.now()
  ):
    | { ok: true; release: () => void }
    | { ok: false; retryAfter: number } {

    if (
      now - this.global.start >= 60_000 ||
      this.global.start === 0
    ) {
      this.global = { start: now, count: 0 };
    }

    for (const [key, window] of this.clients) {
      if (now - window.start >= 60_000) {
        this.clients.delete(key);
      }
    }

    if (this.active >= this.concurrent) {
      return { ok: false, retryAfter: 5 };
    }

    if (this.global.count >= this.globalPerMinute) {
      return {
        ok: false,
        retryAfter: Math.max(
          1,
          Math.ceil(
            (60_000 - now + this.global.start) / 1000
          )
        ),
      };
    }

    let window = this.clients.get(client);

    if (!window) {
      if (this.clients.size >= this.maximumClients) {
        return { ok: false, retryAfter: 60 };
      }

      window = { start: now, count: 0 };
      this.clients.set(client, window);
    }

    if (window.count >= this.perMinute) {
      return {
        ok: false,
        retryAfter: Math.max(
          1,
          Math.ceil((60_000 - now + window.start) / 1000)
        ),
      };
    }

    window.count++;
    this.global.count++;
    this.active++;

    let released = false;

    return {
      ok: true,
      release: () => {
        if (!released) {
          released = true;
          this.active--;
        }
      },
    };
  }
}