import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp, type HttpEnv } from "../src/http.js";
import { MemoryOAuthStore } from "../src/auth/memoryStore.js";
import { parseEncryptionKey } from "../src/auth/crypto.js";
import { InvalidIdentityTokenError } from "../src/auth/firebase.js";
import type { AuthEnv } from "../src/auth/env.js";
import { clearCache } from "../src/cache/lru.js";
import calendarDay from "./fixtures/calendar-day.json" with { type: "json" };
import prayerBooks from "./fixtures/prayer-books.json" with { type: "json" };

const API_BASE = "https://api.test";
const MINTED_KEY = `estevao_${"b".repeat(48)}`;
const SERVICE_KEY = `estevao_${"c".repeat(48)}`;
const TIERS = { serverKey: "mcp-server-secret", serviceKey: SERVICE_KEY, trustedServerKey: "trusted-secret" };
const CLIENT_REDIRECT = "http://127.0.0.1:59999/callback";
const ENCRYPTION_KEY = "a".repeat(64);

interface Upstream {
  fetch: typeof fetch;
  calls: Array<{ url: string; apiKey?: string; authorization?: string; trustedServer?: string }>;
  keyCreations: number;
  keyLimitReached: boolean;
  /** What POST /api/v1/mcp/access answers; undefined makes it fail. */
  tier?: string;
  tierLookups: Array<{ serverKey?: string; body: Record<string, unknown> }>;
}

/** Stubs the two Estevão API surfaces the OAuth flow touches, and records every call. */
function upstream(): Upstream {
  const state: Upstream = {
    calls: [],
    keyCreations: 0,
    keyLimitReached: false,
    tier: "free",
    tierLookups: [],
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(request.url);
      state.calls.push({
        url: url.pathname,
        apiKey: request.headers.get("X-API-Key") ?? undefined,
        authorization: request.headers.get("Authorization") ?? undefined,
        trustedServer: request.headers.get("X-Trusted-Server-Key") ?? undefined,
      });

      if (url.pathname === "/api/v1/mcp/access" && request.method === "POST") {
        state.tierLookups.push({
          serverKey: request.headers.get("X-Mcp-Server-Key") ?? undefined,
          body: (await request.json()) as Record<string, unknown>,
        });
        if (!state.tier) return Response.json({ error: "down" }, { status: 503 });
        return Response.json({ tier: state.tier, plan_code: null });
      }

      if (url.pathname === "/api/v1/developers/api_keys" && request.method === "POST") {
        if (state.keyLimitReached) {
          return Response.json({ error: "Key limit reached (max: 3)" }, { status: 403 });
        }
        state.keyCreations += 1;
        return Response.json(
          { id: 7, full_key: MINTED_KEY, key_preview: "estevao_bbbbbbbb…bbbb" },
          { status: 201 },
        );
      }
      if (url.host === "estevao-portal.firebaseapp.com") {
        return new Response(`handler for ${url.pathname}${url.search}`, {
          status: 200,
          headers: {
            "Content-Type": "text/html",
            "Set-Cookie": "firebaseSignIn=1; Path=/; HttpOnly",
          },
        });
      }
      if (url.pathname === "/api/v1/prayer_books") {
        return Response.json(prayerBooks);
      }
      if (/\/api\/v1\/calendar\/\d+\/\d+\/\d+$/.test(url.pathname)) {
        return Response.json(calendarDay);
      }
      return Response.json({ error: { message: "not stubbed" } }, { status: 404 });
    },
  };
  return state;
}

async function reservePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

function authEnv(port: number): AuthEnv {
  const publicUrl = new URL(`http://127.0.0.1:${port}`);
  return {
    publicUrl,
    resource: new URL("/mcp", publicUrl),
    databaseSsl: false,
    encryptionKey: parseEncryptionKey(ENCRYPTION_KEY),
    developerFirebaseProjectId: "estevao-portal",
    firebase: { apiKey: "fake", authDomain: publicUrl.host, projectId: "estevao-portal" },
    firebaseHelperHost: "estevao-portal.firebaseapp.com",
    firebaseAuthProxy: true,
    portalUrl: "https://estevao.example",
    allowClientIdMetadataDocuments: true,
  };
}

