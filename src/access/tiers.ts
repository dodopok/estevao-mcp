/**
 * The tiers of the hosted Estevão MCP server.
 *
 * - free: any account. The calendar, readings by reference, celebrations and the
 *   explanations of the day, without liturgical text. 50 calls a day, 10 a minute.
 * - ordo_plus: Ordo+ subscribers. Everything, including the full Daily Office.
 *   500 calls a day, 60 a minute, for personal use.
 * - plan / founder: developers with an API plan (or who predate billing). They keep
 *   using their own API key, so their plan's limits apply and nothing is metered here.
 *
 * Rights decide the free tier as much as price does: liturgical text (collects,
 * offices) is left out of it, so no copyrighted text, the BCP 2019 included, is
 * ever served without a paying tier. Readings by reference stay free, since the
 * Revised Common Lectionary data may only be used non-commercially and must never
 * sit behind a paywall.
 */
export type Tier = "plan" | "founder" | "ordo_plus" | "free";

export const TIERS: readonly Tier[] = ["plan", "founder", "ordo_plus", "free"];

export function isTier(value: unknown): value is Tier {
  return typeof value === "string" && (TIERS as readonly string[]).includes(value);
}

/** Tiers served with the account's own API key; everything else uses the server's key. */
export function usesOwnKey(tier: Tier): boolean {
  return tier === "plan" || tier === "founder";
}

export interface TierLimits {
  perDay: number;
  perMinute: number;
}

/** Only the tiers metered by this server; plan tiers are metered by the API itself. */
export const LIMITS: Record<"free" | "ordo_plus", TierLimits> = {
  free: { perDay: 50, perMinute: 10 },
  ordo_plus: { perDay: 500, perMinute: 60 },
};

/** Tools any account may call. Every other tool needs Ordo+ or an API plan. */
export const FREE_TOOLS: ReadonlySet<string> = new Set([
  "get_liturgical_day",
  "get_readings",
  "get_calendar_month",
  "explain_liturgical_day",
  "list_prayer_books",
  "search_celebrations",
  "list_celebrations",
  "get_celebration",
  "get_prayer_book_preferences",
  "set_default_prayer_book",
]);

/** Resources that serve the full Daily Office, which is not part of the free tier. */
export const PAID_RESOURCES: ReadonlySet<string> = new Set(["office"]);

/** Keys holding liturgical text, removed from every free-tier answer. */
const TEXT_KEYS = new Set(["collects", "collect", "coletas", "coleta"]);

export function toolAllowed(tier: Tier, tool: string): boolean {
  return tier !== "free" || FREE_TOOLS.has(tool);
}

export const MESSAGES = {
  officeIsOrdoPlus: "O ofício completo faz parte do Ordo+.",
  featureIsOrdoPlus: "Este recurso faz parte do Ordo+.",
  howToGetOrdoPlus: "Assine o Ordo+ no app Ordo, com o mesmo e-mail desta conta, e ele é liberado aqui.",
  freeDailyLimit: `Você usou as ${LIMITS.free.perDay} consultas grátis de hoje. Elas voltam amanhã, ou libere mais com o Ordo+.`,
  ordoPlusDailyLimit: `Você usou as ${LIMITS.ordo_plus.perDay} consultas de hoje do Ordo+. Elas voltam amanhã.`,
  minuteLimit: "Muitas consultas seguidas. Espere um minuto e tente de novo.",
  textIsOrdoPlus: "Os textos litúrgicos (coletas e ofícios) fazem parte do Ordo+.",
} as const;

/** What the model is told when a call is outside the account's tier. */
export function upgradeMessage(tool: string): string {
  const userMessage = tool === "get_daily_office" || tool === "office"
    ? MESSAGES.officeIsOrdoPlus
    : MESSAGES.featureIsOrdoPlus;
  return (
    `This account is on the free tier, and ${tool} is part of Ordo+. Tell the user, in their language: ` +
    `"${userMessage} ${MESSAGES.howToGetOrdoPlus}" ` +
    "Then answer what you can with the free tools (get_liturgical_day, get_readings, get_calendar_month, " +
    "explain_liturgical_day, the celebration tools)."
  );
}

/**
 * Removes liturgical text from a free-tier answer and says where it went, so the
 * model does not tell the user the day has no collect.
 */
export function stripLiturgicalText(value: unknown): { value: unknown; stripped: boolean } {
  let stripped = false;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
        if (TEXT_KEYS.has(key)) {
          if (child != null) stripped = true;
          continue;
        }
        out[key] = walk(child);
      }
      return out;
    }
    return node;
  };
  const result = walk(value);
  if (stripped && result && typeof result === "object" && !Array.isArray(result)) {
    (result as Record<string, unknown>).liturgicalText =
      `Left out on the free tier. Tell the user, if they ask for it: "${MESSAGES.textIsOrdoPlus}"`;
  }
  return { value: result, stripped };
}

/** Applies stripLiturgicalText to a JSON text, leaving any other text as it is. */
export function stripLiturgicalTextFromJson(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  const { value, stripped } = stripLiturgicalText(parsed);
  return stripped ? JSON.stringify(value, null, 2) : text;
}
