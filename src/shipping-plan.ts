/** Offline planning for one standard, weight-priced domestic parcel. */
type Service = "GA" | "PM";
type Container = "jar" | "pouch";
export type WeightTier = "4oz" | "8oz" | "12oz" | "15.999oz" | `${number}lb`;
export interface PostageRange { minCents: number; maxCents: number }
export type RateCard = Partial<Record<Service, Partial<Record<WeightTier, PostageRange>>>>;

export interface Parcel {
  service: Service;
  /** Net contents per unit. Tare is added once per unit, the outer box once per parcel. */
  lines: readonly { quantity: number; weightOz: number; container: Container }[];
  tareOz: Partial<Record<Container, number>>;
  boxWeightOz: number;
}

function integer(value: number, field: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${field} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

// Sum integer millionths of an ounce so decimal tare cannot push an exact boundary up a tier.
const scale = 1_000_000;
const maxWeight = 70 * 16 * scale;
function weight(value: number, field: string): number {
  const units = Math.round(value * scale);
  if (units / scale !== value || units < 0 || units > maxWeight) {
    throw new RangeError(`${field} must be 0–1120 oz with at most six decimal places.`);
  }
  return units;
}

// USPS DMM 283.1.1 and 223.1.1. Commercial GA distinguishes 15.999 oz from exactly 1 lb.
function weightTier(service: Service, units: number): WeightTier {
  if (service === "GA") {
    for (const oz of [4, 8, 12, 15.999] as const) {
      if (units <= oz * scale) return `${oz}oz`;
    }
  }
  return `${Math.ceil(units / (16 * scale))}lb`;
}

function checkedPostage(range: PostageRange): PostageRange {
  const minCents = integer(range.minCents, "Minimum postage", 1);
  const maxCents = integer(range.maxCents, "Maximum postage", minCents);
  return { minCents, maxCents };
}

export function estimateParcel(parcel: Parcel, rates: RateCard) {
  const { service, lines, tareOz, boxWeightOz } = parcel;
  if (service !== "GA" && service !== "PM") throw new RangeError("Choose GA or PM.");
  if (!lines.length) throw new RangeError("A parcel needs at least one item.");
  let contents = 0;
  let packaging = weight(boxWeightOz, "Box weight");
  for (const { quantity, weightOz, container } of lines) {
    integer(quantity, "Quantity", 1);
    if (container !== "jar" && container !== "pouch") throw new RangeError("Choose a jar or pouch.");
    const tare = tareOz[container];
    if (tare === undefined) throw new RangeError(`Missing ${container} tare.`);
    const unit = weight(weightOz, "Item weight");
    if (!unit) throw new RangeError("Item weight must be positive.");
    contents += unit * quantity;
    packaging += weight(tare, "Tare") * quantity;
    if (contents + packaging > maxWeight) throw new RangeError("Parcel exceeds 70 lb.");
  }
  const tier = weightTier(service, contents + packaging);
  const range = rates[service]?.[tier];
  if (!range) throw new RangeError(`Missing postage for ${service} ${tier}.`);
  return {
    service, tier, itemsWeightOz: contents / scale, packagingWeightOz: packaging / scale,
    weightOz: (contents + packaging) / scale, postage: checkedPostage(range),
  };
}

/** The shopper's progress can be calculated without exposing store costs. */
export function freeShippingProgress(cartCents: number, thresholdCents: number) {
  integer(cartCents, "Cart subtotal");
  integer(thresholdCents, "Free shipping threshold", 1);
  const remainingCents = Math.max(0, thresholdCents - cartCents);
  return { remainingCents, thresholdReached: remainingCents === 0 };
}

export interface FreeShippingPlan {
  cartCents: number;
  thresholdCents: number;
  /** Total cost of goods, packaging and other costs excluding postage and payment fees. */
  orderCostCents: number;
  postage: PostageRange;
  paymentFeeBps: number;
  fixedFeeCents: number;
  minimumMarginBps: number;
}

// Round both the fee and the required profit up to whole cents. Never round a loss into a pass.
function percentage(cents: number, bps: number): number {
  return Number((BigInt(cents) * BigInt(bps) + 9_999n) / 10_000n);
}

/** Check this cost scenario at the threshold and again at the actual discounted subtotal.
 * Re-estimate after changes in cart contents, packaging, service or destination. */
export function checkFreeShipping(plan: FreeShippingPlan) {
  const { cartCents, thresholdCents, orderCostCents, paymentFeeBps, fixedFeeCents, minimumMarginBps } = plan;
  const progress = freeShippingProgress(cartCents, thresholdCents);
  const { maxCents: postageCents } = checkedPostage(plan.postage);
  integer(orderCostCents, "Order cost");
  integer(fixedFeeCents, "Fixed payment fee");
  integer(paymentFeeBps, "Payment fee in basis points", 0, 10_000);
  integer(minimumMarginBps, "Minimum margin in basis points", 0, 10_000);

  function margin(subtotal: number) {
    const paymentFeeCents = integer(fixedFeeCents + percentage(subtotal, paymentFeeBps), "Payment fee");
    const costCents = integer(orderCostCents + postageCents + paymentFeeCents, "Total cost");
    const netCents = subtotal - costCents;
    const requiredNetCents = percentage(subtotal, minimumMarginBps);
    return { paymentFeeCents, netCents, requiredNetCents, meetsFloor: netCents >= requiredNetCents };
  }

  const threshold = margin(thresholdCents);
  const cart = margin(cartCents);
  return {
    ...progress, postageCents, threshold, cart,
    canOffer: progress.thresholdReached && threshold.meetsFloor && cart.meetsFloor,
  };
}
