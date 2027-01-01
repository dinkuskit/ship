import type { SandboxedPlugin } from "emdash/plugin";
import { MAX_WEIGHT_OZ } from "./order.js";

// EmDash 1.8's CLI accepts JSON Schema at build time, though its author type only names Zod.
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: "object", properties, required, additionalProperties: false });
const array = (items: unknown) => ({ type: "array", items });
const nullable = (schema: unknown) => ({ anyOf: [schema, { type: "null" }] });
const text = { type: "string", minLength: 1, maxLength: 200 };
const cursor = { ...text, maxLength: 2048 };
const hex = (length: number) => ({ type: "string", pattern: `^[a-f0-9]{${length}}$` });
const integer = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const orderId = { ...text, pattern: "^[A-Za-z0-9._:-]+$" };
const boxId = { ...text, maxLength: 60, pattern: "^[A-Za-z0-9_-]+$" };
const dimensions = { lengthIn: { type: "number" }, widthIn: { type: "number" }, heightIn: { type: "number" } };
const parcel = { orderId, version: integer, boxId, weightOz: { type: "number", minimum: 0.1, maximum: MAX_WEIGHT_OZ } };
const service = { type: "string", enum: ["GA", "PM", "EM"] };
const rate = { carrier: { type: "string", const: "USPS" }, service, currency: { type: "string", const: "USD" }, priceCents: integer };
const summary = { orderId, version: integer, test: { type: "boolean" }, status: text, labelStatus: nullable(text), trackingStatus: nullable(text) };
const proposal = { ...parcel, ...rate, expectedRevision: text, shipmentHash: hex(64) };

export const shipMcp = { tools: {
  ship_shipments_list: {
    route: "shipments-list", description: "List shipment and last known tracking states. Read only. Pass nextCursor as cursor until null.",
    input: object({ cursor }, []), output: object({ shipments: array(object(summary)), nextCursor: nullable(cursor) }),
  },
  ship_shipment_show: {
    route: "shipment-show", description: "Read one shipment's saved status, order version and available boxes in inches. No customer details.",
    input: object({ orderId }), output: object({ ...summary, boxes: array(object({ boxId, ...dimensions })) }),
  },
  ship_quote_rates: {
    route: "quote-rates", description: "Read USPS sandbox prices in USD cents for a TEST shipment. Supply total packed ounces to one decimal. No purchase.",
    input: object(parcel), output: object({ rates: array(object(rate)) }),
  },
  ship_prepare_label_preview: {
    route: "prepare-label-preview", description: "Prepare an unapproved TEST label for human review, including the recipient address. GA: Ground Advantage, PM: Priority Mail, EM: Priority Mail Express. Does not buy.",
    input: object({ ...parcel, service }), output: object({ approved: { type: "boolean", const: false }, proposal: object(proposal),
      ...dimensions, originHash: hex(64), destination: object({ name: text, company: nullable(text), lines: array(text), city: text, state: text, zip: text, country: text }) }),
  },
  ship_buy_label: {
    route: "buy-label", destructive: true, description: "Administrator only. Buy one sandbox label only with an independent human signature on this exact preview. Never sign automatically. Retry only the identical request.",
    input: object({ ...proposal, issuedAt: integer, expires: integer, idempotencyKey: hex(32), approval: hex(128) }),
    output: object({ ...rate, orderId, labelId: text, status: { type: "string", const: "bought" } }),
  },
} } as unknown as SandboxedPlugin["mcp"];
