import { isTier, type Tier } from "../access/tiers.js";

/**
 * Asks the Estevão API which tier a signed-in person gets (POST /api/v1/mcp/access).
 * Server to server: authenticated with MCP_SERVER_KEY, never with the person's token,
 * so it can run again on every token refresh, when no sign-in is at hand.
 */
export interface TierLookupConfig {
  baseUrl: string;
  serverKey: string;
  fetchFn?: typeof fetch;
}

export interface TierSubject {
  providerUid: string;
  email?: string;
  emailVerified?: boolean;
}

export class TierLookupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TierLookupError";
  }
}

const REQUEST_TIMEOUT_MS = 10_000;

export async function lookupTier(config: TierLookupConfig, subject: TierSubject): Promise<Tier> {
  const fetchFn = config.fetchFn ?? fetch;
  let response: Response;
  try {
    response = await fetchFn(`${config.baseUrl}/api/v1/mcp/access`, {
      method: "POST",
      headers: {
        "X-Mcp-Server-Key": config.serverKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        provider_uid: subject.providerUid,
        email: subject.email,
        email_verified: subject.emailVerified === true,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new TierLookupError(`Estevão API unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!response.ok) throw new TierLookupError(`Estevão API answered ${response.status} to the tier check.`);
  const body = (await response.json().catch(() => undefined)) as { tier?: unknown } | undefined;
  if (!isTier(body?.tier)) throw new TierLookupError("Estevão API answered an unknown tier.");
  return body.tier;
}
