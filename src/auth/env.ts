import { parseEncryptionKey } from "./crypto.js";
import type { FirebaseWebConfig } from "./consentPage.js";
import { firebaseHelperHost } from "./firebaseProxy.js";

export interface AuthEnv {
  publicUrl: URL;
  resource: URL;
  databaseUrl?: string;
  databaseSsl: boolean;
  encryptionKey: Buffer;
  developerFirebaseProjectId: string;
  firebase: FirebaseWebConfig;
  /** Upstream `<project>.firebaseapp.com` host behind the sign-in proxy. */
  firebaseHelperHost: string;
  /** Serve Firebase's sign-in helper from this origin (see firebaseProxy.ts). */
  firebaseAuthProxy: boolean;
  portalUrl: string;
  docsUrl?: string;
  allowClientIdMetadataDocuments: boolean;
  /** Free, Ordo+ and plan tiers. Unset: every account needs an API plan, as before. */
  tiers?: TiersEnv;
}

export interface TiersEnv {
  /** MCP_SERVER_KEY: the secret the Estevão API expects on POST /api/v1/mcp/access. */
  serverKey: string;
  /** ESTEVAO_MCP_SERVICE_KEY: this server's own API key, for free and Ordo+ accounts. */
  serviceKey: string;
  /**
   * ESTEVAO_TRUSTED_SERVER_KEY: sent with the service key so the API meters it by the
   * trusted-server budget instead of one key's daily limit. Without it, every free and
   * Ordo+ account shares a single key's limits.
   */
  trustedServerKey?: string;
}

const SERVICE_KEY_FORMAT = /^estevao_[0-9a-f]{48}$/;

/**
 * Tiers need both secrets. With only one, the server keeps running as before tiers
 * existed and says so in the log: the two are set at different times (one comes from
 * the API, the other is a key created in the admin), and a missing one must not take
 * the hosted server down.
 */
export function loadTiersEnv(env: NodeJS.ProcessEnv): TiersEnv | undefined {
  const serverKey = env.MCP_SERVER_KEY?.trim();
  const serviceKey = env.ESTEVAO_MCP_SERVICE_KEY?.trim();
  if (!serverKey && !serviceKey) return undefined;
  if (!serverKey || !serviceKey) {
    const missing = serverKey ? "ESTEVAO_MCP_SERVICE_KEY" : "MCP_SERVER_KEY";
    console.error(`[tier] tiers are off: ${missing} is not set, so every account still needs an API plan.`);
    return undefined;
  }
  if (!SERVICE_KEY_FORMAT.test(serviceKey)) {
    throw new Error("ESTEVAO_MCP_SERVICE_KEY has an unexpected format.");
  }
  return { serverKey, serviceKey, trustedServerKey: env.ESTEVAO_TRUSTED_SERVER_KEY?.trim() || undefined };
}

const REQUIRED = [
  "MCP_PUBLIC_URL",
  "MCP_ENCRYPTION_KEY",
  "DEVELOPER_FIREBASE_PROJECT_ID",
  "FIREBASE_API_KEY",
  "FIREBASE_AUTH_DOMAIN",
] as const;

/**
 * OAuth is enabled when the whole set of variables is present. A partial set is a
 * configuration mistake, not a reason to silently fall back to API-key-only mode.
 */
export function loadAuthEnv(env: NodeJS.ProcessEnv = process.env): AuthEnv | undefined {
  const present = REQUIRED.filter((name) => env[name]?.trim());
  if (present.length === 0) return undefined;
  if (present.length < REQUIRED.length) {
    const missing = REQUIRED.filter((name) => !env[name]?.trim());
    throw new Error(
      `OAuth is partially configured. Missing: ${missing.join(", ")}. ` +
        "Set all of them, or none to run in API-key mode.",
    );
  }

  const publicUrl = new URL(env.MCP_PUBLIC_URL!.replace(/\/+$/, ""));
  if (publicUrl.protocol !== "https:" && !isLoopback(publicUrl.hostname)) {
    throw new Error("MCP_PUBLIC_URL must use https (except on localhost).");
  }

  const projectId = env.FIREBASE_PROJECT_ID?.trim() || env.DEVELOPER_FIREBASE_PROJECT_ID!.trim();
  const upstreamAuthDomain = env.FIREBASE_AUTH_DOMAIN!.trim();
  const authProxy = parseBoolean(env.MCP_FIREBASE_AUTH_PROXY) ?? true;

  return {
    publicUrl,
    resource: new URL("/mcp", publicUrl),
    databaseUrl: env.DATABASE_URL?.trim() || undefined,
    databaseSsl: parseBoolean(env.MCP_DATABASE_SSL) ?? isManagedDatabase(env.DATABASE_URL),
    encryptionKey: parseEncryptionKey(env.MCP_ENCRYPTION_KEY!),
    developerFirebaseProjectId: env.DEVELOPER_FIREBASE_PROJECT_ID!.trim(),
    firebase: {
      apiKey: env.FIREBASE_API_KEY!.trim(),
      // Same-origin when proxying, so Safari's ITP and in-app browsers stop
      // breaking the sign-in round trip.
      authDomain: authProxy ? publicUrl.host : upstreamAuthDomain,
      projectId,
    },
    firebaseHelperHost: firebaseHelperHost(upstreamAuthDomain, projectId),
    firebaseAuthProxy: authProxy,
    portalUrl: (env.ESTEVAO_PORTAL_URL ?? "https://estevao.caminhoanglicano.com.br").replace(
      /\/+$/,
      "",
    ),
    docsUrl: env.ESTEVAO_DOCS_URL?.trim() || undefined,
    allowClientIdMetadataDocuments: parseBoolean(env.MCP_ALLOW_CLIENT_ID_METADATA_DOCUMENTS) ?? true,
    tiers: loadTiersEnv(env),
  };
}

function parseBoolean(value: string | undefined): boolean | undefined {
  if (value == null || value.trim() === "") return undefined;
  return ["1", "true", "yes"].includes(value.trim().toLowerCase());
}

function isManagedDatabase(url: string | undefined): boolean {
  if (!url) return false;
  return !/@(localhost|127\.0\.0\.1|[a-z0-9-]+\.railway\.internal)[:/]/i.test(url);
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}
