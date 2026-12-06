import * as oidc from "openid-client";
import { createError, deleteCookie, getCookie, getQuery, getRequestURL, sendRedirect, setCookie } from "h3";
import {
  shortlinksAudience,
  shortlinksCallbackUrl,
  ShortlinksIdentityMismatchError,
  shortlinksOidcConfiguration,
  shortlinksScope,
  requireMatchingShortlinksUser,
  saveShortlinksTokens,
} from "~/server/utils/shortlinks-auth";
import { authenticateRequest } from "~/server/utils/api-auth";
import { APIError } from "~/server/utils/basis-schema";
import { basisPortalOrigin } from "~/server/utils/basis-auth";

const cookieNames = {
  state: "shortlinks_oidc_state",
  nonce: "shortlinks_oidc_nonce",
  verifier: "shortlinks_oidc_verifier",
};
const cookieOptions = {
  httpOnly: true,
  sameSite: "lax" as const,
  secure: new URL(basisPortalOrigin()).protocol === "https:",
  path: "/api/auth/callback/shortlinks",
  maxAge: 600,
};

export default defineEventHandler(async (event) => {
  const authentication = await authenticateRequest(event);
  if (authentication instanceof APIError)
    throw createError({ statusCode: authentication.status, statusMessage: "Portal sign-in required" });
  const userId = authentication.claims.sub;
  const query = getQuery(event);
  if (typeof query.error === "string") {
    for (const name of Object.values(cookieNames)) deleteCookie(event, name, cookieOptions);
    return sendRedirect(event, "/links?auth=denied");
  }

  if (typeof query.code !== "string") {
    const config = await shortlinksOidcConfiguration();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const verifier = oidc.randomPKCECodeVerifier();
    const challenge = await oidc.calculatePKCECodeChallenge(verifier);
    setCookie(event, cookieNames.state, state, cookieOptions);
    setCookie(event, cookieNames.nonce, nonce, cookieOptions);
    setCookie(event, cookieNames.verifier, verifier, cookieOptions);
    const url = oidc.buildAuthorizationUrl(config, {
      response_type: "code",
      scope: `openid profile email offline_access ${shortlinksScope}`,
      resource: shortlinksAudience,
      redirect_uri: shortlinksCallbackUrl(),
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      nonce,
    });
    return sendRedirect(event, url.href);
  }

  const state = getCookie(event, cookieNames.state);
  const nonce = getCookie(event, cookieNames.nonce);
  const verifier = getCookie(event, cookieNames.verifier);
  for (const name of Object.values(cookieNames)) deleteCookie(event, name, cookieOptions);
  if (!state || !nonce || !verifier)
    throw createError({ statusCode: 400, statusMessage: "Shortlinks sign-in session expired" });
  try {
    const tokens = await oidc.authorizationCodeGrant(
      await shortlinksOidcConfiguration(),
      getRequestURL(event),
      { expectedNonce: nonce, expectedState: state, pkceCodeVerifier: verifier },
      { redirect_uri: shortlinksCallbackUrl() },
    );
    requireMatchingShortlinksUser(tokens.claims()?.sub, userId);
    await saveShortlinksTokens(userId, tokens);
  } catch (error) {
    // Avoid logging the full error: database/OAuth errors can contain tokens or query parameters.
    console.error("Shortlinks authentication failed", {
      name: error instanceof Error ? error.name : "UnknownError",
      message: error instanceof Error
        ? ("query" in error ? "Database query failed" : error.message)
        : "Unknown authentication error",
      code: error && typeof error === "object" && "code" in error ? error.code : undefined,
      causeCode: error instanceof Error && error.cause && typeof error.cause === "object" && "code" in error.cause
        ? error.cause.code
        : undefined,
    });
    if (error instanceof ShortlinksIdentityMismatchError)
      return sendRedirect(event, "/links?auth=mismatch");

    return sendRedirect(event, "/links?auth=failed");
  }
  return sendRedirect(event, "/links?auth=connected");
});