interface Harness {
  origin: string;
  server: Server;
  up: Upstream;
  store: MemoryOAuthStore;
}

async function start(overrides: Partial<HttpEnv> = {}, reservedPort?: number): Promise<Harness> {
  const port = reservedPort ?? (await reservePort());
  const up = upstream();
  const store = new MemoryOAuthStore();
  const env: HttpEnv = {
    baseUrl: API_BASE,
    defaultPrayerBook: "loc_2015",
    upstreamFetch: up.fetch,
    auth: authEnv(port),
    store,
    verifyIdentity: async (idToken: string) => {
      if (idToken !== "valid-id-token") {
        throw new InvalidIdentityTokenError("Could not verify the sign-in token.");
      }
      return { providerUid: "firebase-uid-1", email: "dev@example.com", name: "Dev" };
    },
    ...overrides,
  };
  const app = await createApp(env);
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(port, "127.0.0.1", () => resolve(s));
  });
  return { origin: `http://127.0.0.1:${port}`, server, up, store };
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

async function registerClient(origin: string): Promise<string> {
  const response = await fetch(`${origin}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Test MCP Client",
      redirect_uris: [CLIENT_REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

async function authorize(
  origin: string,
  clientId: string,
  challenge: string,
  extra: Record<string, string> = {},
): Promise<Response> {
  const url = new URL("/authorize", origin);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", CLIENT_REDIRECT);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("scope", "liturgy:read");
  url.searchParams.set("state", "state-123");
  url.searchParams.set("resource", `${origin}/mcp`);
  for (const [key, value] of Object.entries(extra)) url.searchParams.set(key, value);
  return fetch(url, { redirect: "manual" });
}

/** Runs the whole browser-side flow and returns the authorization code. */
async function grantCode(
  origin: string,
  clientId: string,
  challenge: string,
  idToken = "valid-id-token",
): Promise<{ code: string; state: string | null }> {
  const authorizeResponse = await authorize(origin, clientId, challenge);
  expect(authorizeResponse.status).toBe(302);
  const consentUrl = new URL(authorizeResponse.headers.get("location")!);
  const requestId = consentUrl.searchParams.get("request")!;

  const approval = await fetch(`${origin}/oauth/approve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ request: requestId, id_token: idToken }),
  });
  const body = (await approval.json()) as { redirect_to?: string; message?: string };
  expect(approval.status, body.message).toBe(200);
  const redirect = new URL(body.redirect_to!);
  return { code: redirect.searchParams.get("code")!, state: redirect.searchParams.get("state") };
}

async function exchangeCode(
  origin: string,
  clientId: string,
  code: string,
  verifier: string,
): Promise<Response> {
  return fetch(`${origin}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: CLIENT_REDIRECT,
      resource: `${origin}/mcp`,
    }),
  });
}

beforeEach(() => clearCache());

describe("OAuth discovery", () => {
  it("advertises protected resource metadata at both well-known paths", async () => {
    const { origin, server } = await start();
    try {
      for (const path of [
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-protected-resource/mcp",
      ]) {
        const metadata = (await (await fetch(`${origin}${path}`)).json()) as Record<string, any>;
        expect(metadata.resource).toBe(`${origin}/mcp`);
        expect(metadata.authorization_servers).toContain(`${origin}/`);
        expect(metadata.scopes_supported).toContain("liturgy:read");
      }
    } finally {
      server.close();
    }
  });

  it("advertises an OAuth 2.1 authorization server with PKCE, DCR and CIMD", async () => {
    const { origin, server } = await start();
    try {
      const metadata = (await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json()) as Record<string, any>;
      expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
      expect(metadata.registration_endpoint).toBe(`${origin}/register`);
      expect(metadata.client_id_metadata_document_supported).toBe(true);
      expect(metadata.grant_types_supported).toContain("refresh_token");
    } finally {
      server.close();
    }
  });

  it("challenges unauthenticated MCP requests with resource metadata", async () => {
    const { origin, server } = await start();
    try {
      const response = await fetch(`${origin}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(response.status).toBe(401);
      const challenge = response.headers.get("www-authenticate")!;
      expect(challenge).toContain(`resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`);
      expect(challenge).toContain('scope="liturgy:read"');
    } finally {
      server.close();
    }
  });
});

