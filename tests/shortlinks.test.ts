import { expect, test } from "bun:test";
import {
  createApp,
  createRouter,
  defineEventHandler,
  getQuery,
  getRouterParam,
  readBody,
  setResponseHeader,
  setResponseStatus,
  toWebHandler,
} from "h3";
import { PortalPermissions } from "../shared/permissions";

test("guards link routes and uses a scoped M2M token for each operation", async () => {
  const link = {
    id: 1,
    code: "Release",
    url: "https://example.com/releases",
    owner_user_id: null,
    enabled: 1,
    click_count: 0,
    expires_at: null,
    created_at: "2026-11-18T02:00:00.000Z",
    updated_at: "2026-11-18T02:00:00.000Z",
  };
  const scopes: string[] = [];
  const forwarded: { auth: string | null; path: string; body: unknown }[] = [];
  let revokeRead = false;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const auth = request.headers.get("authorization");
      if (pathname === "/oauth/token") {
        expect(auth).toBe("Basic " + Buffer.from("portal-client:test-secret").toString("base64"));
        const form = await request.formData();
        expect(form.get("grant_type")).toBe("client_credentials");
        expect(form.get("resource")).toBe("urn:basis:api:shortlinks");
        const scope = String(form.get("scope"));
        scopes.push(scope);
        return Response.json({ access_token: `${scope}-${scopes.length}`, expires_in: 300 });
      }
      const body = request.body ? await request.json() : null;
      forwarded.push({ auth, path: pathname + search, body });
      if (revokeRead && auth === "Bearer shortlink.read-1") {
        return Response.json({ error: "invalid_token" }, { status: 401 });
      }
      if (request.method === "POST") return Response.json(link, { status: 201 });
      if (request.method === "PATCH") return Response.json({ ...link, enabled: 0 });
      if (request.method === "DELETE") return Response.json({ ok: true });
      return Response.json(pathname === "/api/links" ? [link] : link);
    },
  });

  const autoImports = {
    defineEventHandler, getQuery, getRouterParam, readBody, setResponseHeader, setResponseStatus,
    useRuntimeConfig: () => ({ shortlinksApiUrl: upstream.url.href }),
  };
  const env = {
    BASIS_AUTH_ISSUER: upstream.url.origin,
    BASIS_AUTH_CLIENT_ID: "portal-client",
    BASIS_AUTH_CLIENT_SECRET: "test-secret",
  };
  const globals = globalThis as Record<string, unknown>;
  const originalGlobals = Object.fromEntries(Object.keys(autoImports).map((key) => [key, globals[key]]));
  const originalEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));

  try {
    Object.assign(globals, autoImports);
    Object.assign(process.env, env);
    const { Links } = PortalPermissions.BiszPortal;
    let permissions: string[] = [Links.read];
    const router = createRouter()
      .get("/api/links", (await import("../server/api/links/index.get")).default)
      .post("/api/links", (await import("../server/api/links/index.post")).default)
      .get("/api/links/:code", (await import("../server/api/links/[code].get")).default)
      .patch("/api/links/:code", (await import("../server/api/links/[code].patch")).default)
      .delete("/api/links/:code", (await import("../server/api/links/[code].delete")).default);
    const handle = toWebHandler(createApp().use((event) => {
      event.context.portalAuthenticated = { claims: { permissions } };
    }).use(router));
    const call = (path: string, method = "GET", body?: object) =>
      handle(new Request(`http://portal.test/api/links${path}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body && JSON.stringify(body),
      }));

    expect((await call("", "POST", { url: link.url })).status).toBe(403);
    expect((await call("/Release", "PATCH", { enabled: false })).status).toBe(403);
    expect((await call("/Release", "DELETE")).status).toBe(403);
    expect(scopes).toEqual([]);

    const [list, detail] = await Promise.all([call("?limit=26&offset=25"), call("/Release")]);
    expect(await list.json()).toEqual([link]);
    expect(await detail.json()).toEqual(link);
    expect(scopes).toEqual(["shortlink.read"]);
    expect(forwarded.map(({ path }) => path)).toContain("/api/links?limit=26&offset=25");

    revokeRead = true;
    expect((await call("/Release")).status).toBe(200);
    expect(forwarded.slice(-2).map(({ auth }) => auth)).toEqual([
      "Bearer shortlink.read-1", "Bearer shortlink.read-2",
    ]);

    permissions = Object.values(Links);
    const created = await call("", "POST", { url: link.url });
    expect(created.status).toBe(201);
    expect(created.headers.get("location")).toBe("/api/links/Release");
    expect((await call("/Release", "PATCH", { code: "Renamed" })).status).toBe(400);
    const updated = await call("/Release", "PATCH", { enabled: false, expires_at: null });
    expect(await updated.json()).toMatchObject({ enabled: 0 });
    expect(forwarded.at(-1)?.body).toEqual({ enabled: false, expires_at: null });
    expect(await (await call("/Release", "DELETE")).json()).toEqual({ ok: true });
    expect(scopes).toEqual([
      "shortlink.read", "shortlink.read", "shortlink.create", "shortlink.update", "shortlink.delete",
    ]);
  } finally {
    upstream.stop(true);
    Object.assign(globals, originalGlobals);
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
