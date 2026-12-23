import { expect, test } from "vitest";
import { orderPage, ordersPage } from "../src/pages";
import type { Label, OrderSummary, Settings } from "../src/store";

const box = { boxId: "box-1", name: "Small <box>", lengthIn: 8, widthIn: 6, heightIn: 4, weightOz: 3 };
const label: Label = {
  labelId: "label:one", orderId: "order:one", version: 2, test: true, practice: false,
  service: "GA", box, weightOz: 16, carrier: "USPS", tracking: "9400100000000000000001",
  status: "bought", createdBy: "owner@example.test", createdAt: "2026-11-11T00:00:00Z",
  cancelledAt: null, priceCents: 510, refund: null, delivery: null,
};
const settings: Settings = {
  shipFrom: { name: "Demo Store", line1: "1 Example Way", city: "Testville", region: "NY", postalCode: "10001" },
  boxes: [box], storeName: "Demo Store", replyTo: "owner@example.test", postageConnected: true,
  postageAccount: null, signupDeveloperId: null, testSandbox: true,
};
const summary: OrderSummary = {
  order: {
    orderId: "order:one", number: 1001, version: 2, status: "completed", test: true,
    shipTo: { name: "Demo Shopper", line1: "2 Example Way", city: "Testville", region: "NY", postalCode: "10001", country: "US" },
    email: "shopper@example.test", completed: { at: "2026-11-11T00:00:00Z", carrier: "USPS", tracking: label.tracking },
    lines: [{ catalogItemId: "item-1", name: "Demo Mug", quantity: 1, weightOz: 13 }],
  },
  labels: [label], address: { ok: true, name: "Demo Shopper", lines: ["2 Example Way"], city: "Testville", state: "NY", zip: "10001" },
};
const render = (labels: Label[]) => orderPage("site:one", "owner@example.test", { ...summary, labels }, settings);

test("In the box shows the options the shopper chose under each item's name, escaped, and nothing extra without them", () => {
  const lines = [{ catalogItemId: "tee-m", name: "Wrong Turn Tee", quantity: 1, options: "Size: M <tall>" }, { catalogItemId: "tee-l", name: "Wrong Turn Tee", quantity: 1, options: "Size: L" },
    { catalogItemId: "item-1", name: "Demo Mug", quantity: 1, weightOz: 13 }];
  const html = orderPage("site:one", "owner@example.test", { ...summary, order: { ...summary.order, lines } }, settings);
  expect(html).toContain('<td>Wrong Turn Tee<br><span class="muted">Size: M &lt;tall&gt;</span></td>');
  expect(html).toContain('<td>Wrong Turn Tee<br><span class="muted">Size: L</span></td>');
  expect(html).toContain("<td>Demo Mug</td>");
});

test("an order Ship emails nobody about says so, and never that TEST orders email the owner", () => {
  const page = (state: string) => orderPage("site:one", "owner@example.test", summary, settings, { shippedEmail: { state, sentAt: null } });
  expect(page("no_recipient")).toContain("Ship sends no email for this order");
  expect(page("no_recipient")).not.toContain("TEST orders email you");
  expect(page("sent")).toContain("TEST orders email you, never the shopper.");
});

test("label history keeps table semantics and field names when rows reflow on phones", () => {
  const html = render([label]);
  expect(html).toContain('<h2 id="labels-heading">Labels</h2><table class="label-history" role="table" aria-labelledby="labels-heading">');
  for (const field of ["Service", "Tracking", "Package", "Postage", "Actions"]) {
    expect(html).toContain(`<th role="columnheader" scope="col">${field}</th>`);
    expect(html).toContain(`<span class="label-field" aria-hidden="true">${field}</span>`);
  }
  expect(html).toContain('<tbody role="rowgroup"><tr role="row"><td role="cell">');
  expect(html).toContain(label.tracking);
  expect(html).toContain("Small &lt;box&gt;, 16 oz");
  expect(html).toContain("$5.10");
  expect(html).toContain("TEST SANDBOX");
  expect(html).toContain("(sandbox, not charged)");
  expect(html).toContain('href="/stores/site%3Aone/labels/label%3Aone.pdf" target="_blank" rel="noopener">Open PDF to print</a>');
  expect(html).toContain('method="post" action="/stores/site%3Aone/labels/label%3Aone/cancel"');
  expect(html).not.toContain("Make sandbox label");
});

