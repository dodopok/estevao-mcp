import express, { type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { AccountPreferences } from "./context.js";
import { LRUCache } from "lru-cache";
import { createEstevaoServer } from "./server.js";
import { EstevaoHttpClient } from "./client/http.js";
import { EstevaoApi } from "./client/endpoints.js";
import type { Config } from "./config.js";
import { loadAuthEnv, type AuthEnv } from "./auth/env.js";
import { createFirebaseIdentityVerifier, type IdentityVerifier } from "./auth/firebase.js";
import { MemoryOAuthStore } from "./auth/memoryStore.js";
import { PostgresOAuthStore } from "./auth/postgresStore.js";
import { EstevaoOAuthProvider, LITURGY_SCOPE } from "./auth/provider.js";
import { createAuthRouter } from "./auth/router.js";
import { corsMiddleware } from "./auth/cors.js";
import type { OAuthStore } from "./auth/store.js";
import { UsageMeter } from "./access/meter.js";
import type { AccessContext } from "./access/gate.js";
import type { HttpClientOptions } from "./client/http.js";

const KEY_FORMAT = /^estevao_[0-9a-f]{48}$/;

export interface HttpEnv {
  /** Single-key mode: the server holds the upstream key. Unset → OAuth or passthrough. */
  apiKey?: string;
  /** Optional bearer token protecting the endpoint in single-key mode. */
  mcpToken?: string;
  baseUrl: string;
  /** Optional; see Config.defaultPrayerBook. */
  defaultPrayerBook?: string;
  timezone?: string;
  language?: string;
  allowedHosts?: string[];
  /** Present when the deployment is configured as an OAuth authorization server. */
  auth?: AuthEnv;
  /** Accept raw `X-API-Key` credentials even when OAuth is enabled. */
  allowApiKeyHeader?: boolean;
  /** Express `trust proxy` setting; defaults to one hop (Railway's edge). */
  trustProxy?: number | boolean | string;
  /** Test seam: fetch implementation used for upstream Estevão API calls. */
  upstreamFetch?: typeof fetch;
  /** Test seam: override the OAuth store (defaults to Postgres, or memory without DATABASE_URL). */
  store?: OAuthStore;
  /** Test seam: override Firebase ID token verification. */
  verifyIdentity?: IdentityVerifier;
}

export function loadHttpEnv(env: NodeJS.ProcessEnv = process.env): HttpEnv {
  const apiKey = env.ESTEVAO_API_KEY?.trim() || undefined;
  if (apiKey && !KEY_FORMAT.test(apiKey)) {
    throw new Error("ESTEVAO_API_KEY has an unexpected format.");
  }
  return {
    apiKey,
    mcpToken: env.ESTEVAO_MCP_TOKEN?.trim() || undefined,
    baseUrl: (env.ESTEVAO_BASE_URL ?? "https://api.caminhoanglicano.com.br").replace(/\/+$/, ""),
    defaultPrayerBook: env.ESTEVAO_DEFAULT_PRAYER_BOOK?.trim() || undefined,
    timezone: env.ESTEVAO_TIMEZONE,
    language: env.ESTEVAO_LANGUAGE,
    allowedHosts: env.ESTEVAO_MCP_ALLOWED_HOSTS?.split(",")
      .map((h) => h.trim())
      .filter(Boolean),
    auth: loadAuthEnv(env),
    allowApiKeyHeader: env.ESTEVAO_MCP_ALLOW_API_KEY_HEADER !== "false",
    trustProxy: parseTrustProxy(env.MCP_TRUST_PROXY),
  };
}

/** `false`/`true`, a hop count, or a comma-separated list of trusted addresses. */
function parseTrustProxy(value: string | undefined): number | boolean | string | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  return /^\d+$/.test(raw) ? Number(raw) : raw;
}

export interface AuthRuntime {
  provider: EstevaoOAuthProvider;
  store: OAuthStore;
  config: AuthEnv;
  /** Present when tiers are on: meters free and Ordo+ accounts. */
  meter?: UsageMeter;
}

/**
 * Streamable HTTP variant. Stateless (no sessions) so it scales horizontally.
 *
 * Auth modes, in resolution order per request:
 * - single-key: ESTEVAO_API_KEY set on the server; optionally require clients to
 *   send `Authorization: Bearer $ESTEVAO_MCP_TOKEN`.
 * - API key: the caller's own Estevão key in `X-API-Key` (or `Authorization: Bearer estevao_…`).
 * - OAuth 2.1: `Authorization: Bearer <token issued by this server>`, which resolves to
 *   the API key this server provisioned for that user (see src/auth/).
 */
