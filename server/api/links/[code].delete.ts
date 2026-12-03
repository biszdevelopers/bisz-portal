import { shortlinksRequest } from "~/server/utils/shortlinks";

export default defineEventHandler((event) => shortlinksRequest(event, "delete"));
