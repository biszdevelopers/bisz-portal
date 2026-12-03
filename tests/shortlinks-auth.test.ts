import { expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  requireMatchingShortlinksUser,
  ShortlinksIdentityMismatchError,
  shortlinksAudience,
  validateShortlinksToken,
} from "../server/utils/shortlinks-auth";

test("validates delegated shortlinks tokens and binds them to the portal identity", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(publicKey), kid: "shortlinks-test", alg: "RS256", use: "sig" };
  const server = Bun.serve({
    port: 0,
    fetch: () => Response.json({ keys: [jwk] }),
  });
  const globals = globalThis as Record<string, unknown>;
  const originalConfig = globals.useRuntimeConfig;
  const originalIssuer = process.env.BASIS_AUTH_ISSUER;
  const issuer = server.url.origin;
  process.env.BASIS_AUTH_ISSUER = issuer;
  globals.useRuntimeConfig = () => ({ shortlinksClientId: "shortlinks-client" });
  const issue = (overrides: Record<string, unknown> = {}, audience = shortlinksAudience) =>
    new SignJWT({
      sub: "user-1", client_id: "shortlinks-client", scope: "shortlink.read",
      permissions: [], jti: "token-1", ...overrides,
    }).setProtectedHeader({ alg: "RS256", typ: "at+jwt", kid: jwk.kid })
      .setIssuer(issuer).setAudience(audience).setIssuedAt().setExpirationTime("5m").sign(privateKey);
  try {
    expect((await validateShortlinksToken(await issue(), "user-1")).sub).toBe("user-1");
    await expect(validateShortlinksToken(await issue({ sub: "user-2" }), "user-1"))
      .rejects.toBeInstanceOf(ShortlinksIdentityMismatchError);
    for (const claims of [
      { client_id: "other-client" },
      { scope: "openid" },
      { gty: "client_credentials" },
    ]) {
      await expect(validateShortlinksToken(await issue(claims), "user-1")).rejects.toThrow();
    }
    await expect(validateShortlinksToken(await issue({}, "urn:other"), "user-1")).rejects.toThrow();
    expect(() => requireMatchingShortlinksUser(undefined, "user-1"))
      .toThrow(ShortlinksIdentityMismatchError);
  } finally {
    globals.useRuntimeConfig = originalConfig;
    if (originalIssuer === undefined) delete process.env.BASIS_AUTH_ISSUER;
    else process.env.BASIS_AUTH_ISSUER = originalIssuer;
    server.stop(true);
  }
});
