import { authenticateRequest } from "~/server/utils/api-auth";
import { apiResult } from "~/server/utils/api-response";
import { requireSameOrigin } from "~/server/utils/basis-applications";
import { APIError, APIResponse } from "~/server/utils/basis-schema";
import { disconnectShortlinks } from "~/server/utils/shortlinks-auth";

export default defineEventHandler(async (event) => {
  const originError = requireSameOrigin(event);
  if (originError) return apiResult(event, originError);

  const auth = await authenticateRequest(event);
  if (auth instanceof APIError) return apiResult(event, auth);

  await disconnectShortlinks(auth.claims.sub);
  return apiResult(event, new APIResponse({ disconnected: true }));
});
