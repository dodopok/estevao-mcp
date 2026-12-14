import { LRUCache } from "lru-cache";
import { LIMITS, MESSAGES } from "./tiers.js";

export type QuotaResult = { ok: true } | { ok: false; reason: "day" | "minute"; message: string };

/** Where the daily count lives: the OAuth store, so it survives restarts and spans instances. */
export interface UsageCounter {
  /** Adds one call to the account's count for the day and returns the new count. */
  incrementUsage(identityId: string, day: string): Promise<number>;
}

const DEFAULT_TIMEZONE = "America/Sao_Paulo";

/**
 * Meters the free and Ordo+ tiers per account. The daily count is shared through the
 * store; the per-minute window is per instance, which is enough to stop a runaway loop.
 */
export class UsageMeter {
  private readonly minute = new LRUCache<string, number[]>({ max: 20_000 });

  constructor(
    private readonly counter: UsageCounter,
    private readonly timezone: string = DEFAULT_TIMEZONE,
    private readonly now: () => number = Date.now,
  ) {}

  async consume(identityId: string, tier: "free" | "ordo_plus"): Promise<QuotaResult> {
    const limits = LIMITS[tier];
    const now = this.now();
    const recent = (this.minute.get(identityId) ?? []).filter((t) => t > now - 60_000);
    if (recent.length >= limits.perMinute) {
      this.minute.set(identityId, recent);
      return { ok: false, reason: "minute", message: MESSAGES.minuteLimit };
    }

    const count = await this.counter.incrementUsage(identityId, dayIn(this.timezone, now));
    if (count > limits.perDay) {
      return {
        ok: false,
        reason: "day",
        message: tier === "free" ? MESSAGES.freeDailyLimit : MESSAGES.ordoPlusDailyLimit,
      };
    }

    recent.push(now);
    this.minute.set(identityId, recent);
    return { ok: true };
  }
}

/** The calendar day (YYYY-MM-DD) in a time zone, so "amanhã" means the user's tomorrow. */
export function dayIn(timezone: string, at: number): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(at);
  } catch {
    return new Date(at).toISOString().slice(0, 10);
  }
}