describe("OAuth authorization flow", () => {
  it("signs a user in, provisions an API key and serves MCP with the issued token", async () => {
    const { origin, server, up } = await start();
    try {
      const clientId = await registerClient(origin);
      const { verifier, challenge } = pkce();
      const { code, state } = await grantCode(origin, clientId, challenge);
      expect(state).toBe("state-123");

      const tokenResponse = await exchangeCode(origin, clientId, code, verifier);
      expect(tokenResponse.status).toBe(200);
      const tokens = (await tokenResponse.json()) as {
        access_token: string;
        refresh_token: string;
        token_type: string;
        scope: string;
      };
      expect(tokens.token_type).toBe("Bearer");
      expect(tokens.scope).toBe("liturgy:read");
      expect(up.keyCreations).toBe(1);

      const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
      });
      const client = new Client({ name: "oauth-test", version: "0.0.0" });
      await client.connect(transport);
      const result = await client.callTool({
        name: "get_liturgical_day",
        arguments: { date: "2026-07-14" },
      });
      const text = (result.content as Array<{ type: string; text?: string }>)[0].text!;
      expect(JSON.parse(text).season).toBe("Tempo Comum");
      await client.close();

      // The upstream API only ever sees the provisioned key — never the client's token.
      const liturgicalCalls = up.calls.filter((call) => call.url.startsWith("/api/v1/calendar"));
      expect(liturgicalCalls.length).toBeGreaterThan(0);
      for (const call of liturgicalCalls) expect(call.apiKey).toBe(MINTED_KEY);
      expect(up.calls.some((call) => call.authorization?.includes(tokens.access_token))).toBe(false);
    } finally {
      server.close();
    }
  });

  it("remembers the user's prayer book across conversations", async () => {
    // No server default: the hosted deployment leaves ESTEVAO_DEFAULT_PRAYER_BOOK unset.
    const { origin, server, store } = await start({ defaultPrayerBook: undefined });
    try {
      const clientId = await registerClient(origin);
      const { verifier, challenge } = pkce();
      const { code } = await grantCode(origin, clientId, challenge);
      const tokens = (await (await exchangeCode(origin, clientId, code, verifier)).json()) as {
        access_token: string;
      };
      const connect = async () => {
        const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
        });
        const client = new Client({ name: "oauth-test", version: "0.0.0" });
        await client.connect(transport);
        return client;
      };
      const firstText = (result: Awaited<ReturnType<Client["callTool"]>>) =>
        (result.content as Array<{ type: string; text?: string }>)[0].text!;

      // First conversation: nothing saved yet, so the tool asks and the account can save.
      const first = await connect();
      expect(first.getInstructions()).toMatch(/set_default_prayer_book/);
      const asked = await first.callTool({ name: "get_liturgical_day", arguments: { date: "2026-07-14" } });
      expect(JSON.parse(firstText(asked)).prayerBookRequired).toBe(true);
      const saved = await first.callTool({ name: "set_default_prayer_book", arguments: { prayer_book: "loc_2015" } });
      expect(JSON.parse(firstText(saved))).toMatchObject({ saved: true, prayerBook: { code: "loc_2015" } });
      await first.close();

      const identity = await store.findIdentityByProviderUid("firebase-uid-1");
      expect(identity?.prayerBook).toBe("loc_2015");

      // A later conversation uses the saved book without asking.
      const second = await connect();
      expect(second.getInstructions()).toMatch(/The user saved loc_2015/);
      const day = await second.callTool({ name: "get_liturgical_day", arguments: { date: "2026-07-14" } });
      expect(JSON.parse(firstText(day))).toMatchObject({ season: "Tempo Comum", prayerBook: "loc_2015" });
      await second.close();
    } finally {
      server.close();
    }
  });

  it("offers no account tools to raw API-key callers", async () => {
    const { origin, server } = await start({ defaultPrayerBook: undefined });
    try {
      const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
        requestInit: { headers: { "X-API-Key": `estevao_${"a".repeat(48)}` } },
      });
      const client = new Client({ name: "key-test", version: "0.0.0" });
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).not.toContain("set_default_prayer_book");
      expect(client.getInstructions()).not.toMatch(/set_default_prayer_book/);
      await client.close();
    } finally {
      server.close();
    }
  });

  it("reuses the stored key on a second grant instead of minting another", async () => {
    const { origin, server, up } = await start();
    try {
      const clientId = await registerClient(origin);
      const first = pkce();
      await grantCode(origin, clientId, first.challenge);
      const second = pkce();
      await grantCode(origin, clientId, second.challenge);
      expect(up.keyCreations).toBe(1);
    } finally {
      server.close();
    }
  });

  it("rotates refresh tokens and rejects the used one", async () => {
    const { origin, server } = await start();
    try {
      const clientId = await registerClient(origin);
      const { verifier, challenge } = pkce();
      const { code } = await grantCode(origin, clientId, challenge);
      const tokens = (await (await exchangeCode(origin, clientId, code, verifier)).json()) as {
        refresh_token: string;
      };

      const refresh = async (token: string) =>
        fetch(`${origin}/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: token,
            client_id: clientId,
          }),
        });

      const rotated = await refresh(tokens.refresh_token);
      expect(rotated.status).toBe(200);
      const replay = await refresh(tokens.refresh_token);
      expect(replay.status).toBe(400);
      expect(((await replay.json()) as { error: string }).error).toBe("invalid_grant");
    } finally {
      server.close();
    }
  });
});

describe("OAuth hardening", () => {
  it("rejects a token exchange with the wrong PKCE verifier", async () => {
    const { origin, server } = await start();
    try {
      const clientId = await registerClient(origin);
      const { challenge } = pkce();
      const { code } = await grantCode(origin, clientId, challenge);
      const response = await exchangeCode(origin, clientId, code, pkce().verifier);
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toBe("invalid_grant");
    } finally {
      server.close();
    }
  });

  it("rejects a replayed authorization code", async () => {
    const { origin, server } = await start();
    try {
      const clientId = await registerClient(origin);
      const { verifier, challenge } = pkce();
      const { code } = await grantCode(origin, clientId, challenge);
      expect((await exchangeCode(origin, clientId, code, verifier)).status).toBe(200);
      const replay = await exchangeCode(origin, clientId, code, verifier);
      expect(replay.status).toBe(400);
      expect(((await replay.json()) as { error: string }).error).toBe("invalid_grant");
    } finally {
      server.close();
    }
  });

  it("refuses to issue tokens for a foreign resource", async () => {
    const { origin, server } = await start();
    try {
      const clientId = await registerClient(origin);
      const { challenge } = pkce();
      const response = await authorize(origin, clientId, challenge, {
        resource: "https://evil.example/mcp",
      });
      expect(response.status).toBe(302);
      const redirect = new URL(response.headers.get("location")!);
      expect(redirect.origin + redirect.pathname).toBe(CLIENT_REDIRECT);
      expect(redirect.searchParams.get("error")).toBe("invalid_target");
    } finally {
      server.close();
    }
  });

  it("rejects an unregistered redirect_uri before redirecting anywhere", async () => {
    const { origin, server } = await start();
    try {
      const clientId = await registerClient(origin);
      const { challenge } = pkce();
      const response = await authorize(origin, clientId, challenge, {
        redirect_uri: "https://evil.example/callback",
      });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toBe("invalid_request");
    } finally {
      server.close();
    }
  });

  it("rejects an unverifiable sign-in token", async () => {
    const { origin, server } = await start();
    try {
      const clientId = await registerClient(origin);
      const { challenge } = pkce();
      const authorizeResponse = await authorize(origin, clientId, challenge);
      const requestId = new URL(authorizeResponse.headers.get("location")!).searchParams.get("request")!;
      const approval = await fetch(`${origin}/oauth/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: requestId, id_token: "forged" }),
      });
      expect(approval.status).toBe(401);
      expect(((await approval.json()) as { error: string }).error).toBe("invalid_identity_token");
    } finally {
      server.close();
    }
  });

  it("explains the Estevão key limit instead of failing silently", async () => {
    const { origin, server, up } = await start();
    up.keyLimitReached = true;
    try {
      const clientId = await registerClient(origin);
      const { challenge } = pkce();
      const authorizeResponse = await authorize(origin, clientId, challenge);
      const requestId = new URL(authorizeResponse.headers.get("location")!).searchParams.get("request")!;
      const approval = await fetch(`${origin}/oauth/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: requestId, id_token: "valid-id-token" }),
      });
      expect(approval.status).toBe(409);
      const body = (await approval.json()) as { error: string; message: string };
      expect(body.error).toBe("key_limit_reached");
      expect(body.message).toContain("developer portal");
    } finally {
      server.close();
    }
  });

  it("rejects an access token minted for another resource", async () => {
    const { origin, server, store } = await start();
    try {
      const clientId = await registerClient(origin);
      const { verifier, challenge } = pkce();
      const { code } = await grantCode(origin, clientId, challenge);
      const tokens = (await (await exchangeCode(origin, clientId, code, verifier)).json()) as {
        access_token: string;
      };

      // Simulate a token whose audience is a different MCP deployment.
      const { tokenHash } = await import("../src/auth/crypto.js");
      const stored = await store.getToken(tokenHash(tokens.access_token));
      await store.createToken({ ...stored!, resource: "https://other.example/mcp" });

      const response = await fetch(`${origin}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(response.status).toBe(401);
    } finally {
      server.close();
    }
  });

  it("renders the consent screen with the client name", async () => {
    const { origin, server } = await start();
    try {
      const clientId = await registerClient(origin);
      const { challenge } = pkce();
      const authorizeResponse = await authorize(origin, clientId, challenge);
      const consentUrl = authorizeResponse.headers.get("location")!;
      const page = await (await fetch(consentUrl)).text();
      expect(page).toContain("Test MCP Client");
      expect(page).toContain("Entrar com Google");
      // A wrong account can be swapped without leaving the page.
      expect(page).toContain("Usar outra conta");
      expect(page).toContain('prompt: "select_account"');
    } finally {
      server.close();
    }
  });

  it("still accepts plain API keys for existing integrations", async () => {
    const { origin, server } = await start();
    try {
      const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
        requestInit: { headers: { "X-API-Key": `estevao_${"c".repeat(48)}` } },
      });
      const client = new Client({ name: "legacy-test", version: "0.0.0" });
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.length).toBe(13);
      await client.close();
    } finally {
      server.close();
    }
  });
});