test("reflow preserves older cancelled labels, practice markers, delivery details and live refund text", () => {
  const html = render([
    label,
    { ...label, labelId: "practice-old", version: 1, practice: true, priceCents: null, status: "cancelled" },
    { ...label, labelId: "live-old", version: 1, test: false, status: "cancelled", refund: "INITIATED",
      tracking: "9400100000000000000002", delivery: { state: "problem", at: "2026-11-10T12:30:00Z", note: "Address <check>" } },
  ]);
  const table = html.split('<tbody role="rowgroup">')[1]!.split("</tbody>")[0]!;
  expect(table.match(/<tr role="row">/g)).toHaveLength(3);
  expect(table.match(/Open PDF to print/g)).toHaveLength(1);
  expect(table.match(/Cancel label<\/button>/g)).toHaveLength(1);
  expect(table.match(/older order version/g)).toHaveLength(2);
  expect(table).toContain("PRACTICE");
  expect(table).toContain("Cancelled. USPS refunds your postage account, which can take up to 14 days.");
  expect(table).toContain("Problem: Address &lt;check&gt;, 2026-11-10 12:30 UTC");
  expect(table).toContain("9400100000000000000002");
  expect(render([])).not.toContain('id="labels-heading"');
});

test("a label whose cancellation is unconfirmed says so, is not offered for printing, and offers Check cancellation", () => {
  const pending = { ...label, status: "cancel_pending" as const };
  const current: OrderSummary = {
    ...summary,
    order: { ...summary.order, status: "processing", completed: null },
    labels: [pending],
  };
  const html = orderPage("site:one", "owner@example.test", current, settings);
  expect(html).toContain("Cancellation unconfirmed");
  expect(html).toContain("Check cancellation</button>");
  expect(html).not.toContain("Open PDF to print");
  expect(html).not.toContain("Cancel label</button>");
  // No replacement label can be made until the cancel is resolved.
  expect(html).not.toContain("Make sandbox label");
});

test("an order advancing to v2 keeps an unresolved v1 bought or cancel_pending label live on owner pages and hides the buy form", () => {
  for (const status of ["cancel_pending", "bought"] as const) {
    const v1Label: Label = { ...label, version: 1, status };
    const v2Order: OrderSummary = {
      ...summary,
      order: { ...summary.order, version: 2, status: "processing", completed: null },
      labels: [v1Label],
    };
    const detail = orderPage("site:one", "owner@example.test", v2Order, settings);
    const list = ordersPage("site:one", "owner@example.test", [v2Order]);
    expect(detail).not.toContain("Make sandbox label");
    if (status === "cancel_pending") {
      expect(detail).toContain("Check cancellation</button>");
      expect(list).toContain("Cancellation unconfirmed");
    } else {
      expect(detail).toContain("This order has a label.");
      expect(list).toContain("Label bought");
    }
  }
});

