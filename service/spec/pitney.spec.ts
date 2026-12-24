import { afterEach, expect, test, vi } from "vitest";
import { buy, downloadPdf, findPurchase, quote, reprintShipment, voidLabel, PB_SANDBOX_LABEL_HOST, PB_SANDBOX_ORIGIN, type PbShipment } from "../src/pitney";

afterEach(() => vi.restoreAllMocks());

test("a paid label needs its shipment id, tracking number and price, never a PDF link; malformed rates preserve error kinds", async () => {
  const config = { apiKey: "synthetic-key", apiSecret: "synthetic-value", shipperId: "synthetic-shipper", origin: PB_SANDBOX_ORIGIN };
  const address = { name: "Test", lines: ["1 Example St"], city: "Testville", state: "CA", zip: "90000" };
  const shipment: PbShipment = { from: address, to: address, service: "GA", weightOz: 8, lengthIn: 4, widthIn: 4, heightIn: 4 };
  let answerBody: unknown = {
    shipmentId: "shipment-1", parcelTrackingNumber: "tracking-1",
    rates: [{ totalCarrierCharge: 5 }], documents: [null, false, 42, "invalid"],
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(new Request(input, init).url);
    if (url.pathname === "/oauth/token") return Response.json({ access_token: "synthetic-pb-pass", expiresIn: 3600 });
    expect(url.pathname).toBe("/shippingservices/v1/shipments");
    return Response.json(answerBody);
  });
  const paid = { shipmentId: "shipment-1", tracking: "tracking-1", priceCents: 500 };
  const link = (contents: unknown) => ({ contentType: "URL", fileFormat: "PDF", contents });
  const listed = `https://${PB_SANDBOX_LABEL_HOST}/usps/sample/outbound/label/sample.pdf`, unlisted = "https://labels.example.invalid/label.pdf?token=secret";
  for (const [documents, pdfUrl] of [
    [[null, false, 42, "invalid"], null], [undefined, null], [[], null],
    [[link("http://labels.example.invalid/label.pdf")], null], [[link("not a link")], null], [[link(7)], null],
    [[link(unlisted)], unlisted], [[link(unlisted), link(listed)], listed],
  ] as [unknown, string | null][]) {
    answerBody = { ...answerBody as object, documents };
    await expect(buy(config, shipment, "transaction-1")).resolves.toEqual({ ...paid, pdfUrl });
    await expect(findPurchase(config, "transaction-1")).resolves.toEqual({ ...paid, pdfUrl });
  }
  // A link Ship keeps is still not one it opens.
  await expect(downloadPdf(unlisted)).rejects.toMatchObject({ kind: "not_started" });

  answerBody = {
    shipmentId: "shipment-2", parcelTrackingNumber: "tracking-2",
    rates: [null],
    documents: [{ contentType: "URL", fileFormat: "PDF", contents: `https://${PB_SANDBOX_LABEL_HOST}/usps/sample/outbound/label/sample.pdf` }],
  };
  await expect(buy(config, shipment, "transaction-3")).rejects.toMatchObject({ kind: "unknown", detail: "it gave no price" });
  await expect(findPurchase(config, "transaction-3")).rejects.toMatchObject({ kind: "not_started" });
});

