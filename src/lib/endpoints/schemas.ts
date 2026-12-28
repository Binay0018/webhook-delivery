import { z } from "zod";
import { normalizeWebhookUrl } from "@/lib/security/webhook-url";

export const endpointNameSchema = z
  .string()
  .trim()
  .min(1, "Name is required.")
  .max(80, "Name must be 80 characters or fewer.");

export const endpointUrlSchema = z
  .string()
  .trim()
  .min(1, "URL is required.")
  .max(2048, "URL must be 2048 characters or fewer.");

export const createEndpointInputSchema = z
  .object({
    name: endpointNameSchema,
    url: endpointUrlSchema,
  })
  .strict();

export const updateEndpointInputSchema = z
  .object({
    name: endpointNameSchema.optional(),
    url: endpointUrlSchema.optional(),
  })
  .strict()
  .refine((value) => value.name !== undefined || value.url !== undefined, {
    message: "Provide a name or url to update.",
  });

export interface WebhookUrlOptions {
  nodeEnv?: string;
  allowLocalhost?: boolean;
}

export function normalizeEndpointUrl(rawUrl: string, options: WebhookUrlOptions = {}): string {
  return normalizeWebhookUrl(rawUrl, options);
}