test("a completed order rejects sole post-completion buys and prefers Commerce's acknowledged label over a same-tracking replacement", () => {
  const olderPending: Label = { ...label, labelId: "label:old", version: 1, tracking: label.tracking, createdAt: "2026-11-10T23:00:00Z", status: "cancel_pending" };
  const cancelledCompleted: Label = { ...label, labelId: "label:done", version: 1, tracking: label.tracking, createdAt: "2026-11-11T00:00:00Z", status: "cancelled" };
  const postCompletionBuy: Label = { ...label, labelId: "label:post", version: 1, tracking: label.tracking, createdAt: "2026-11-11T00:05:00Z", status: "bought" };
  const completed: OrderSummary = { ...summary, labels: [olderPending, cancelledCompleted, postCompletionBuy] };
  const list = ordersPage("site:one", "owner@example.test", [completed]);
  expect(list).toContain("Completed");
  expect(list).not.toContain("Cancellation unconfirmed");
  expect(list).not.toContain("Label bought");

  // Sole label created strictly after completed.at must NOT become primary (with or without completed.tracking).
  const soleLate = ordersPage("site:one", "owner@example.test", [{ ...summary, labels: [postCompletionBuy] }]);
  expect(soleLate).toContain("Completed");
  expect(soleLate).not.toContain("Label bought");
  const noTrackingLate = ordersPage("site:one", "owner@example.test", [{
    ...summary,
    order: { ...summary.order, completed: { at: "2026-11-11T00:00:00Z" } },
    labels: [postCompletionBuy],
  }]);
  expect(noTrackingLate).toContain("Completed");
  expect(noTrackingLate).not.toContain("Label bought");

  // Label A observed by Commerce (polled/acked) and cancelled + Label B reusing tracking <= completed.at -> selects A (Completed, not Label bought).
  const preCompletionReuse: Label = { ...label, labelId: "label:reuse", version: 1, tracking: label.tracking, createdAt: "2026-11-11T00:00:00Z", status: "bought" };
  const deliveredA: OrderSummary = {
    ...summary,
    labels: [cancelledCompleted, preCompletionReuse],
    labelDeliveredAt: { "label:done": "2026-11-10T23:59:59Z" },
  };
  const ackedList = ordersPage("site:one", "owner@example.test", [deliveredA]);
  expect(ackedList).toContain("Completed");
  expect(ackedList).not.toContain("Label bought");

  // Both cancelled A and same-tracking replacement B observed at or before completed.at -> ambiguous, fail closed (Completed, not Label bought).
  const bothObserved: OrderSummary = {
    ...summary,
    labels: [cancelledCompleted, preCompletionReuse],
    labelDeliveredAt: { "label:done": "2026-11-10T23:59:50Z", "label:reuse": "2026-11-10T23:59:59Z" },
  };
  const ambiguousList = ordersPage("site:one", "owner@example.test", [bothObserved]);
  expect(ambiguousList).toContain("Completed");
  expect(ambiguousList).not.toContain("Label bought");

  // Cancelled A + bought B both predate completed.at, but B was first polled AFTER completed.at -> fail closed (Completed, not Label bought).
  const postCompletionPoll: OrderSummary = {
    ...summary,
    labels: [cancelledCompleted, preCompletionReuse],
    labelDeliveredAt: { "label:reuse": "2026-11-11T00:05:00Z" },
  };
  const postPollList = ordersPage("site:one", "owner@example.test", [postCompletionPoll]);
  expect(postPollList).toContain("Completed");
  expect(postPollList).not.toContain("Label bought");

  // Tracking-less manual completion does NOT adopt an unpolled earlier bought or cancel_pending label,
  // and DOES attribute a label observed at or before completed.at.
  const earlierInTransit: Label = {
    ...label, labelId: "label:early", version: 1, createdAt: "2026-11-10T22:00:00Z", status: "bought",
    delivery: { state: "in_transit", at: "2026-11-10T23:30:00Z", note: null },
  };
  const earlierPending: Label = { ...label, labelId: "label:early-pending", version: 1, createdAt: "2026-11-10T22:00:00Z", status: "cancel_pending" };
  const manualNoPollBought = ordersPage("site:one", "owner@example.test", [{
    ...summary,
    order: { ...summary.order, completed: { at: "2026-11-11T00:00:00Z" } },
    labels: [earlierInTransit],
    labelDeliveredAt: {},
  }]);
  expect(manualNoPollBought).toContain("Completed");
  expect(manualNoPollBought).not.toContain("In transit");
  const manualNoPollPending = ordersPage("site:one", "owner@example.test", [{
    ...summary,
    order: { ...summary.order, completed: { at: "2026-11-11T00:00:00Z" } },
    labels: [earlierPending],
    labelDeliveredAt: {},
  }]);
  expect(manualNoPollPending).toContain("Completed");
  expect(manualNoPollPending).not.toContain("Cancellation unconfirmed");
  const manualWithPoll = ordersPage("site:one", "owner@example.test", [{
    ...summary,
    order: { ...summary.order, completed: { at: "2026-11-11T00:00:00Z" } },
    labels: [earlierInTransit],
    labelDeliveredAt: { "label:early": "2026-11-10T23:00:00Z" },
  }]);
  expect(manualWithPoll).toContain("In transit");

  // Tracking-less completion where BOTH cancelled A and bought B were observed <= completed.at -> fail closed (Completed, not In transit).
  const manualBothPolled = ordersPage("site:one", "owner@example.test", [{
    ...summary,
    order: { ...summary.order, completed: { at: "2026-11-11T00:00:00Z" } },
    labels: [cancelledCompleted, earlierInTransit],
    labelDeliveredAt: { "label:done": "2026-11-10T22:30:00Z", "label:early": "2026-11-10T23:00:00Z" },
  }]);
  expect(manualBothPolled).toContain("Completed");
  expect(manualBothPolled).not.toContain("In transit");

  // Completed order naming another carrier (UPS) must NOT match a USPS label (with or without tracking).
  const wrongCarrier = ordersPage("site:one", "owner@example.test", [{
    ...summary,
    order: { ...summary.order, completed: { at: "2026-11-11T00:00:00Z", carrier: "UPS", tracking: earlierInTransit.tracking } },
    labels: [earlierInTransit],
  }]);
  expect(wrongCarrier).toContain("Completed");
  expect(wrongCarrier).not.toContain("In transit");
  const wrongCarrierNoTrack = ordersPage("site:one", "owner@example.test", [{
    ...summary,
    order: { ...summary.order, completed: { at: "2026-11-11T00:00:00Z", carrier: "UPS" } },
    labels: [earlierInTransit],
    labelDeliveredAt: { "label:early": "2026-11-10T23:00:00Z" },
  }]);
  expect(wrongCarrierNoTrack).toContain("Completed");
  expect(wrongCarrierNoTrack).not.toContain("In transit");

  // Ambiguity veto via labelPossiblyDeliveredAt fails closed (both with tracking and tracking-less),
  // even when only one label has a proven pre-completion observation in labelDeliveredAt.
  const vetoWithTrack = ordersPage("site:one", "owner@example.test", [{
    ...summary,
    labels: [cancelledCompleted, { ...earlierInTransit, tracking: cancelledCompleted.tracking }],
    labelDeliveredAt: { "label:early": "2026-11-10T23:00:00Z" },
    labelPossiblyDeliveredAt: { "label:done": "2026-11-10T22:00:00Z", "label:early": "2026-11-10T23:00:00Z" },
  }]);
  expect(vetoWithTrack).toContain("Completed");
  expect(vetoWithTrack).not.toContain("In transit");
  const vetoNoTrack = ordersPage("site:one", "owner@example.test", [{
    ...summary,
    order: { ...summary.order, completed: { at: "2026-11-11T00:00:00Z" } },
    labels: [cancelledCompleted, earlierInTransit],
    labelDeliveredAt: { "label:early": "2026-11-10T23:00:00Z" },
    labelPossiblyDeliveredAt: { "label:done": "2026-11-10T22:00:00Z", "label:early": "2026-11-10T23:00:00Z" },
  }]);
  expect(vetoNoTrack).toContain("Completed");
  expect(vetoNoTrack).not.toContain("In transit");

  // Trimmed tracking match (R24-1): legacy cancelled A stored with trailing whitespace matches trimmed
  // completed.tracking alongside replacement B, failing closed instead of taking the single-match branch.
  const trimmedTrackingConflict = ordersPage("site:one", "owner@example.test", [{
    ...summary,
    labels: [
      { ...cancelledCompleted, tracking: `${cancelledCompleted.tracking} ` },
      { ...earlierInTransit, tracking: cancelledCompleted.tracking },
    ],
    labelDeliveredAt: { "label:done": "2026-11-10T22:30:00Z" },
    labelPossiblyDeliveredAt: { "label:done": "2026-11-10T22:00:00Z" },
  }]);
  expect(trimmedTrackingConflict).toContain("Completed");
  expect(trimmedTrackingConflict).not.toContain("In transit");
});