test("voidLabel: only a still-live shipment is a proving refusal, a lost or auth reply is not, and an already-cancelled label counts as cancelled", async () => {
  const config = { apiKey: "synthetic-key", apiSecret: "synthetic-value", shipperId: "synthetic-shipper", origin: PB_SANDBOX_ORIGIN };
  let answer: () => Response | Promise<Response> = () => Response.json({ carrier: "USPS", status: "INITIATED" });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(new Request(input).url);
    if (url.pathname === "/oauth/token") return Response.json({ access_token: "synthetic-pb-pass", expiresIn: 3600 });
    expect(url.pathname).toBe("/shippingservices/v1/shipments/shipment-1");
    return answer();
  });

  // Confirmed cancel.
  await expect(voidLabel(config, "shipment-1")).resolves.toBe("INITIATED");

  // A 4xx that does not show the shipment is still live. "Can no longer be voided" is not that proof.
  answer = () => Response.json({ errors: [{ message: "This label can no longer be voided." }] }, { status: 422 });
  await expect(voidLabel(config, "shipment-1")).rejects.toMatchObject({ kind: "refused", provesLabelValid: false });

  // HTTP 401 and 403 do not describe the shipment, even when the body carries a still-live code.
  for (const status of [401, 403]) {
    answer = () => Response.json({ errors: [{ errorCode: "1070001", errorDescription: "Cancelshipment time limit has passed." }] }, { status });
    await expect(voidLabel(config, "shipment-1")).rejects.toMatchObject({ kind: "refused", provesLabelValid: false });
  }

  // Pitney Bowes found the shipment and the void window has passed: the label is still live.
  answer = () => Response.json({ errors: [{ errorCode: "1070001", errorDescription: "Cancelshipment time limit has passed." }] }, { status: 400 });
  await expect(voidLabel(config, "shipment-1")).rejects.toMatchObject({ kind: "refused", provesLabelValid: true });
  answer = () => Response.json({ errors: [{ errorCode: "1070001" }] }, { status: 400 });
  await expect(voidLabel(config, "shipment-1")).rejects.toMatchObject({ kind: "refused", provesLabelValid: true });
  answer = () => Response.json({ errors: [{ errorCode: "1070001" }] }, { status: 200 });
  await expect(voidLabel(config, "shipment-1")).rejects.toMatchObject({ kind: "refused", provesLabelValid: true });
  answer = () => Response.json({ status: 200, errors: [{ errorCode: "1070001" }] }, { status: 200 });
  await expect(voidLabel(config, "shipment-1")).rejects.toMatchObject({ kind: "refused", provesLabelValid: true });
  answer = () => Response.json({ errors: [{ message: "Cancelshipment time limit has passed." }] }, { status: 400 });
  await expect(voidLabel(config, "shipment-1")).rejects.toMatchObject({ kind: "refused", provesLabelValid: true });
  answer = () => Response.json({ errors: [{ message: "Void window has passed." }] }, { status: 400 });
  await expect(voidLabel(config, "shipment-1")).rejects.toMatchObject({ kind: "refused", provesLabelValid: true });

  // Ambiguous, uncertain, or merely-requested 400 messages must NOT be misclassified as cancelled OR as still-valid proof.
  for (const ambiguous of [
    "Cannot void a shipment already used",
    "Cannot cancel a shipment already manifested",
    "Cannot cancel shipment that has already been scanned",
    "Cannot determine whether the shipment has already been cancelled",
    "Unable to confirm if the label is already voided",
    "Shipment may have already been cancelled",
    "Refund already requested.",
    "Cancellation already submitted.",
    "Request time limit has passed",
    "Time limit has passed",
    "Cannot determine whether the void window has passed",
    "Unable to tell if cancelshipment time limit has passed",
    "Void window has not passed",
  ]) {
    answer = () => Response.json({ errors: [{ message: ambiguous }] }, { status: 400 });
    await expect(voidLabel(config, "shipment-1"), ambiguous).rejects.toMatchObject({ kind: "refused", provesLabelValid: false });
  }

  // Uncertain, negated, disagreeing, or cross-outcome contradictory payloads must NEVER classify as cancelled or valid.
  for (const mixed of [
    { message: "Cannot determine whether the shipment has already been cancelled", additionalInfo: "Refund already requested." },
    { message: "Cannot determine whether the shipment has already been cancelled", additionalInfo: "Shipment has already been cancelled." },
    { message: "Cannot determine whether the void window has passed", additionalInfo: "Void window has passed." },
    { errorCode: "1070003", message: "Cannot determine whether the shipment has already been cancelled" },
    { errorCode: "1070003", message: "Cannot confirm cancellation.", additionalInfo: "Refund already requested." },
    { errorCode: "1070003", message: "Unexpected carrier error." },
    { errorCode: "1070003", additionalInfo: "Shipment is still active." },
    { errorCode: "1070003", errorDescription: "Refund for transaction already posted!", additionalInfo: "Void window has passed." },
    { errorCode: "1070003", errorDescription: "Refund for transaction already posted!", additionalInfo: "Unexpected carrier state." },
    { errorCode: "1070001", message: "Void window has not passed" },
    { errorCode: "1070001", message: "Unexpected carrier error." },
    { errorCode: "1070001", additionalInfo: "Shipment has already been cancelled." },
    { errorCode: "1070001", moreInformation: "Refund initiated." },
    { errorCode: "1070001", additionalInfo: "Shipment not found." },
    { errorCode: "1070001", errorDescription: "Cancelshipment time limit has passed.", additionalInfo: "Shipment not found." },
    { errorCode: "1070001", errorDescription: "Cancelshipment time limit has passed.", additionalInfo: "Shipment could not be found." },
    { errorCode: "1070001", errorDescription: "Cancelshipment time limit has passed.", additionalInfo: "Shipment has already been cancelled." },
    { errorCode: "9999999", message: "Shipment has already been cancelled." },
  ]) {
    answer = () => Response.json({ errors: [mixed] }, { status: 400 });
    await expect(voidLabel(config, "shipment-1"), JSON.stringify(mixed)).rejects.toMatchObject({ kind: "refused", provesLabelValid: false });
  }

  // Mixed errors arrays containing plain string or non-object entries must also fail closed.
  for (const mixedArray of [
    [{ errorCode: "1070001" }, "Shipment not found."],
    [{ errorCode: "1070003" }, "Shipment is still active."],
    [{ errorCode: "1070001" }, 42],
  ]) {
    answer = () => Response.json({ errors: mixedArray }, { status: 400 });
    await expect(voidLabel(config, "shipment-1"), JSON.stringify(mixedArray)).rejects.toMatchObject({ kind: "refused", provesLabelValid: false });
  }

  // Non-string known fields (e.g. additionalInfo array) must mark the payload malformed so neither outcome passes.
  for (const malformed of [
    { errorCode: "1070001", additionalInfo: ["Shipment could not be found."] },
    { errorCode: "1070001", errorDescription: "Cancelshipment time limit has passed.", additionalInfo: ["Shipment could not be found."] },
    { errorCode: "1070003", additionalInfo: ["Shipment is still active."] },
    { errorCode: "1070003", message: { detail: "Not cancelled" } },
    { errorCode: "1070001", moreInformation: ["https://example.invalid/not-found"] },
    { errorCode: 1070001, errorDescription: "Cancelshipment time limit has passed." },
    { errorCode: ["1070003"], message: "Shipment has already been cancelled." },
  ]) {
    answer = () => Response.json({ errors: [malformed] }, { status: 400 });
    await expect(voidLabel(config, "shipment-1"), JSON.stringify(malformed)).rejects.toMatchObject({ kind: "refused", provesLabelValid: false });
  }

  // Root-level contradictory, conflicting-status, or malformed fields alongside errors[] on a 400 must fail closed.
  for (const rootMixed of [
    { errors: [{ errorCode: "1070001" }], additionalInfo: ["Shipment has already been cancelled."] },
    { errors: [{ errorCode: "1070001" }], additionalInfo: "Shipment has already been cancelled." },
    { errors: [{ errorCode: "1070001" }], error: "Shipment has already been cancelled." },
    { errors: [{ errorCode: "1070001" }], error: "cancelled" },
    { errors: [{ errorCode: "1070001" }], errorCode: "1070003" },
    { errors: [{ errorCode: "1070003" }], additionalInfo: ["Shipment is still active."] },
    { errors: [{ errorCode: "1070003" }], message: "Shipment is still active." },
    { errors: [{ errorCode: "1070003" }], error: "Shipment is still active." },
    { status: "VOIDED", errors: [{ errorCode: "1070001" }] },
    { status: "CANCELLED", errors: [{ errorCode: "1070001" }] },
    { status: "INITIATED", errors: [{ errorCode: "1070001" }] },
    { status: ["VOIDED"], errors: [{ errorCode: "1070001" }] },
    { refundStatus: "INITIATED", errors: [{ errorCode: "1070001" }] },
    { errors: [{ errorCode: "1070001", status: "VOIDED" }] },
    { errors: [{ errorCode: "1070001", refundStatus: "INITIATED" }] },
    { errors: [{ errorCode: "1070001", errors: [{ errorCode: "1070003" }] }] },
    { errors: [{ errorCode: "1070003", refundStatus: "DENIED" }] },
    { errors: [{ status: "VOIDED" }] },
    { status: "ACTIVE", errors: [{ errorCode: "1070003" }] },
  ]) {
    answer = () => Response.json(rootMixed, { status: 400 });
    await expect(voidLabel(config, "shipment-1"), JSON.stringify(rootMixed)).rejects.toMatchObject({ kind: "refused", provesLabelValid: false });
  }

  // The cancel was sent but no confirmed answer came back: Pitney Bowes may have voided it.
  for (const lost of [
    () => Response.json({ errors: [{ message: "temporarily unavailable" }] }, { status: 503 }),
    () => Response.json({}, { status: 408 }),
    () => Response.json({}, { status: 429 }),
    () => Response.json({ carrier: "USPS", status: "SOMETHING_ELSE" }),
    () => Response.json({ status: 200 }),
    () => Response.json({ carrier: "USPS", status: "APPROVED", refundStatus: "DENIED" }),
    () => Response.json({ carrier: "USPS", status: "INITIATED", refundStatus: "REJECTED" }),
    () => Response.json({ carrier: "USPS", status: "VOIDED", refundStatus: ["INITIATED"] }),
    () => Response.json({ carrier: "USPS", status: "VOIDED", errorCode: [] }),
    () => Response.json({ carrier: "USPS", status: "VOIDED", message: [] }),
    () => Response.json({ carrier: "USPS", status: "VOIDED", errors: [{ errorCode: "1070001" }] }),
    () => Response.json({ carrier: "USPS", status: "VOIDED", errors: [{ errorCode: "1070003", errors: [{ errorCode: "1070001" }] }] }),
    () => Response.json({ carrier: "USPS", status: "INITIATED", errors: [{ errorCode: "1070001", errorDescription: "Cancelshipment time limit has passed." }] }),
    () => Response.json({ carrier: "USPS", status: "APPROVED", errorCode: "1070001" }),
    () => Response.json({ carrier: "USPS", status: "VOIDED", error: "still active" }),
    () => Response.json({ carrier: "USPS", status: "VOIDED", message: "Shipment is still active." }),
    () => Response.json({ carrier: "USPS", status: "VOIDED", errors: [{}] }),
    () => Response.json({ carrier: "USPS", refundStatus: "APPROVED", errors: [{}] }),
    () => Response.json({ carrier: "USPS", errors: [{ status: "VOIDED" }] }),
    () => Response.json({ carrier: "USPS", status: "INITIATED", errors: "malformed" }),
    () => { throw new TypeError("fetch failed"); },
  ]) {
    answer = lost;
    await expect(voidLabel(config, "shipment-1")).rejects.toMatchObject({ kind: "unknown", provesLabelValid: false });
  }

  // A retry that finds the label already cancelled/voided is a confirmed cancel, not a refusal.
  for (const cancelledText of [
    "Shipment has already been cancelled.",
    "Label is already voided.",
    "Cancellation already initiated.",
  ]) {
    answer = () => Response.json({ errors: [{ message: cancelledText }] }, { status: 400 });
    await expect(voidLabel(config, "shipment-1"), cancelledText).resolves.toBe("INITIATED");
  }
  // Agreeing cancellation signals (400 or 200) confirm cancellation and preserve explicit refundStatus.
  for (const [httpStatus, confirmed, expected] of [
    [400, { errors: [{ errorCode: "1070003", errorDescription: "Refund for transaction already posted!" }] }, "INITIATED"],
    [400, { errorCode: "1070003" }, "INITIATED"],
    [400, { errorCode: "1070003", refundStatus: "APPROVED" }, "APPROVED"],
    [400, { errors: [{ errorCode: "1070003", refundStatus: "APPROVED" }] }, "APPROVED"],
    [400, { errors: [{ errorCode: "1070003", status: "APPROVED" }] }, "APPROVED"],
    [400, { errorCode: "1070003", errorDescription: "Refund for transaction already posted!" }, "INITIATED"],
    [400, { errors: [{ errorCode: "1070003" }], error: "Shipment has already been cancelled." }, "INITIATED"],
    [400, { status: "VOIDED", errors: [{ errorCode: "1070003" }] }, "INITIATED"],
    [400, { errors: [{ errorCode: "1070003", status: "VOIDED" }] }, "INITIATED"],
    [400, { errorCode: "1070003", errors: [{ status: "VOIDED" }] }, "INITIATED"],
    [200, { errorCode: "1070003", refundStatus: "APPROVED" }, "APPROVED"],
    [200, { status: 200, errorCode: "1070003", refundStatus: "APPROVED" }, "APPROVED"],
    [200, { refundStatus: "APPROVED" }, "APPROVED"],
    [200, { refundStatus: "APPROVED", errors: [{ status: "VOIDED" }] }, "APPROVED"],
    [200, { status: "VOIDED", errors: [{ status: "VOIDED" }] }, "INITIATED"],
    [200, { status: "VOIDED", message: "Shipment has already been cancelled." }, "INITIATED"],
    [200, { status: "VOIDED", refundStatus: "APPROVED" }, "APPROVED"],
    [200, { status: "APPROVED", refundStatus: "INITIATED" }, "INITIATED"],
  ] as const) {
    answer = () => Response.json(confirmed, { status: httpStatus });
    await expect(voidLabel(config, "shipment-1"), `${httpStatus} ${JSON.stringify(confirmed)}`).resolves.toBe(expected);
  }
});

