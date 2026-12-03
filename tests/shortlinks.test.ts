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

test("guards link routes and forwards the current user delegated token", async () => {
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
  const grants: { userId: string; refresh: boolean }[] = [];
  let userId = "user-1";
  let connected = true;
  const forwarded: { auth: string | null; path: string; body: unknown }[] = [];
  let revokeRead = false;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const auth = request.headers.get("authorization");
      const body = request.body ? await request.json() : null;
      forwarded.push({ auth, path: pathname + search, body });
      if (revokeRead && auth === "Bearer user-1-token") {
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
  const globals = globalThis as Record<string, unknown>;
  const originalGlobals = Object.fromEntries(Object.keys(autoImports).map((key) => [key, globals[key]]));

  try {
    Object.assign(globals, autoImports);
    const { APIError } = await import("../server/utils/basis-schema");
    const { createShortlinksRequest } = await import("../server/utils/shortlinks");
    const requestLinks = createShortlinksRequest(async (_event, forceRefresh = false) => {
      grants.push({ userId, refresh: forceRefresh });
      if (!connected) return new APIError("shortlinks_connection_required", "Connect first", 401);
      return `${userId}-token${forceRefresh ? "-refreshed" : ""}`;
    });
    const { Links } = PortalPermissions.BiszPortal;
    let permissions: string[] = [Links.read];
    const router = createRouter()
      .get("/api/links", defineEventHandler((event) => requestLinks(event, "list")))
      .post("/api/links", defineEventHandler((event) => requestLinks(event, "create")))
      .get("/api/links/:code", defineEventHandler((event) => requestLinks(event, "get")))
      .patch("/api/links/:code", defineEventHandler((event) => requestLinks(event, "update")))
      .delete("/api/links/:code", defineEventHandler((event) => requestLinks(event, "delete")));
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
    expect(grants).toEqual([]);

    const [list, detail] = await Promise.all([call("?limit=26&offset=25"), call("/Release")]);
    expect(await list.json()).toEqual([link]);
    expect(await detail.json()).toEqual(link);
    expect(grants).toEqual([{ userId: "user-1", refresh: false }, { userId: "user-1", refresh: false }]);
    expect(forwarded.map(({ path }) => path)).toContain("/api/links?limit=26&offset=25");

    revokeRead = true;
    expect((await call("/Release")).status).toBe(200);
    expect(forwarded.slice(-2).map(({ auth }) => auth)).toEqual([
      "Bearer user-1-token", "Bearer user-1-token-refreshed",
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
    userId = "user-2";
    expect((await call("/Release")).status).toBe(200);
    expect(forwarded.at(-1)?.auth).toBe("Bearer user-2-token");
    const sent = forwarded.length;
    connected = false;
    expect((await call("/Release")).status).toBe(401);
    expect(forwarded.length).toBe(sent);

  } finally {
    upstream.stop(true);
    Object.assign(globals, originalGlobals);

  }
});
