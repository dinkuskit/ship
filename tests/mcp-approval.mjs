import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { SITE } from "./ship-host.mjs";

// Stand-in for the independent signer. No signing implementation or private key ships with the plugin.
export function signer() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" });
  return {
    key: "04" + [x, y].map(n => Buffer.from(n, "base64url").toString("hex")).join(""),
    approve(proposal, actor, overrides = {}) {
      const now = Math.floor(Date.now() / 1000);
      const input = { ...proposal, issuedAt: now, expires: now + 120, idempotencyKey: "ab".repeat(16), ...overrides };
      const { orderId, version, expectedRevision, carrier, service, currency, priceCents, boxId, weightOz, shipmentHash, issuedAt, expires, idempotencyKey } = input;
      const message = ["ship_buy_label", SITE, actor, orderId, version, expectedRevision, carrier, service, currency, priceCents,
        boxId, weightOz, shipmentHash, issuedAt, expires, idempotencyKey];
      const approval = sign("sha256", Buffer.from(JSON.stringify(message)), { key: privateKey, dsaEncoding: "ieee-p1363" });
      return { ...input, approval: approval.toString("hex") };
    },
  };
}

export function shipmentHash({ originHash, destination, lengthIn, widthIn, heightIn }) {
  const { name, company, lines, city, state, zip, country } = destination;
  return createHash("sha256").update(JSON.stringify([originHash, [name, company, lines, city, state, zip, country], lengthIn, widthIn, heightIn])).digest("hex");
}