export async function createApp(env: HttpEnv): Promise<express.Express> {
  const app = express();
  // Behind Railway (and any other edge), the client IP only arrives in X-Forwarded-For.
  // Without this, every visitor shares one rate-limit bucket and express-rate-limit
  // floods the logs with validation errors.
  app.set("trust proxy", env.trustProxy ?? 1);
  // Browser-based clients (web connectors, the MCP Inspector) need this before anything else.
  app.use(corsMiddleware);
  const runtime = await createAuthRuntime(env);

  if (runtime) {
    // The auth router must sit at the root, before the JSON body parser used by /mcp.
    app.use(
      createAuthRouter({
        provider: runtime.provider,
        issuer: runtime.config.publicUrl,
        resource: runtime.config.resource,
        firebase: runtime.config.firebase,
        firebaseHelperHost: runtime.config.firebaseAuthProxy
          ? runtime.config.firebaseHelperHost
          : undefined,
        portalUrl: runtime.config.portalUrl,
        docsUrl: runtime.config.docsUrl,
        tiers: Boolean(runtime.config.tiers),
        fetchFn: env.upstreamFetch,
      }),
    );
  }

  app.use(express.json({ limit: "1mb" }));

  // One upstream client per key so the per-key rate-limit token bucket is shared.
  const clients = new LRUCache<string, EstevaoApi>({ max: 100 });
  const apiFor = (key: string, onUnauthorized?: () => void, options?: HttpClientOptions): EstevaoApi => {
    let api = clients.get(key);
    if (!api) {
      const upstream = env.upstreamFetch ?? fetch;
      const fetchFn: typeof fetch = async (input, init) => {
        const response = await upstream(input, init);
        if (response.status === 401 && onUnauthorized) onUnauthorized();
        return response;
      };
      api = new EstevaoApi(new EstevaoHttpClient(env.baseUrl, key, fetchFn, options));
      clients.set(key, api);
    }
    return api;
  };
  // The server's own key serves every free and Ordo+ account: each one is metered before
  // it gets here, so no client-side pacing, and a 401 must never unlink anyone.
  const trustedServerKey = runtime?.config.tiers?.trustedServerKey;
  const sharedKeyOptions: HttpClientOptions = {
    throttle: false,
    ...(trustedServerKey ? { headers: { "X-Trusted-Server-Key": trustedServerKey } } : {}),
  };

  app.get("/healthz", (_req, res) => {
    res.json({
      ok: true,
      mode: env.apiKey ? "single-key" : runtime ? "oauth" : "passthrough",
      oauth: runtime ? { issuer: runtime.config.publicUrl.href, resource: runtime.config.resource.href } : undefined,
    });
  });

  const bearerAuth = runtime
    ? requireBearerAuth({
        verifier: runtime.provider,
        requiredScopes: [LITURGY_SCOPE],
        resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(runtime.config.resource),
      })
    : undefined;

  app.post("/mcp", async (req, res) => {
    const resolved = await resolveCredentials(req, res, env, runtime, bearerAuth);
    if (!resolved) return; // response already sent

    const config: Config = {
      apiKey: resolved.key,
      baseUrl: env.baseUrl,
      defaultPrayerBook: env.defaultPrayerBook,
      timezone: env.timezone,
      language: env.language,
    };
    const server = createEstevaoServer({
      api: resolved.sharedKey
        ? apiFor(resolved.key, undefined, sharedKeyOptions)
        : apiFor(resolved.key, resolved.onUnauthorized),
      config,
      account: resolved.account,
      access: resolved.access,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      ...(env.allowedHosts?.length
        ? { enableDnsRebindingProtection: true, allowedHosts: env.allowedHosts }
        : {}),
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("MCP request failed:", err);
      if (!res.headersSent) {
        res.status(500).json(jsonRpcError(-32603, "Internal server error"));
      }
    }
  });

  // Stateless mode: no SSE resumption stream, no sessions to delete. Clients that probe
  // with GET/DELETE before authenticating still get the auth challenge, so their OAuth
  // flow starts instead of dead-ending on a 405.
  const methodNotAllowed = (req: Request, res: Response) => {
    if (runtime && !extractApiKey(req) && !env.apiKey) {
      challengeUnauthorized(res, runtime);
      return;
    }
    res.status(405).json(jsonRpcError(-32000, "Method not allowed (stateless server)"));
  };
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);

  return app;
}

export async function createAuthRuntime(env: HttpEnv): Promise<AuthRuntime | undefined> {
  if (!env.auth) return undefined;
  const config = env.auth;

  const store =
    env.store ??
    (config.databaseUrl
      ? new PostgresOAuthStore(config.databaseUrl, config.databaseSsl)
      : new MemoryOAuthStore());
  await store.init();

  const provider = new EstevaoOAuthProvider({
    store,
    encryptionKey: config.encryptionKey,
    issuer: config.publicUrl,
    resource: config.resource,
    apiBaseUrl: env.baseUrl,
    verifyIdentity:
      env.verifyIdentity ?? createFirebaseIdentityVerifier(config.developerFirebaseProjectId),
    allowClientIdMetadataDocuments: config.allowClientIdMetadataDocuments,
    fetchFn: env.upstreamFetch,
    tiers: config.tiers ? { serverKey: config.tiers.serverKey, serviceKey: config.tiers.serviceKey } : undefined,
  });

  const meter = config.tiers ? new UsageMeter(store, env.timezone) : undefined;
  return { provider, store, config, meter };
}

