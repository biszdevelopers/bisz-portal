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
import { shortlinksAccessToken } from "~/server/utils/shortlinks-auth";
import { APIError } from "~/server/utils/basis-schema";
import { parseBody } from "~/server/utils/request";

const methods = {
  list: { method: "GET", action: "read" },
  get: { method: "GET", action: "read" },
  create: { method: "POST", action: "create" },
  update: { method: "PATCH", action: "update" },
  delete: { method: "DELETE", action: "delete" },
} as const;

const upstreamError = z.object({
  error: z.string(),
  issues: z.array(z.object({ message: z.string() })).optional(),
});
const deleteResponse = z.object({ ok: z.literal(true) });
const listResponse = shortlinkResponse.array();

export function createShortlinksRequest(getToken = shortlinksAccessToken) {
  return async function shortlinksRequest(
    event: H3Event,
    operation: keyof typeof methods,
  ) {
    setResponseHeader(event, "Cache-Control", "private, no-store");
    setResponseHeader(event, "Vary", "Cookie");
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
      const send = async (token: string) => fetch(`${base}${path}`, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body,
      });

      let token = await getToken(event);
      if (token instanceof APIError) return apiResult(event, token);
      let response = await send(token);
      if (response.status === 401) {
        await response.body?.cancel();
        token = await getToken(event, true);
        if (token instanceof APIError) return apiResult(event, token);
        response = await send(token);
      }

      if (!response.ok) {
        if ([400, 401, 403, 404, 409, 413, 415, 503].includes(response.status)) {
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
  };
}

export const shortlinksRequest = createShortlinksRequest();