test("reprintShipment: parses URL and base64 PDFs, validates host and shipmentId, and classifies errors", async () => {
  const config = { apiKey: `reprint-key-${crypto.randomUUID()}`, apiSecret: "synthetic-value", shipperId: "synthetic-shipper", origin: PB_SANDBOX_ORIGIN };
  const labelUrl = `https://${PB_SANDBOX_LABEL_HOST}/usps/sample/outbound/label/reprint.pdf`;
  const pdfBase64 = btoa("%PDF-1.4 reprinted bytes");
  let oauthCount = 0;
  let oauthFails = false;
  let seenUrls: URL[] = [];
  let answer: () => Response | Promise<Response> = () => Response.json({
    shipmentId: "shipment-1",
    documents: [
      { type: "RECEIPT", contentType: "URL", fileFormat: "PDF", contents: `https://${PB_SANDBOX_LABEL_HOST}/receipt.pdf` },
      { type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", contents: labelUrl },
    ],
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.pathname === "/oauth/token") {
      oauthCount++;
      if (oauthFails) return new Response("auth down", { status: 503 });
      return Response.json({ access_token: `synthetic-pb-pass-${oauthCount}`, expiresIn: 3600 });
    }
    expect(req.method).toBe("GET");
    seenUrls.push(url);
    return answer();
  });

  // URL document skips RECEIPT and returns SHIPPING_LABEL with carrier query param.
  await expect(reprintShipment(config, "shipment-1")).resolves.toEqual({ kind: "url", url: labelUrl });
  expect(seenUrls.at(-1)?.pathname).toBe("/shippingservices/v1/shipments/shipment-1");
  expect(seenUrls.at(-1)?.searchParams.get("carrier")).toBe("USPS");

  // Custom carrier is normalized and passed through.
  answer = () => Response.json({
    shipmentId: "ship/1",
    documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", contents: labelUrl }],
  });
  await expect(reprintShipment(config, "ship/1", " usps ")).resolves.toEqual({ kind: "url", url: labelUrl });
  expect(seenUrls.at(-1)?.pathname).toBe("/shippingservices/v1/shipments/ship%2F1");
  expect(seenUrls.at(-1)?.searchParams.get("carrier")).toBe("USPS");

  // BASE64 PDF via contents and via single-page pages[0].contents.
  answer = () => Response.json({
    shipmentId: "shipment-1",
    documents: [{ type: "SHIPPING_LABEL", contentType: "BASE64", fileFormat: "PDF", contents: pdfBase64 }],
  });
  const direct = await reprintShipment(config, "shipment-1");
  expect(direct.kind).toBe("bytes");
  expect(new TextDecoder().decode(direct.kind === "bytes" ? direct.bytes : new Uint8Array())).toBe("%PDF-1.4 reprinted bytes");

  answer = () => Response.json({
    shipmentId: "shipment-1",
    documents: [{ type: "SHIPPING_LABEL", contentType: "BASE64", fileFormat: "PDF", pages: [{ contents: pdfBase64 }] }],
  });
  const paged = await reprintShipment(config, "shipment-1");
  expect(paged.kind).toBe("bytes");
  expect(new TextDecoder().decode(paged.kind === "bytes" ? paged.bytes : new Uint8Array())).toBe("%PDF-1.4 reprinted bytes");

  // Permanent 4xx refusals (excluding 401/408/429) throw kind "refused".
  for (const status of [400, 403, 404, 410, 422]) {
    answer = () => Response.json({ errors: [{ message: "Reprint unavailable" }] }, { status });
    await expect(reprintShipment(config, "shipment-1"), `HTTP ${status}`).rejects.toMatchObject({ kind: "refused" });
  }

  // 401 clears cached token and throws "not_started" so the next call re-authenticates.
  const oauthBefore401 = oauthCount;
  answer = () => Response.json({ errors: [{ message: "expired token" }] }, { status: 401 });
  await expect(reprintShipment(config, "shipment-1")).rejects.toMatchObject({ kind: "not_started" });
  answer = () => Response.json({
    shipmentId: "shipment-1",
    documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", contents: labelUrl }],
  });
  await expect(reprintShipment(config, "shipment-1")).resolves.toEqual({ kind: "url", url: labelUrl });
  expect(oauthCount).toBe(oauthBefore401 + 1);

  // OAuth failure before sending GET throws "not_started" without calling /v1/shipments.
  const callsBeforeOauthFail = seenUrls.length;
  const freshConfig = { ...config, apiKey: `reprint-key-fail-${crypto.randomUUID()}` };
  oauthFails = true;
  await expect(reprintShipment(freshConfig, "shipment-1")).rejects.toMatchObject({ kind: "not_started" });
  expect(seenUrls.length).toBe(callsBeforeOauthFail);
  oauthFails = false;

  // Transient failures and malformed/untrusted 200 payloads throw "unknown".
  for (const bad of [
    () => Response.json({}, { status: 408 }),
    () => Response.json({}, { status: 429 }),
    () => Response.json({}, { status: 503 }),
    () => { throw new TypeError("fetch failed"); },
    () => Response.json({ shipmentId: "other-shipment", documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", contents: labelUrl }] }),
    () => Response.json({ shipmentId: "shipment-1", documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", contents: "https://evil.example/label.pdf" }] }),
    () => Response.json({ shipmentId: "shipment-1", documents: [{ type: "SHIPPING_LABEL", contentType: "BASE64", fileFormat: "PDF", contents: btoa("not a pdf") }] }),
    () => Response.json({ shipmentId: "shipment-1", documents: [{ type: "SHIPPING_LABEL", contentType: "BASE64", fileFormat: "PDF", pages: [{ contents: pdfBase64 }, { contents: pdfBase64 }] }] }),
    () => Response.json({ shipmentId: "shipment-1", errors: [{ message: "bad" }], documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", contents: labelUrl }] }),
    () => Response.json({ shipmentId: "shipment-1", documents: [] }),
  ]) {
    answer = bad;
    await expect(reprintShipment(config, "shipment-1")).rejects.toMatchObject({ kind: "unknown" });
  }
});

// Label idempotency and rate-shop hardening (14 Dec 2026). Each config gets its own API
// key, so the module's cached Pitney Bowes pass never leaks between these tests.
const hardeningConfig = () => ({ apiKey: `hardening-key-${crypto.randomUUID()}`, apiSecret: "synthetic-value", shipperId: "synthetic-shipper", origin: PB_SANDBOX_ORIGIN });
const hardeningAddress = { name: "Test", lines: ["1 Example St"], city: "Testville", state: "CA", zip: "90000" };
const hardeningShipment: PbShipment = { from: hardeningAddress, to: hardeningAddress, service: "PM", weightOz: 8, lengthIn: 4, widthIn: 4, heightIn: 4 };
const hardeningLabel = `https://${PB_SANDBOX_LABEL_HOST}/usps/sample/outbound/label/sample.pdf`;

/** Stands in for PB: counts sign-ins and shipment POSTs, and answers each carrier call with `answer`. */
function standInPitney(answer: (url: URL, method: string) => Response | Promise<Response>, oauth: () => Response = () => Response.json({ access_token: `synthetic-pb-pass-${crypto.randomUUID()}`, expiresIn: 3600 })) {
  const seen = { signIns: 0, posts: 0, passes: [] as string[] };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === "/oauth/token") {
      seen.signIns++;
      return oauth();
    }
    seen.passes.push(request.headers.get("authorization") ?? "");
    if (request.method === "POST" && url.pathname === "/shippingservices/v1/shipments") seen.posts++;
    return answer(url, request.method);
  });
  return seen;
}

test("a pass Pitney Bowes rejects (401) is forgotten, so the next quote, purchase or lookup signs in afresh", async () => {
  const config = hardeningConfig();
  let rejectNext = true;
  const reply = (body: unknown) => {
    if (!rejectNext) return Response.json(body);
    rejectNext = false;
    return Response.json({ errors: [{ errorCode: "1000032", message: "Authentication error occurred." }] }, { status: 401 });
  };
  const seen = standInPitney(url => url.pathname === "/shippingservices/v1/rates"
    ? reply({ rates: [{ carrier: "USPS", serviceId: "PM", totalCarrierCharge: 9.35 }] })
    : reply({ shipmentId: "shipment-1", parcelTrackingNumber: "tracking-1", rates: [{ carrier: "USPS", serviceId: "PM", totalCarrierCharge: 9.35 }],
      documents: [{ contentType: "URL", fileFormat: "PDF", contents: hardeningLabel }] }));

  // Quote: a rejected pass is not a refusal of the package; it is "try again", and the retry signs in again.
  await expect(quote(config, hardeningShipment)).rejects.toMatchObject({ kind: "not_started" });
  expect(seen.signIns).toBe(1);
  await expect(quote(config, hardeningShipment)).resolves.toBe(935);
  expect(seen.signIns).toBe(2);
  expect(seen.passes[1]).not.toBe(seen.passes[0]);

  // Purchase: PB read no purchase behind a 401, so nothing was bought (not_started, never unknown).
  rejectNext = true;
  await expect(buy(config, hardeningShipment, "shpaaaaaaaaaaaaaaaaaaaaaa")).rejects.toMatchObject({ kind: "not_started" });
  await expect(buy(config, hardeningShipment, "shpbbbbbbbbbbbbbbbbbbbbbb")).resolves.toMatchObject({ shipmentId: "shipment-1", priceCents: 935 });
  expect(seen.signIns).toBe(3);
  expect(seen.posts).toBe(2);

  // Lookup after a lost answer: a 401 still says nothing about the purchase, and the next lookup signs in again.
  rejectNext = true;
  await expect(findPurchase(config, "shpbbbbbbbbbbbbbbbbbbbbbb")).rejects.toMatchObject({ kind: "not_started" });
  await expect(findPurchase(config, "shpbbbbbbbbbbbbbbbbbbbbbb")).resolves.toMatchObject({ shipmentId: "shipment-1" });
  expect(seen.signIns).toBe(4);
});

test("buy: a sign-in that fails inside the purchase call never sent the POST, so it is not_started, not an unknown purchase", async () => {
  const config = hardeningConfig();
  let signIns = 0;
  // A pass that lives under a minute is never reused, so the purchase call signs in a second time; that one fails.
  const seen = standInPitney(() => { throw new Error("no carrier call expected"); }, () => (++signIns === 1
    ? Response.json({ access_token: "synthetic-short-pass", expiresIn: 30 })
    : new Response("auth down", { status: 503 })));
  await expect(buy(config, hardeningShipment, "shpcccccccccccccccccccccc")).rejects.toMatchObject({ kind: "not_started" });
  expect(seen.signIns).toBe(2);
  expect(seen.posts).toBe(0);
});

test("quote: a throttled, timed-out or unauthorized rate request fails the rate shop instead of hiding the service", async () => {
  const config = hardeningConfig();
  let answer: () => Response = () => Response.json({ rates: [{ carrier: "USPS", serviceId: "PM", totalCarrierCharge: 9.35 }] });
  standInPitney(() => answer());
  await expect(quote(config, hardeningShipment)).resolves.toBe(935);

  for (const status of [401, 403, 408, 429]) {
    answer = () => Response.json({ errors: [{ message: "Try later" }] }, { status });
    await expect(quote(config, hardeningShipment), `HTTP ${status}`).rejects.toMatchObject({ kind: "not_started" });
  }
  // PB refusing this package for this service is still a refusal: the rate shop shows it as not available.
  for (const status of [400, 404, 422]) {
    answer = () => Response.json({ errors: [{ message: "Weight exceeds the service limit" }] }, { status });
    await expect(quote(config, hardeningShipment), `HTTP ${status}`).rejects.toMatchObject({ kind: "refused", message: "Pitney Bowes said: Weight exceeds the service limit" });
  }
  // A price for another service or carrier never stands in for the one asked about.
  for (const rate of [
    { carrier: "USPS", serviceId: "UGA", totalCarrierCharge: 5.1 },
    { carrier: "FEDEX", serviceId: "PM", totalCarrierCharge: 9.35 },
    { carrier: 123, serviceId: "PM", totalCarrierCharge: 9.35 },
    { carrier: "USPS", serviceId: "PM", totalCarrierCharge: "9.35" },
    { carrier: "USPS", serviceId: "PM", totalCarrierCharge: 0 },
    null,
  ]) {
    answer = () => Response.json({ rates: [rate] });
    await expect(quote(config, hardeningShipment), JSON.stringify(rate)).rejects.toMatchObject({ kind: "not_started" });
  }
  // Pitney Bowes documents lowercase "usps" on /v1/rates; accept USPS case-insensitively.
  answer = () => Response.json({ rates: [{ carrier: "usps", serviceId: "PM", totalCarrierCharge: 9.35 }] });
  await expect(quote(config, hardeningShipment)).resolves.toBe(935);
  answer = () => Response.json({ rates: [{ totalCarrierCharge: 9.35 }] });
  await expect(quote(config, hardeningShipment)).resolves.toBe(935);
});