describe("client compatibility", () => {
  it("answers CORS preflight so browser-based clients can connect", async () => {
    const { origin, server } = await start();
    try {
      const response = await fetch(`${origin}/mcp`, {
        method: "OPTIONS",
        headers: {
          Origin: "https://claude.ai",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "authorization, content-type, mcp-protocol-version",
        },
      });
      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBe("https://claude.ai");
      const allowed = response.headers.get("access-control-allow-headers")!.toLowerCase();
      expect(allowed).toContain("authorization");
      expect(allowed).toContain("mcp-protocol-version");
    } finally {
      server.close();
    }
  });

  it("exposes the auth challenge to browser JavaScript", async () => {
    const { origin, server } = await start();
    try {
      const response = await fetch(`${origin}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://claude.ai" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(response.status).toBe(401);
      expect(response.headers.get("access-control-expose-headers")!.toLowerCase()).toContain(
        "www-authenticate",
      );
    } finally {
      server.close();
    }
  });

  it("challenges unauthenticated GET probes instead of dead-ending on 405", async () => {
    const { origin, server } = await start();
    try {
      const response = await fetch(`${origin}/mcp`, { headers: { Accept: "text/event-stream" } });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain("resource_metadata=");
    } finally {
      server.close();
    }
  });

  it("serves the same authorization server metadata at every spelling clients probe", async () => {
    const { origin, server } = await start();
    try {
      const paths = [
        "/.well-known/oauth-authorization-server",
        "/.well-known/oauth-authorization-server/mcp",
        "/.well-known/openid-configuration",
        "/.well-known/openid-configuration/mcp",
      ];
      const documents = await Promise.all(
        paths.map(async (path) => {
          const response = await fetch(`${origin}${path}`);
          expect(response.status, path).toBe(200);
          return response.json() as Promise<Record<string, any>>;
        }),
      );
      for (const document of documents) {
        expect(document.token_endpoint).toBe(`${origin}/token`);
        expect(document.code_challenge_methods_supported).toEqual(["S256"]);
      }
    } finally {
      server.close();
    }
  });

  it("grants the read scope even when a client asks for unrelated scopes", async () => {
    const { origin, server } = await start();
    try {
      const clientId = await registerClient(origin);
      const { verifier, challenge } = pkce();
      const authorizeResponse = await authorize(origin, clientId, challenge, {
        scope: "openid profile email",
      });
      expect(authorizeResponse.status).toBe(302);
      const requestId = new URL(authorizeResponse.headers.get("location")!).searchParams.get("request")!;
      const approval = await fetch(`${origin}/oauth/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: requestId, id_token: "valid-id-token" }),
      });
      const code = new URL(((await approval.json()) as { redirect_to: string }).redirect_to)
        .searchParams.get("code")!;
      const tokens = (await (await exchangeCode(origin, clientId, code, verifier)).json()) as {
        scope: string;
      };
      expect(tokens.scope).toBe("liturgy:read");
    } finally {
      server.close();
    }
  });

  it("accepts HTTP Basic client authentication at the token endpoint", async () => {
    const { origin, server } = await start();
    try {
      // A confidential client: registering without token_endpoint_auth_method: none
      // makes the server issue a client secret.
      const registration = (await (
        await fetch(`${origin}/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client_name: "Confidential Client",
            redirect_uris: [CLIENT_REDIRECT],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "client_secret_basic",
          }),
        })
      ).json()) as { client_id: string; client_secret: string };

      const { verifier, challenge } = pkce();
      const { code } = await grantCode(origin, registration.client_id, challenge);
      const basic = Buffer.from(
        `${registration.client_id}:${registration.client_secret}`,
      ).toString("base64");

      const response = await fetch(`${origin}/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${basic}`,
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: CLIENT_REDIRECT,
        }),
      });
      expect(response.status).toBe(200);
      expect(((await response.json()) as { access_token: string }).access_token).toMatch(/^emcp_at_/);
    } finally {
      server.close();
    }
  });
});

describe("Firebase sign-in helper proxy", () => {
  it("serves the sign-in helper from this origin, cookies included", async () => {
    const { origin, server } = await start();
    try {
      const response = await fetch(`${origin}/__/auth/handler?providerId=google.com`, {
        redirect: "manual",
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("handler for /__/auth/handler?providerId=google.com");
      expect(response.headers.get("set-cookie")).toContain("firebaseSignIn=1");
    } finally {
      server.close();
    }
  });

  it("points the consent page at this origin and signs in by redirect", async () => {
    const { origin, server } = await start();
    try {
      const clientId = await registerClient(origin);
      const { challenge } = pkce();
      const authorizeResponse = await authorize(origin, clientId, challenge);
      const page = await (await fetch(authorizeResponse.headers.get("location")!)).text();

      // Same-origin authDomain is what keeps in-app browsers and Safari's ITP
      // from breaking the sign-in round trip.
      expect(page).toContain(`"authDomain":"127.0.0.1:${new URL(origin).port}"`);
      expect(page).toContain("signInWithRedirect");
      expect(page).toContain("getRedirectResult");
      expect(page).not.toContain("signInWithPopup");
    } finally {
      server.close();
    }
  });
});

describe("diagnostics", () => {
  it("accepts sign-in beacons from the consent screen", async () => {
    const { origin, server } = await start();
    try {
      const response = await fetch(`${origin}/oauth/diagnostics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: "abc", stage: "redirect-error", code: "auth/internal-error" }),
      });
      expect(response.status).toBe(204);
    } finally {
      server.close();
    }
  });

  it("trusts the edge proxy so rate limits are keyed per client", async () => {
    const port = await reservePort();
    const app = await createApp({
      baseUrl: API_BASE,
      defaultPrayerBook: "loc_2015",
      upstreamFetch: upstream().fetch,
      auth: authEnv(port),
      store: new MemoryOAuthStore(),
    });
    expect(app.get("trust proxy")).toBe(1);
  });
});