type ResolvedCredentials = {
  key: string;
  /** The server's own key, shared by every free and Ordo+ account. */
  sharedKey?: boolean;
  /** The account's tier and meter, when tiers are on. */
  access?: AccessContext;
  onUnauthorized?: () => void;
  /** Only for OAuth sign-ins: the modes with a raw key have no account to save to. */
  account?: AccountPreferences;
};

async function resolveCredentials(
  req: Request,
  res: Response,
  env: HttpEnv,
  runtime: AuthRuntime | undefined,
  bearerAuth: ReturnType<typeof requireBearerAuth> | undefined,
): Promise<ResolvedCredentials | undefined> {
  if (env.apiKey) {
    if (env.mcpToken && req.headers.authorization !== `Bearer ${env.mcpToken}`) {
      res.status(401).json(jsonRpcError(-32001, "Invalid or missing bearer token"));
      return undefined;
    }
    return { key: env.apiKey };
  }

  const rawKey = extractApiKey(req);
  if (rawKey && (env.allowApiKeyHeader ?? true)) {
    return { key: rawKey };
  }

  if (runtime && bearerAuth) {
    // requireBearerAuth writes the 401/403 (with WWW-Authenticate) itself when it fails.
    const authorized = await runMiddleware(bearerAuth, req, res);
    if (!authorized) return undefined;
    const authInfo = (req as Request & { auth?: AuthInfo }).auth;
    if (!authInfo) {
      res.status(401).json(jsonRpcError(-32001, "Unauthorized"));
      return undefined;
    }
    try {
      const account = await runtime.provider.accountForToken(authInfo);
      const { tier } = account;
      const meter = runtime.meter;
      const access: AccessContext | undefined = tier
        ? {
            tier,
            consume: () =>
              meter && (tier === "free" || tier === "ordo_plus")
                ? meter.consume(account.identityId, tier)
                : Promise.resolve({ ok: true as const }),
          }
        : undefined;
      return {
        key: account.key,
        sharedKey: account.sharedKey,
        access,
        onUnauthorized: account.sharedKey
          ? undefined
          : () => void runtime.provider.invalidateIdentityKey(authInfo),
        account: {
          prayerBook: account.prayerBook,
          savePrayerBook: (code) => runtime.provider.saveAccountPrayerBook(account.identityId, code),
        },
      };
    } catch {
      res
        .status(401)
        .json(jsonRpcError(-32001, "This connection is no longer linked to an Estevão API key. Reconnect."));
      return undefined;
    }
  }

  if (runtime) {
    challengeUnauthorized(res, runtime);
    return undefined;
  }

  res
    .status(401)
    .json(
      jsonRpcError(
        -32001,
        "Missing Estevão API key. Send it in the X-API-Key header (estevao_… format).",
      ),
    );
  return undefined;
}

/** RFC 9728 challenge: tells the client where to find this server's auth metadata. */
function challengeUnauthorized(res: Response, runtime: AuthRuntime): void {
  res
    .status(401)
    .set(
      "WWW-Authenticate",
      `Bearer error="invalid_token", scope="${LITURGY_SCOPE}", resource_metadata="${getOAuthProtectedResourceMetadataUrl(runtime.config.resource)}"`,
    )
    .json(jsonRpcError(-32001, "Authorization required."));
}

function extractApiKey(req: Request): string | undefined {
  const header = req.headers["x-api-key"];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  if (fromHeader && KEY_FORMAT.test(fromHeader)) return fromHeader;
  const bearer = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  return bearer && KEY_FORMAT.test(bearer) ? bearer : undefined;
}

/** Runs an express middleware and reports whether it passed control on. */
function runMiddleware(
  middleware: ReturnType<typeof requireBearerAuth>,
  req: Request,
  res: Response,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value: boolean) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    res.once("finish", () => settle(false));
    res.once("close", () => settle(false));
    void middleware(req, res, () => settle(true));
  });
}

function jsonRpcError(code: number, message: string) {
  return { jsonrpc: "2.0", error: { code, message }, id: null };
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop()!);
if (isMain) {
  const env = loadHttpEnv();
  const port = Number(process.env.PORT ?? 3333);
  createApp(env)
    .then((app) => {
      app.listen(port, () => {
        const mode = env.apiKey ? "single-key" : env.auth ? "oauth" : "passthrough";
        console.error(
          `estevao-mcp HTTP listening on :${port} (${mode} mode, upstream ${env.baseUrl})`,
        );
        if (env.auth && !env.auth.databaseUrl) {
          console.error(
            "WARNING: no DATABASE_URL set — OAuth state is in memory and will be lost on restart.",
          );
        }
      });
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
