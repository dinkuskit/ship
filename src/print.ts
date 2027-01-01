import type { StorageCollection } from "emdash";
import { pluginResponse, type PluginContext, type PluginResponse, type SandboxedRouteContext } from "emdash/plugin";
import { budgeted } from "./budget.js";
import { errorText } from "./errors.js";
import { readPitneyKeys, readPrintToken } from "./keys.js";
import { downloadPdf, LABEL_PDF_WINDOW_MS, MAX_PDF_REPRINTS, pitney, PitneyError } from "./pitney.js";
import { practiceLabelPdf } from "./practice-pdf.js";
import type { LabelRow } from "./store.js";

/** A saved row may hold 2 MB on D1, so a larger PDF (none is, so far) is fetched again each time. */
const MAX_KEPT_BYTES = 1_000_000;
type Pdf = Uint8Array<ArrayBuffer>;

const answer = (status: number, type: string, body: NonNullable<PluginResponse["body"]>, extra: Record<string, string> = {}) => pluginResponse({
  status, body, headers: { "content-type": type, "cache-control": "private, no-store", "x-content-type-options": "nosniff", ...extra },
});

/** Why there is no PDF, in words for the tab Print label opened. */
class NoPdf extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
const NOT_READY = new NoPdf(503, "Pitney Bowes has not handed over this label's PDF yet. Nothing was bought again. Try again in a minute.");
const EXPIRED = new NoPdf(410, "Pitney Bowes can no longer print this label. Open the order in Shipments and check its status. If the parcel has not been mailed, you can cancel this label and buy another.");

/**
 * The public `label` route: one label's PDF for whoever holds the five-minute link an Editor or
 * Administrator was shown. It never buys postage.
 */
export async function printLabel(route: SandboxedRouteContext, host: PluginContext): Promise<PluginResponse> {
  const { ctx } = budgeted(host);
  try {
    const token = await readPrintToken(ctx.settings, (route.input as { token?: unknown } | null)?.token);
    if (token === "invalid") throw new NoPdf(404, "This is not a print link from Ship.");
    if (token === "expired") throw new NoPdf(410, "This print link has expired. Open the order in Shipments for a new one.");
    const pdf = await labelPdf(ctx, token.labelId);
    return answer(200, "application/pdf", { kind: "bytes", value: pdf }, { "content-disposition": `inline; filename="${token.labelId}.pdf"` });
  } catch (error) {
    if (!(error instanceof NoPdf)) ctx.log.error("Label not printed", { message: errorText(error) });
    const { status, message } = error instanceof NoPdf ? error : NOT_READY;
    return answer(status, "text/plain; charset=utf-8", { kind: "text", value: message });
  }
}

async function labelPdf(ctx: PluginContext, labelId: string): Promise<Pdf> {
  const labels = ctx.storage.labels as StorageCollection<LabelRow>;
  const pdfs = ctx.storage.pdfs as StorageCollection<{ base64: string }>;

  /** Read again after every wait: a cancel that started meanwhile must stop the PDF. */
  async function printable(): Promise<LabelRow> {
    const row = await labels.get(labelId);
    if (row?.status === "cancelled") throw new NoPdf(409, "This label was cancelled. Do not mail with it.");
    if (row?.status === "cancel_pending") throw new NoPdf(409, "This label's cancellation is not confirmed. Do not mail with it. Open the order in Shipments and press Check cancellation.");
    if (row?.status !== "bought") throw new NoPdf(404, "Ship has no such label.");
    return row;
  }
  async function keep(pdf: Pdf): Promise<Pdf> {
    await printable();
    if (pdf.byteLength <= MAX_KEPT_BYTES) {
      let binary = "";
      for (const byte of pdf) binary += String.fromCharCode(byte);
      // Only a convenience: the PDF is served whether or not a copy was kept.
      await pdfs.compareAndSet(labelId, null, { base64: btoa(binary) }).catch(() => null);
    }
    return pdf;
  }

  const row = await printable();
  if (row.practiceLines) return practiceLabelPdf(row.practiceLines);
  const kept = await pdfs.get(labelId);
  if (kept) return Uint8Array.from(atob(kept.base64), char => char.charCodeAt(0));
  const saved = await readPitneyKeys(ctx.settings);
  const mode = saved.state === "saved" ? saved.keys.mode : "sandbox";
  if (row.pdfUrl && Date.now() < row.pdfExpiresAt) {
    return keep(await downloadPdf(ctx, mode, row.pdfUrl).catch(() => { throw NOT_READY; }));
  }

  if (saved.state !== "saved" || row.account !== `${mode}:${saved.keys.shipperId}`) throw new NoPdf(503, "Save the Pitney Bowes account that bought this label in Shipping settings again to print it.");
  const api = pitney(ctx, saved.keys);
  // A sign-in that fails must not use up one of the three reprints.
  await api.signIn().catch(() => { throw NOT_READY; });
  if (row.reprints >= MAX_PDF_REPRINTS) throw EXPIRED;
  // Counted before it is asked for, and only by whoever moved the count: two tabs never spend it twice.
  const askedAt = Date.now();
  const reserved = row.reprints + 1;
  if (!(await labels.updateIf(labelId, { where: { status: "bought", reprints: row.reprints }, set: { reprints: reserved } })).applied) throw NOT_READY;
  let reprinted = false;
  try {
    const found = await api.reprint(row.shipmentId!);
    reprinted = true;
    if ("bytes" in found) return await keep(found.bytes);
    // The new link is saved first, so a failed download tries it again instead of spending another reprint.
    await labels.updateIf(labelId, { where: { status: "bought" }, set: { pdfUrl: found.url, pdfExpiresAt: askedAt + LABEL_PDF_WINDOW_MS } });
    return await keep(await downloadPdf(ctx, mode, found.url));
  } catch (error) {
    if (!(error instanceof PitneyError)) throw error;
    if (!reprinted && error.kind === "not_started") {
      // Pitney Bowes rejected our token (401) or OAuth failed before processing the reprint: restore the attempt.
      await labels.updateIf(labelId, { where: { status: "bought", reprints: reserved }, set: { reprints: row.reprints } }).catch(() => null);
    } else if (!reprinted && error.kind === "refused") {
      await labels.updateIf(labelId, { where: { status: "bought" }, set: { reprints: MAX_PDF_REPRINTS } });
      throw EXPIRED;
    }
    throw NOT_READY;
  }
}
