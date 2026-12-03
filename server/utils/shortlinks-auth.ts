import * as oidc from "openid-client";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { H3Event } from "h3";
import { shortlinkConnections } from "~/server/database/schema";
import { databasePool, useDatabase } from "~/server/database/client";
import { basisAuthIssuer, basisPortalOrigin } from "~/server/utils/basis-auth";
import {
  APIError,
  accessTokenClaimsSchema,
  type AccessTokenClaims,
} from "~/server/utils/basis-schema";

export const shortlinksAudience = process.env.BASIS_SHORTLINKS_AUDIENCE ?? "urn:basis:api:shortlinks";
export const shortlinksScope = "shortlink.read shortlink.create shortlink.update shortlink.delete";

export class ShortlinksIdentityMismatchError extends Error {
  constructor() {
    super("Shortlinks sign-in user does not match portal user");
    this.name = "ShortlinksIdentityMismatchError";
  }
}

export function requireMatchingShortlinksUser(subject: unknown, userId: string) {
  if (subject !== userId) throw new ShortlinksIdentityMismatchError();
}

export function shortlinksApiUrl() {
  return useRuntimeConfig().shortlinksApiUrl.replace(/\/$/, "");
}

export function shortlinksCallbackUrl() {
  return `${basisPortalOrigin()}/api/auth/callback/shortlinks`;
}

function tokenKey() {
  const key = Buffer.from(useRuntimeConfig().shortlinksTokenKey, "base64");
  if (key.length !== 32) throw new Error("BASIS_SHORTLINKS_TOKEN_KEY must encode 32 bytes");
  return key;
}

function seal(value: string, userId: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", tokenKey(), iv);
  cipher.setAAD(Buffer.from(userId));
  const bytes = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${bytes.toString("base64url")}`;
}

function unseal(value: string, userId: string) {
  const [iv, tag, bytes] = value.split(".");
  if (!iv || !tag || !bytes) throw new Error("Invalid stored Shortlinks token");
  const decipher = createDecipheriv("aes-256-gcm", tokenKey(), Buffer.from(iv, "base64url"));
  decipher.setAAD(Buffer.from(userId));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(bytes, "base64url")), decipher.final()]).toString("utf8");
}

export async function shortlinksOidcConfiguration() {
  const issuer = new URL(basisAuthIssuer());
  const config = useRuntimeConfig();
  if (!config.shortlinksClientSecret) throw new Error("BASIS_SHORTLINKS_CLIENT_SECRET is required");
  return oidc.discovery(
    issuer,
    config.shortlinksClientId,
    { redirect_uris: [shortlinksCallbackUrl()] },
    oidc.ClientSecretBasic(config.shortlinksClientSecret),
    issuer.protocol === "http:" && ["localhost", "127.0.0.1", "::1"].includes(issuer.hostname)
      ? { execute: [oidc.allowInsecureRequests] }
      : undefined,
  );
}

export async function validateShortlinksToken(
  token: string,
  userId: string,
): Promise<AccessTokenClaims> {
  const issuer = basisAuthIssuer();
  const { payload } = await jwtVerify(token, createRemoteJWKSet(new URL(`${issuer}/oauth/jwks`)), {
    algorithms: ["RS256"],
    issuer,
    audience: shortlinksAudience,
    typ: "at+jwt",
    requiredClaims: ["exp", "iat"],
  });
  const claims = accessTokenClaimsSchema.parse(payload);
  requireMatchingShortlinksUser(claims.sub, userId);
  if (claims.client_id !== useRuntimeConfig().shortlinksClientId ||
      !shortlinksScope.split(" ").some((scope) => claims.scope.split(/\s+/).includes(scope)) ||
      claims.gty === "client_credentials" || claims.sub === claims.client_id)
    throw new Error("Shortlinks token client or scope is invalid");
  return claims;
}

export async function saveShortlinksTokens(userId: string, tokens: {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}) {
  if (!tokens.refresh_token) throw new Error("Shortlinks offline access was not granted");
  const claims = await validateShortlinksToken(tokens.access_token, userId);
  const expiresAt = new Date(claims.exp * 1000);
  await useDatabase().insert(shortlinkConnections).values({
    userId,
    accessToken: seal(tokens.access_token, userId),
    refreshToken: seal(tokens.refresh_token, userId),
    expiresAt,
  }).onConflictDoUpdate({
    target: shortlinkConnections.userId,
    set: {
      accessToken: seal(tokens.access_token, userId),
      refreshToken: seal(tokens.refresh_token, userId),
      expiresAt,
      updatedAt: new Date(),
    },
  });
}

export async function portalShortlinksUser(event: H3Event) {
  const session = await getUserSession(event);
  return typeof session.user?.id === "string" ? session.user.id : null;
}

export async function disconnectShortlinks(userId: string) {
  await databasePool().query("DELETE FROM shortlink_connections WHERE user_id = $1", [userId]);
}

export async function shortlinksAccessToken(event: H3Event, forceRefresh = false): Promise<string | APIError> {
  const userId = await portalShortlinksUser(event);
  if (!userId) return new APIError("invalid_session", "Sign in to the portal first", 401, "invalid_session");

  // Row locking serializes refresh-token rotation across concurrent portal requests.
  const client = await databasePool().connect();
  try {
    await client.query("BEGIN");
    const result = await client.query<{
      access_token: string;
      refresh_token: string;
      expires_at: Date;
    }>("SELECT access_token, refresh_token, expires_at FROM shortlink_connections WHERE user_id = $1 FOR UPDATE", [userId]);
    const row = result.rows[0];
    if (!row) {
      await client.query("COMMIT");
      return new APIError("shortlinks_connection_required", "Connect to shortlinks first", 401, "shortlinks_connection_required");
    }
    if (!forceRefresh && row.expires_at.getTime() > Date.now() + 60_000) {
      const token = unseal(row.access_token, userId);
      await client.query("COMMIT");
      return token;
    }
    let refreshConsumed = false;
    try {
      const tokens = await oidc.refreshTokenGrant(await shortlinksOidcConfiguration(), unseal(row.refresh_token, userId));
      refreshConsumed = true;
      if (!tokens.refresh_token) throw new Error("Refresh token was not rotated");
      const claims = await validateShortlinksToken(tokens.access_token, userId);
      await client.query(
        "UPDATE shortlink_connections SET access_token = $1, refresh_token = $2, expires_at = $3, updated_at = now() WHERE user_id = $4",
        [seal(tokens.access_token, userId), seal(tokens.refresh_token, userId), new Date(claims.exp * 1000), userId],
      );
      await client.query("COMMIT");
      return tokens.access_token;
    } catch (error) {
      const invalidGrant = typeof error === "object" && error !== null &&
        "error" in error && error.error === "invalid_grant";
      if (!invalidGrant && !refreshConsumed) {
        await client.query("ROLLBACK");
        return new APIError("shortlinks_unavailable", "Could not refresh the shortlinks connection", 502);
      }
      await client.query("DELETE FROM shortlink_connections WHERE user_id = $1", [userId]);
      await client.query("COMMIT");
      return new APIError("shortlinks_connection_expired", "Connect to shortlinks again", 401, "shortlinks_connection_expired");
    }
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

