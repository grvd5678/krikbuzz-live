import { EventEmitter } from 'events';
import Redis from 'ioredis';

export interface PubSub {
  publish(channel: string, payload: unknown): Promise<void>;
  subscribe(channel: string, handler: (payload: unknown) => void): () => void;
  checkRateLimit(key: string, limit: number, windowMs: number): Promise<boolean>;
  close(): Promise<void>;
}

export class MemoryPubSub implements PubSub {
  private emitter = new EventEmitter();
  private windows = new Map<string, number[]>();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  async publish(channel: string, payload: unknown): Promise<void> {
    this.emitter.emit(channel, payload);
  }

  subscribe(channel: string, handler: (payload: unknown) => void): () => void {
    this.emitter.on(channel, handler);
    return () => {
      this.emitter.off(channel, handler);
    };
  }

  async checkRateLimit(
    key: string,
    limit: number,
    windowMs: number
  ): Promise<boolean> {
    const now = Date.now();
    const cutoff = now - windowMs;
    const timestamps = (this.windows.get(key) ?? []).filter((t) => t > cutoff);
    if (timestamps.length >= limit) {
      this.windows.set(key, timestamps);
      return false;
    }
    timestamps.push(now);
    this.windows.set(key, timestamps);
    return true;
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}

export class RedisPubSub implements PubSub {
  private pub: Redis;
  private sub: Redis;
  private emitter = new EventEmitter();
  private subscribedChannels = new Set<string>();

  constructor(redisUrl: string) {
    this.pub = new Redis(redisUrl);
    this.sub = new Redis(redisUrl);
    this.emitter.setMaxListeners(0);

    this.sub.on('message', (channel, message) => {
      try {
        const parsed = JSON.parse(message);
        this.emitter.emit(channel, parsed);
      } catch {
        // ignore malformed messages
      }
    });
  }

  async publish(channel: string, payload: unknown): Promise<void> {
    await this.pub.publish(channel, JSON.stringify(payload));
  }

  subscribe(channel: string, handler: (payload: unknown) => void): () => void {
    if (!this.subscribedChannels.has(channel)) {
      this.subscribedChannels.add(channel);
      void this.sub.subscribe(channel);
    }
    this.emitter.on(channel, handler);
    return () => {
      this.emitter.off(channel, handler);
    };
  }

  async checkRateLimit(
    key: string,
    limit: number,
    windowMs: number
  ): Promise<boolean> {
    const now = Date.now();
    const cutoff = now - windowMs;
    const redisKey = `rl:${key}`;
    const member = `${now}-${Math.random().toString(36).slice(2, 8)}`;

    const results = await this.pub
      .multi()
      .zremrangebyscore(redisKey, 0, cutoff)
      .zcard(redisKey)
      .exec();

    const count = (results?.[1]?.[1] as number) ?? 0;
    if (count >= limit) {
      return false;
    }

    await this.pub
      .multi()
      .zadd(redisKey, now, member)
      .pexpire(redisKey, windowMs + 1000)
      .exec();

    return true;
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
    await Promise.all([this.pub.quit(), this.sub.quit()]);
  }
}
