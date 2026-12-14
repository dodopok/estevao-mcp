import type { Response } from "express";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import {
  AccessDeniedError,
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
  ServerError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";

import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { EstevaoClientsStore } from "./clients.js";
import { decryptSecret, encryptSecret, randomId, randomToken, tokenHash } from "./crypto.js";
import { createApiKey, isKeyUsable, KeyProvisioningError } from "./estevaoKeys.js";
import type { IdentityVerifier } from "./firebase.js";
import type { Identity, OAuthStore } from "./store.js";
import { lookupTier } from "./accessTier.js";
import { usesOwnKey, type Tier } from "../access/tiers.js";

export const LITURGY_SCOPE = "liturgy:read";

export interface AuthServerConfig {
  store: OAuthStore;
  /** 32-byte key used to encrypt Estevão API keys at rest. */
  encryptionKey: Buffer;
  /** Public origin of this MCP deployment, e.g. https://mcp.caminhoanglicano.com.br */
  issuer: URL;
  /** Canonical resource identifier of the MCP endpoint (RFC 8707). */
  resource: URL;
  apiBaseUrl: string;
  verifyIdentity: IdentityVerifier;
  allowClientIdMetadataDocuments?: boolean;
  accessTokenTtlSeconds?: number;
  refreshTokenTtlSeconds?: number;
  authorizationCodeTtlSeconds?: number;
  pendingAuthorizationTtlSeconds?: number;
  /** Test seam for upstream Estevão API calls. */
  fetchFn?: typeof fetch;
  /**
   * Tiers (free, Ordo+, plan). When set, the API decides each account's tier and only
   * plan accounts get a key of their own; the rest are served with `serviceKey`.
   * Unset, every account needs a plan, as before tiers existed.
   */
  tiers?: {
    /** Secret for POST /api/v1/mcp/access (MCP_SERVER_KEY). */
    serverKey: string;
    /** The server's own first-party API key, for free and Ordo+ accounts. */
    serviceKey: string;
  };
}

/** What an access token resolves to on every MCP request. */
export interface TokenAccount {
  identityId: string;
  key: string;
  /** True when `key` is the server's own key, shared by every free and Ordo+ account. */
  sharedKey: boolean;
  prayerBook?: string;
  /** Undefined when tiers are off: the account is served with its own key, unmetered. */
  tier?: Tier;
}

export interface ConsentContext {
  clientName: string;
  clientUri?: string;
  redirectHost: string;
  scopes: string[];
}

export class EstevaoOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: EstevaoClientsStore;
  private readonly accessTtl: number;
  private readonly refreshTtl: number;
  private readonly codeTtl: number;
  private readonly pendingTtl: number;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly config: AuthServerConfig) {
    this.clientsStore = new EstevaoClientsStore(
      config.store,
      config.allowClientIdMetadataDocuments ?? true,
      config.fetchFn ?? fetch,
    );
    this.accessTtl = config.accessTokenTtlSeconds ?? 60 * 60;
    this.refreshTtl = config.refreshTokenTtlSeconds ?? 30 * 24 * 60 * 60;
    this.codeTtl = config.authorizationCodeTtlSeconds ?? 60;
    this.pendingTtl = config.pendingAuthorizationTtlSeconds ?? 10 * 60;
    this.fetchFn = config.fetchFn ?? fetch;
  }

  /** Step 1: park the request and send the user to the consent screen. */
  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    this.assertResource(params.resource);
    // There is exactly one scope, and it is read-only. Clients ask for all sorts of
    // things (`openid profile`, `mcp`, nothing at all); rejecting them would break the
    // connection for no security gain, so unknown scopes are simply not granted.
    const scopes = [LITURGY_SCOPE];

    const id = randomId();
    await this.config.store.createPendingAuthorization({
      id,
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      scopes,
      state: params.state,
      resource: params.resource?.href,
      expiresAt: new Date(Date.now() + this.pendingTtl * 1000),
    });

    const consentUrl = new URL("/oauth/consent", this.config.issuer);
    consentUrl.searchParams.set("request", id);
    res.redirect(302, consentUrl.href);
  }

  /** Details rendered on the consent screen, so the user knows who is asking. */
  async consentContext(requestId: string): Promise<ConsentContext | undefined> {
    const pending = await this.config.store.getPendingAuthorization(requestId);
    if (!pending) return undefined;
    const client = await this.clientsStore.getClient(pending.clientId).catch(() => undefined);
    return {
      clientName: client?.client_name ?? pending.clientId,
      clientUri: typeof client?.client_uri === "string" ? client.client_uri : undefined,
      redirectHost: safeHost(pending.redirectUri),
      scopes: pending.scopes,
    };
  }

  /**
   * Step 2: the user signed in with the developer portal's Firebase project and
   * approved. Resolve their Estevão API key and hand the client an authorization code.
   */
  async completeAuthorization(
    requestId: string,
    idToken: string,
  ): Promise<{ redirectTo: string; tier?: Tier }> {
    const pending = await this.config.store.getPendingAuthorization(requestId);
    if (!pending) {
      throw new InvalidGrantError("This authorization request expired. Start the connection again.");
    }

    const verified = await this.config.verifyIdentity(idToken);
    const identity = await this.config.store.upsertIdentity({
      providerUid: verified.providerUid,
      email: verified.email,
      emailVerified: verified.emailVerified,
      name: verified.name,
    });

    let tier: Tier | undefined;
    if (this.config.tiers) {
      try {
        tier = await this.lookupTier(identity);
      } catch (err) {
        console.error(`[tier] lookup failed at consent: ${err instanceof Error ? err.message : String(err)}`);
        throw new ServerError("Não foi possível verificar o seu plano agora. Tente de novo em instantes.");
      }
      await this.config.store.saveIdentityTier(identity.id, tier);
      // Only plan accounts spend a key slot of their own; everyone else uses the server's key.
      if (usesOwnKey(tier)) await this.ensureOwnKeyOrShare(identity, idToken);
      console.error(`[tier] consent tier=${tier}`);
    } else {
      await this.ensureApiKey(identity.id, identity.apiKeyCiphertext, idToken);
    }

    const code = randomToken("emcp_ac");
    await this.config.store.createAuthorizationCode({
      codeHash: tokenHash(code),
      clientId: pending.clientId,
      identityId: identity.id,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      scopes: pending.scopes,
      resource: pending.resource,
      expiresAt: new Date(Date.now() + this.codeTtl * 1000),
    });
    await this.config.store.deletePendingAuthorization(requestId);

    const redirect = new URL(pending.redirectUri);
    redirect.searchParams.set("code", code);
    if (pending.state) redirect.searchParams.set("state", pending.state);
    return { redirectTo: redirect.href, tier };
  }

  /** The user declined on the consent screen. */
  async denyAuthorization(requestId: string): Promise<{ redirectTo: string } | undefined> {
    const pending = await this.config.store.getPendingAuthorization(requestId);
    if (!pending) return undefined;
    await this.config.store.deletePendingAuthorization(requestId);
    const error = new AccessDeniedError("The user declined the connection.");
    const redirect = new URL(pending.redirectUri);
    redirect.searchParams.set("error", error.errorCode);
    redirect.searchParams.set("error_description", error.message);
    if (pending.state) redirect.searchParams.set("state", pending.state);
    return { redirectTo: redirect.href };
  }

  async challengeForAuthorizationCode(
    _client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    const code = await this.config.store.peekAuthorizationCode(tokenHash(authorizationCode));
    if (!code || code.expiresAt.getTime() < Date.now()) {
      throw new InvalidGrantError("Invalid or expired authorization code.");
    }
    return code.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const code = await this.config.store.consumeAuthorizationCode(tokenHash(authorizationCode));
    if (!code) {
      throw new InvalidGrantError("Invalid or already used authorization code.");
    }
    if (code.clientId !== client.client_id) {
      throw new InvalidGrantError("Authorization code was issued to another client.");
    }
    if (code.expiresAt.getTime() < Date.now()) {
      throw new InvalidGrantError("Authorization code has expired.");
    }
    if (redirectUri !== undefined && redirectUri !== code.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request.");
    }
    if ((resource?.href ?? code.resource) !== code.resource) {
      throw new InvalidTargetError("resource does not match the authorization request.");
    }

    return this.issueTokens(code.clientId, code.identityId, code.scopes, code.resource);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const hash = tokenHash(refreshToken);
    const stored = await this.config.store.getToken(hash);
    if (!stored || stored.kind !== "refresh") {
      throw new InvalidGrantError("Invalid refresh token.");
    }
    if (stored.expiresAt.getTime() < Date.now()) {
      throw new InvalidGrantError("Refresh token has expired.");
    }
    if (stored.clientId !== client.client_id) {
      throw new InvalidGrantError("Refresh token was issued to another client.");
    }
    if (resource && resource.href !== stored.resource) {
      throw new InvalidTargetError("resource does not match the original grant.");
    }
    const requested = scopes?.length ? scopes : stored.scopes;
    if (requested.some((scope) => !stored.scopes.includes(scope))) {
      throw new InvalidScopeError("Cannot widen scopes on refresh.");
    }

    // Rotation: a refresh token is single-use (OAuth 2.1 for public clients).
    await this.config.store.revokeToken(hash);
    // A subscription can start or lapse at any time; the refresh is where it shows.
    await this.refreshTier(stored.identityId);
    return this.issueTokens(stored.clientId, stored.identityId, requested, stored.resource);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const stored = await this.config.store.getToken(tokenHash(token));
    if (!stored || stored.kind !== "access") {
      throw new InvalidTokenError("Invalid access token.");
    }
    if (stored.expiresAt.getTime() < Date.now()) {
      throw new InvalidTokenError("Access token has expired.");
    }
    // Audience binding: a token minted for another resource is never accepted here.
    if (stored.resource && !this.matchesResource(stored.resource)) {
      throw new InvalidTokenError("Access token was not issued for this MCP server.");
    }

    return {
      token,
      clientId: stored.clientId,
      scopes: stored.scopes,
      expiresAt: Math.floor(stored.expiresAt.getTime() / 1000),
      resource: this.config.resource,
      extra: { identityId: stored.identityId },
    };
  }

  async revokeToken(
    _client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest,
  ): Promise<void> {
    await this.config.store.revokeToken(tokenHash(request.token));
  }

  /** Resolves the Estevão API key behind an authenticated MCP request. */
  async apiKeyForToken(authInfo: AuthInfo): Promise<string> {
    return (await this.accountForToken(authInfo)).key;
  }

  /** The upstream key, tier and saved prayer book for a token's account, in one read. */
  async accountForToken(authInfo: AuthInfo): Promise<TokenAccount> {
    const identityId = authInfo.extra?.identityId;
    if (typeof identityId !== "string") {
      throw new InvalidTokenError("Token is not bound to an identity.");
    }
    const identity = await this.config.store.getIdentity(identityId);
    if (!identity) throw new InvalidTokenError("This account no longer exists. Reconnect.");

    const tiers = this.config.tiers;
    if (!tiers) {
      return { identityId, key: this.ownKey(identity), sharedKey: false, prayerBook: identity.prayerBook };
    }

    // Accounts connected before tiers existed all had a key of their own, and a plan.
    const tier = identity.tier ?? (identity.apiKeyCiphertext ? "plan" : "free");
    if (usesOwnKey(tier) && identity.apiKeyCiphertext) {
      return { identityId, key: this.ownKey(identity), sharedKey: false, prayerBook: identity.prayerBook, tier };
    }
    // A plan that started after the last sign-in has no key here yet: minting one needs a
    // sign-in. Until the next one, the account gets everything through the server's key.
    const servedTier: Tier = usesOwnKey(tier) ? "ordo_plus" : tier;
    return { identityId, key: tiers.serviceKey, sharedKey: true, prayerBook: identity.prayerBook, tier: servedTier };
  }

  async saveAccountPrayerBook(identityId: string, prayerBook: string | undefined): Promise<void> {
    await this.config.store.saveIdentityPrayerBook(identityId, prayerBook);
  }

  /** Drops a broken key and every token bound to it, forcing a clean reconnect. */
  async invalidateIdentityKey(authInfo: AuthInfo): Promise<void> {
    const identityId = authInfo.extra?.identityId;
    if (typeof identityId !== "string") return;
    await this.config.store.saveIdentityKey(identityId, undefined);
    await this.config.store.revokeIdentityTokens(identityId);
  }

  private ownKey(identity: Identity): string {
    if (!identity.apiKeyCiphertext) {
      throw new InvalidTokenError("No Estevão API key is linked to this account. Reconnect.");
    }
    try {
      return decryptSecret(identity.apiKeyCiphertext, this.config.encryptionKey);
    } catch {
      throw new ServerError("Could not read the stored Estevão API key.");
    }
  }

  private lookupTier(identity: Identity): Promise<Tier> {
    return lookupTier(
      { baseUrl: this.config.apiBaseUrl, serverKey: this.config.tiers!.serverKey, fetchFn: this.fetchFn },
      { providerUid: identity.providerUid, email: identity.email, emailVerified: identity.emailVerified },
    );
  }

  /** Best effort: when the API cannot be reached, the account keeps the tier it had. */
  private async refreshTier(identityId: string): Promise<void> {
    if (!this.config.tiers) return;
    const identity = await this.config.store.getIdentity(identityId);
    if (!identity) return;
    try {
      const tier = await this.lookupTier(identity);
      if (tier !== identity.tier) console.error(`[tier] refresh changed tier from=${identity.tier ?? "none"} to=${tier}`);
      await this.config.store.saveIdentityTier(identityId, tier);
    } catch (err) {
      console.error(`[tier] lookup failed at refresh: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * A plan account normally gets a key of its own. When the API will not mint one (every
   * key slot taken, say), the account still connects: with no key stored, it is served
   * through the server's key with every tool, until a later sign-in finds a free slot.
   * Refusing the connection over a key slot is what tiers are meant to end.
   */
  private async ensureOwnKeyOrShare(identity: Identity, idToken: string): Promise<void> {
    try {
      await this.ensureApiKey(identity.id, identity.apiKeyCiphertext, idToken);
    } catch (err) {
      if (!(err instanceof KeyProvisioningError) || err.code === "unauthorized") throw err;
      console.error(`[tier] own key unavailable (${err.code}); serving through the server's key`);
      // A stored key that failed the check is dead; leaving it would route calls to it.
      if (identity.apiKeyCiphertext) await this.config.store.saveIdentityKey(identity.id, undefined);
    }
  }

  private async ensureApiKey(
    identityId: string,
    existingCiphertext: string | undefined,
    idToken: string,
  ): Promise<void> {
    if (existingCiphertext) {
      try {
        const existing = decryptSecret(existingCiphertext, this.config.encryptionKey);
        if (await isKeyUsable(this.config.apiBaseUrl, existing, this.fetchFn)) return;
      } catch {
        // Fall through and mint a new key.
      }
    }

    const provisioned = await createApiKey({
      baseUrl: this.config.apiBaseUrl,
      idToken,
      keyName: `MCP — ${new Date().toISOString().slice(0, 10)}`,
      fetchFn: this.fetchFn,
    });
    await this.config.store.saveIdentityKey(identityId, {
      ciphertext: encryptSecret(provisioned.key, this.config.encryptionKey),
      keyId: provisioned.keyId,
      preview: provisioned.preview,
    });
  }

  private async issueTokens(
    clientId: string,
    identityId: string,
    scopes: string[],
    resource: string | undefined,
  ): Promise<OAuthTokens> {
    const accessToken = randomToken("emcp_at");
    const refreshToken = randomToken("emcp_rt");
    const now = Date.now();

    await this.config.store.createToken({
      tokenHash: tokenHash(accessToken),
      kind: "access",
      clientId,
      identityId,
      scopes,
      resource,
      expiresAt: new Date(now + this.accessTtl * 1000),
    });
    await this.config.store.createToken({
      tokenHash: tokenHash(refreshToken),
      kind: "refresh",
      clientId,
      identityId,
      scopes,
      resource,
      expiresAt: new Date(now + this.refreshTtl * 1000),
    });

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: this.accessTtl,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    };
  }

  private assertResource(resource: URL | undefined): void {
    if (resource && !this.matchesResource(resource.href)) {
      throw new InvalidTargetError(
        `This authorization server only issues tokens for ${this.config.resource.href}.`,
      );
    }
  }

  /** Accepts the canonical resource with or without the /mcp path and trailing slash. */
  private matchesResource(candidate: string): boolean {
    const normalize = (value: string): string => value.replace(/\/+$/, "").toLowerCase();
    const target = normalize(this.config.resource.href);
    const normalized = normalize(candidate);
    return normalized === target || normalized === normalize(this.config.issuer.href);
  }
}

export { KeyProvisioningError };

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
