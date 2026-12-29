import { z } from "zod";
import { eventTypeSchema } from "@/lib/events/schemas";
import { normalizeWebhookUrl } from "@/lib/security/webhook-url";

export const MAX_ENDPOINT_EVENT_TYPES = 50;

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

// Empty array means "all event types"; non-empty entries must be valid event
// types and must not repeat.
export const endpointEventTypesSchema = z
  .array(eventTypeSchema)
  .max(
    MAX_ENDPOINT_EVENT_TYPES,
    `eventTypes must contain at most ${MAX_ENDPOINT_EVENT_TYPES} items.`,
  )
  .refine((eventTypes) => new Set(eventTypes).size === eventTypes.length, {
    message: "eventTypes must not contain duplicates.",
  });

export const createEndpointInputSchema = z
  .object({
    name: endpointNameSchema,
    url: endpointUrlSchema,
    eventTypes: endpointEventTypesSchema.optional(),
  })
  .strict();

export const updateEndpointInputSchema = z
  .object({
    name: endpointNameSchema.optional(),
    url: endpointUrlSchema.optional(),
    eventTypes: endpointEventTypesSchema.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.name !== undefined ||
      value.url !== undefined ||
      value.eventTypes !== undefined,
    {
      message: "Provide a name, url, or eventTypes to update.",
    },
  );

export interface WebhookUrlOptions {
  nodeEnv?: string;
  allowLocalhost?: boolean;
}

export function normalizeEndpointUrl(rawUrl: string, options: WebhookUrlOptions = {}): string {
  return normalizeWebhookUrl(rawUrl, options);
}