describe("tiers", () => {
  async function startWithTiers(tier: string | undefined) {
    const port = await reservePort();
    const harness = await start({ auth: { ...authEnv(port), tiers: TIERS } }, port);
    harness.up.tier = tier;
    return harness;
  }

  async function connectWithTokens(origin: string): Promise<{ client: Client; refresh: string; clientId: string }> {
    const clientId = await registerClient(origin);
    const { verifier, challenge } = pkce();
    const { code } = await grantCode(origin, clientId, challenge);
    const tokens = (await (await exchangeCode(origin, clientId, code, verifier)).json()) as {
      access_token: string;
      refresh_token: string;
    };
    const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
    });
    const client = new Client({ name: "tier-test", version: "0.0.0" });
    await client.connect(transport);
    return { client, refresh: tokens.refresh_token, clientId };
  }

  const text = (result: Awaited<ReturnType<Client["callTool"]>>) =>
    (result.content as Array<{ type: string; text?: string }>)[0].text!;

  it("connects an account without a plan on the free tier, without minting a key", async () => {
    const { origin, server, up } = await startWithTiers("free");
    try {
      const { client } = await connectWithTokens(origin);
      expect(up.keyCreations).toBe(0);
      expect(up.tierLookups[0].serverKey).toBe("mcp-server-secret");
      expect(up.tierLookups[0].body).toMatchObject({ provider_uid: "firebase-uid-1", email_verified: false });

      const day = JSON.parse(text(await client.callTool({ name: "get_liturgical_day", arguments: { date: "2026-07-14" } })));
      expect(day.season).toBe("Tempo Comum");
      // No liturgical text on the free tier, and the model is told where it went.
      expect(day.collects).toBeUndefined();
      expect(day.liturgicalText).toContain("Ordo+");

      const calendarCalls = up.calls.filter((call) => call.url.startsWith("/api/v1/calendar"));
      for (const call of calendarCalls) {
        expect(call.apiKey).toBe(SERVICE_KEY);
        expect(call.trustedServer).toBe("trusted-secret");
      }
      await client.close();
    } finally {
      server.close();
    }
  });

  it("keeps the full Daily Office for Ordo+", async () => {
    const { origin, server, up } = await startWithTiers("free");
    try {
      const { client } = await connectWithTokens(origin);
      const before = up.calls.length;
      const office = await client.callTool({ name: "get_daily_office", arguments: { office: "morning" } });
      expect(text(office)).toContain("O ofício completo faz parte do Ordo+.");
      // Refused before reaching the API.
      expect(up.calls.slice(before).some((call) => call.url.includes("daily_office"))).toBe(false);
      await client.close();
    } finally {
      server.close();
    }
  });

  it("stops a free account at 50 calls a day with the limit message", async () => {
    const { origin, server, store } = await startWithTiers("free");
    try {
      const { client } = await connectWithTokens(origin);
      const identity = await store.findIdentityByProviderUid("firebase-uid-1");
      // Spend the day's allowance directly, so the test does not hit the per-minute window.
      const day = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Sao_Paulo",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(Date.now());
      for (let i = 0; i < 50; i += 1) await store.incrementUsage(identity!.id, day);

      const result = await client.callTool({ name: "list_prayer_books", arguments: {} });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("Você usou as 50 consultas grátis de hoje.");
      await client.close();
    } finally {
      server.close();
    }
  });

  it("gives an Ordo+ account every tool and the liturgical text", async () => {
    const { origin, server } = await startWithTiers("ordo_plus");
    try {
      const { client } = await connectWithTokens(origin);
      const day = JSON.parse(text(await client.callTool({ name: "get_liturgical_day", arguments: { date: "2026-07-14" } })));
      expect(day.collects).toBeDefined();
      await client.close();
    } finally {
      server.close();
    }
  });

  it("keeps a plan account on its own key", async () => {
    const { origin, server, up } = await startWithTiers("plan");
    try {
      const { client } = await connectWithTokens(origin);
      expect(up.keyCreations).toBe(1);
      await client.callTool({ name: "get_liturgical_day", arguments: { date: "2026-07-14" } });
      const calendarCalls = up.calls.filter((call) => call.url.startsWith("/api/v1/calendar"));
      for (const call of calendarCalls) {
        expect(call.apiKey).toBe(MINTED_KEY);
        expect(call.trustedServer).toBeUndefined();
      }
      await client.close();
    } finally {
      server.close();
    }
  });

  it("still connects a plan account whose key slots are all taken", async () => {
    const { origin, server, up } = await startWithTiers("plan");
    up.keyLimitReached = true;
    try {
      const { client } = await connectWithTokens(origin);
      const office = await client.callTool({ name: "get_daily_office", arguments: { office: "morning" } });
      expect(text(office)).not.toContain("faz parte do Ordo+");
      await client.callTool({ name: "get_liturgical_day", arguments: { date: "2026-07-14" } });
      const calendarCalls = up.calls.filter((call) => call.url.startsWith("/api/v1/calendar"));
      expect(calendarCalls.length).toBeGreaterThan(0);
      for (const call of calendarCalls) expect(call.apiKey).toBe(SERVICE_KEY);
      await client.close();
    } finally {
      server.close();
    }
  });

  it("checks the tier again on every refresh", async () => {
    const { origin, server, up, store } = await startWithTiers("free");
    try {
      const { client, refresh, clientId } = await connectWithTokens(origin);
      await client.close();
      up.tier = "ordo_plus";
      const response = await fetch(`${origin}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId }),
      });
      expect(response.status).toBe(200);
      expect((await store.findIdentityByProviderUid("firebase-uid-1"))?.tier).toBe("ordo_plus");
    } finally {
      server.close();
    }
  });

  it("keeps the last tier when the API cannot answer at refresh", async () => {
    const { origin, server, up, store } = await startWithTiers("free");
    try {
      const { client, refresh, clientId } = await connectWithTokens(origin);
      await client.close();
      up.tier = undefined;
      const response = await fetch(`${origin}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId }),
      });
      expect(response.status).toBe(200);
      expect((await store.findIdentityByProviderUid("firebase-uid-1"))?.tier).toBe("free");
    } finally {
      server.close();
    }
  });

  it("does not connect anyone when the tier cannot be checked", async () => {
    const { origin, server } = await startWithTiers(undefined);
    try {
      const clientId = await registerClient(origin);
      const { challenge } = pkce();
      const authorizeResponse = await authorize(origin, clientId, challenge);
      const requestId = new URL(authorizeResponse.headers.get("location")!).searchParams.get("request")!;
      const approval = await fetch(`${origin}/oauth/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: requestId, id_token: "valid-id-token" }),
      });
      expect(approval.status).toBe(500);
      expect(((await approval.json()) as { message: string }).message).toContain("verificar o seu plano");
    } finally {
      server.close();
    }
  });
});
