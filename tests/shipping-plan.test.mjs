import assert from "node:assert/strict";
import test from "node:test";
import { checkFreeShipping, estimateParcel, freeShippingProgress } from "@dinkuskit/ship/shipping-plan";

// Synthetic store rates. The service and exact tier must both match.
const postage = { minCents: 600, maxCents: 900 };
const rates = {
  GA: { "15.999oz": { minCents: 450, maxCents: 550 }, "1lb": postage },
  PM: { "1lb": { minCents: 850, maxCents: 1250 } },
};
const parcel = {
  service: "GA",
  lines: [
    { quantity: 2, weightOz: 3.7, container: "jar" },
    { quantity: 1, weightOz: 6.25, container: "pouch" },
  ],
  tareOz: { jar: 0.3, pouch: 0.25 },
  boxWeightOz: 1.5,
};

test("each jar and pouch adds tare, the outer box counts once and service selects the rate", () => {
  assert.deepEqual(estimateParcel(parcel, rates), {
    service: "GA", tier: "1lb", itemsWeightOz: 13.65, packagingWeightOz: 2.35, weightOz: 16, postage,
  });
  const lighter = estimateParcel({ ...parcel, boxWeightOz: 1.499 }, rates);
  assert.equal(lighter.tier, "15.999oz");
  assert.deepEqual(lighter.postage, rates.GA["15.999oz"]);
  assert.deepEqual(estimateParcel({ ...parcel, service: "PM" }, rates).postage, rates.PM["1lb"]);
});

function single(weightOz, service = "GA") {
  return { service, lines: [{ quantity: 1, weightOz, container: "pouch" }], tareOz: { pouch: 0 }, boxWeightOz: 0 };
}

function checkTier(service, weightOz, tier) {
  const estimate = estimateParcel(single(weightOz, service), { [service]: { [tier]: postage } });
  assert.equal(estimate.weightOz, weightOz);
  assert.equal(estimate.tier, tier);
}

test("Ground Advantage commercial ounce cutoffs are inclusive, Priority starts at one pound", () => {
  for (const [oz, tier] of [
    [0.001, "4oz"], [4, "4oz"], [4.000001, "8oz"], [8, "8oz"], [8.001, "12oz"],
    [12, "12oz"], [12.001, "15.999oz"], [15.999, "15.999oz"], [15.999001, "1lb"],
  ]) {
    checkTier("GA", oz, tier);
    checkTier("PM", oz, "1lb");
  }
});

test("both services round up each pound through 70 lb and refuse heavier parcels", () => {
  for (const service of ["GA", "PM"]) {
    for (let lb = 1; lb <= 70; lb++) {
      checkTier(service, lb * 16, `${lb}lb`);
      if (lb < 70) checkTier(service, lb * 16 + 0.001, `${lb + 1}lb`);
    }
    assert.throws(() => estimateParcel({ ...single(1120, service), boxWeightOz: 0.001 }, rates), /70 lb/);
  }
});

test("decimal sums on a tier boundary stay exact across many units", () => {
  const bulk = { ...single(0.1), lines: [{ quantity: 40, weightOz: 0.1, container: "jar" }], tareOz: { jar: 0.2 } };
  assert.equal(estimateParcel(bulk, { GA: { "12oz": postage } }).weightOz, 12);
});

test("invalid weights, quantities, package choices and incomplete rates fail closed", () => {
  const line = parcel.lines[0];
  for (const change of [
    { lines: [] }, { service: "EM" }, { boxWeightOz: -1 }, { tareOz: { jar: 0.3 } },
    { tareOz: { jar: -1, pouch: 1 } }, { lines: [{ ...line, container: "bottle" }] },
    ...[0, -1, null, NaN, Infinity, 0.0000001].map(weightOz => ({ lines: [{ ...line, weightOz }] })),
    ...[0, -1, 1.5, 2 ** 53].map(quantity => ({ lines: [{ ...line, quantity }] })),
  ]) assert.throws(() => estimateParcel({ ...parcel, ...change }, rates), RangeError);

  assert.throws(() => estimateParcel(parcel, { PM: rates.PM }), /Missing postage for GA 1lb/);
  assert.throws(() => estimateParcel(single(17), rates), /Missing postage for GA 2lb/);
  for (const minCents of [0, -1, 1.5, 901]) {
    assert.throws(() => estimateParcel(parcel, { GA: { "1lb": { minCents, maxCents: 900 } } }), RangeError);
  }
});

const plan = {
  cartCents: 5000, thresholdCents: 5000, orderCostCents: 3425,
  postage: estimateParcel(parcel, rates).postage, paymentFeeBps: 290, fixedFeeCents: 30, minimumMarginBps: 1000,
};

test("progress stops at zero and never authorizes an offer below threshold", () => {
  for (const cart of [0, 4999, 5000, 6000]) {
    assert.deepEqual(freeShippingProgress(cart, 5000), { remainingCents: Math.max(0, 5000 - cart), thresholdReached: cart >= 5000 });
  }
  assert.equal(checkFreeShipping({ ...plan, orderCostCents: 0, cartCents: 4999 }).canOffer, false);
});

test("the upper postage estimate leaves exactly 10% after goods and payment fees", () => {
  const result = checkFreeShipping(plan);
  assert.deepEqual(result.threshold, { paymentFeeCents: 175, netCents: 500, requiredNetCents: 500, meetsFloor: true });
  assert.equal(result.postageCents, 900);
  assert.equal(result.canOffer, true);
});

test("a threshold one cent short blocks the offer even when the larger cart passes", () => {
  const result = checkFreeShipping({ ...plan, cartCents: 6000, postage: { minCents: 600, maxCents: 901 } });
  assert.equal(result.threshold.netCents, 499);
  assert.equal(result.threshold.meetsFloor, false);
  assert.equal(result.cart.meetsFloor, true);
  assert.equal(result.canOffer, false);
});

test("round fees and required net up separately and check the actual cart too", () => {
  const result = checkFreeShipping({ ...plan, cartCents: 5001 });
  assert.equal(result.threshold.meetsFloor, true);
  assert.deepEqual(result.cart, { paymentFeeCents: 176, netCents: 500, requiredNetCents: 501, meetsFloor: false });
  assert.equal(result.canOffer, false);
  assert.equal(checkFreeShipping({ ...plan, cartCents: 5002 }).canOffer, true);
});

test("invalid financial inputs and unsafe totals cannot produce approval", () => {
  for (const change of [
    { cartCents: -1 }, { thresholdCents: 0 }, { cartCents: 1.2 }, { fixedFeeCents: -1 },
    { orderCostCents: NaN }, { orderCostCents: Number.MAX_SAFE_INTEGER }, { paymentFeeBps: 1.2 },
    { minimumMarginBps: 10001 }, { minimumMarginBps: -1 }, { postage: { minCents: 500, maxCents: 499 } },
  ]) assert.throws(() => checkFreeShipping({ ...plan, ...change }), RangeError);
});
