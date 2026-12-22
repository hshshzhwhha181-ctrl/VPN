// Per-key token bucket with bounded memory.

const MAX_BUCKETS = 20000;

export class RateLimiter {
  #capacity;
  #refillPerMs;
  #now;
  #buckets = new Map();

  constructor({ perMinute, now = Date.now }) {
    this.#capacity = perMinute;
    this.#refillPerMs = perMinute / 60000;
    this.#now = now;
  }

  // Takes one token. Returns 0 when allowed, otherwise seconds to wait.
  take(key) {
    const now = this.#now();
    const bucket = this.#buckets.get(key) ?? { tokens: this.#capacity, updatedAt: now };
    bucket.tokens = Math.min(this.#capacity, bucket.tokens + (now - bucket.updatedAt) * this.#refillPerMs);
    bucket.updatedAt = now;

    // Re-insert so the map stays ordered by last use (oldest first).
    this.#buckets.delete(key);
    this.#buckets.set(key, bucket);
    if (this.#buckets.size > MAX_BUCKETS) this.#buckets.delete(this.#buckets.keys().next().value);

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return 0;
    }
    return Math.max(1, Math.ceil((1 - bucket.tokens) / this.#refillPerMs / 1000));
  }
}

// Rate-limit key for a client address: IPv4 as is, IPv6 by its /64 network,
// since a single subscriber usually controls the whole /64.
export function rateLimitKey(address) {
  if (!address.includes(':')) return address;
  const [head, tail] = address.split('::');
  const groups = head.split(':').filter(Boolean);
  if (tail !== undefined) {
    const tailGroups = tail.split(':').filter(Boolean);
    groups.push(...new Array(Math.max(0, 8 - groups.length - tailGroups.length)).fill('0'), ...tailGroups);
  }
  return groups.slice(0, 4).map((group) => group.toLowerCase().replace(/^0+(?=.)/, '')).join(':');
}
