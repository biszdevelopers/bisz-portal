import { z } from "zod";

export const shortlinkCode = z.string().regex(
  /^[A-Za-z0-9_-]{1,64}$/,
  "Use 1–64 letters, digits, underscores, or hyphens",
);

const destinationUrl = z.string().max(2048).pipe(
  z.url({ protocol: /^https?$/ }).refine(
    (url) => !/[\u0000-\u0020\u007f]/.test(url),
    "Escape spaces and control characters in the destination URL",
  ),
);
const ownerId = z.int().positive();
const expiry = z.iso.datetime({ offset: true }).nullable();

export const shortlinkCreate = z.strictObject({
  code: shortlinkCode.optional(),
  url: destinationUrl,
  owner_user_id: ownerId.nullable().optional(),
  enabled: z.boolean().optional(),
  expires_at: expiry.optional(),
});

export const shortlinkUpdate = shortlinkCreate.omit({ code: true }).partial()
  .refine((value) => Object.keys(value).length > 0, "Supply a field to update");

export const shortlinkListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(1000).default(100),
  offset: z.coerce.number().int().min(0).default(0),
  owner_user_id: z.coerce.number().int().positive().optional(),
});

export const shortlinkResponse = z.object({
  id: z.int().positive(),
  code: shortlinkCode,
  url: destinationUrl,
  owner_user_id: ownerId.nullable(),
  enabled: z.union([z.literal(0), z.literal(1)]),
  click_count: z.int().nonnegative(),
  expires_at: expiry,
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
});

export type Shortlink = z.infer<typeof shortlinkResponse>;
export type ShortlinkUpdate = z.infer<typeof shortlinkUpdate>;
