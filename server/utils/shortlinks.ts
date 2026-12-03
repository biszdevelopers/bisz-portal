import type { H3Event } from "h3";
import { z } from "zod";
import { PortalPermissions } from "~/shared/permissions";
import {
  shortlinkCode,
  shortlinkCreate,
  shortlinkListQuery,
  shortlinkResponse,
  shortlinkUpdate,
} from "~/shared/shortlinks";
import { apiResult } from "~/server/utils/api-response";
import { requirePortalPermission } from "~/server/utils/authorization";
import { basisAuthIssuer, requiredEnvironment } from "~/server/utils/basis-auth";
import { APIError } from "~/server/utils/basis-schema";
import { parseBody } from "~/server/utils/request";

const methods = {
  list: { method: "GET", action: "read" },
  get: { method: "GET", action: "read" },
  create: { method: "POST", action: "create" },
  update: { method: "PATCH", action: "update" },
  delete: { method: "DELETE", action: "delete" },
} as const;

type LinkAction = (typeof methods)[keyof typeof methods]["action"];
const resource = "urn:basis:api:shortlinks";
const tokenResponse = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
});
type CachedToken = {
  value: Promise<{ token: string; expiresAt: number }>;
};
const tokens = new Map<LinkAction, CachedToken>();

async function requestToken(action: LinkAction) {
  const clientId = requiredEnvironment("BASIS_AUTH_CLIENT_ID");
  const secret = requiredEnvironment("BASIS_AUTH_CLIENT_SECRET");
  const credentials = Buffer.from(`${clientId}:${secret}`).toString("base64");
  const startedAt = Date.now();
  const response = await fetch(`${basisAuthIssuer()}/oauth/token`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Basic ${credentials}` },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      resource,
      scope: `shortlink.${action}`,
    }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Basis Auth rejected the shortlinks token request");
  }
  const { access_token, expires_in } = tokenResponse.parse(await response.json());
  return {
    token: access_token,
    expiresAt: startedAt + expires_in * 1000 - Math.min(30_000, expires_in * 100),
  };
}

async function accessToken(action: LinkAction): Promise<CachedToken> {
  const cached = tokens.get(action);
  if (cached && (await cached.value).expiresAt > Date.now()) return cached;

  const current = tokens.get(action);
  if (current && current !== cached) return current;

  const entry: CachedToken = {
    value: requestToken(action).catch((error) => {
      if (tokens.get(action) === entry) tokens.delete(action);
      throw error;
    }),
  };
  tokens.set(action, entry);
  return entry;
}

const upstreamError = z.object({
  error: z.string(),
  issues: z.array(z.object({ message: z.string() })).optional(),
});
const deleteResponse = z.object({ ok: z.literal(true) });
const listResponse = shortlinkResponse.array();

export async function shortlinksRequest(
  event: H3Event,
  operation: keyof typeof methods,
) {
  const { method, action } = methods[operation];
  const auth = await requirePortalPermission(event, PortalPermissions.BiszPortal.Links[action]);
  if (auth instanceof APIError) return apiResult(event, auth);

  let path = "/api/links";
  if (operation === "list") {
    const query = shortlinkListQuery.safeParse(getQuery(event));
    if (!query.success)
      return apiResult(event, new APIError("invalid_request", "Invalid link pagination or owner filter", 400));
    const { limit, offset, owner_user_id } = query.data;
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (owner_user_id !== undefined) params.set("owner_user_id", String(owner_user_id));
    path += `?${params}`;
  } else if (operation !== "create") {
    const code = shortlinkCode.safeParse(getRouterParam(event, "code"));
    if (!code.success)
      return apiResult(event, new APIError("invalid_request", "Invalid short code", 400));
    path += `/${code.data}`;
  }

  let body: string | undefined;
  if (operation === "create" || operation === "update") {
    const parsed = await parseBody(event, operation === "create" ? shortlinkCreate : shortlinkUpdate);
    if (parsed instanceof APIError) return apiResult(event, parsed);
    body = JSON.stringify(parsed);
  }

  try {
    const base = useRuntimeConfig(event).shortlinksApiUrl.replace(/\/+$/, "");
    const send = async (entry: CachedToken) => fetch(`${base}${path}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: `Bearer ${(await entry.value).token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body,
    });

    let entry = await accessToken(action);
    let response = await send(entry);
    // The API rejects invalid tokens before running the operation.
    if (response.status === 401) {
      await response.body?.cancel();
      if (tokens.get(action) === entry) tokens.delete(action);
      entry = await accessToken(action);
      response = await send(entry);
      if (response.status === 401 && tokens.get(action) === entry) tokens.delete(action);
    }

    if (!response.ok) {
      if ([400, 404, 409, 413, 415, 503].includes(response.status)) {
        const error = upstreamError.parse(await response.json());
        return apiResult(event, new APIError(
          "shortlink_request_failed",
          error.issues?.[0]?.message ?? error.error,
          response.status,
        ));
      }
      await response.body?.cancel();
      throw new Error("Unexpected shortlinks API status");
    }

    const data: unknown = await response.json();
    if (operation === "list") return listResponse.parse(data);
    if (operation === "delete") return deleteResponse.parse(data);
    const link = shortlinkResponse.parse(data);
    if (operation === "create") {
      setResponseStatus(event, 201);
      setResponseHeader(event, "Location", `/api/links/${link.code}`);
    }
    return link;
  } catch {
    return apiResult(event, new APIError(
      "shortlinks_unavailable",
      "Could not reach or authenticate to the shortlinks service",
      502,
    ));
  }
}
