import type { SandboxedPlugin } from "emdash/plugin";
import { shippingAdmin } from "./admin.js";
import { shipMcp } from "./mcp-schema.js";
import { buyLabel, preparePreview, quoteRates, shipmentShow, shipmentsList } from "./mcp.js";
import { printLabel } from "./print.js";
import { syncOrders } from "./sync.js";

/**
 * DinkusKit Ship for the EmDash store admin: it prices, buys, prints, tracks and cancels USPS labels
 * with the store's own Pitney Bowes keys and contacts nobody else. Orders, labels and settings stay in
 * the store's EmDash database. A store that used hosted Ship (up to 0.5.0) still has its encrypted
 * `connection` setting; nothing here reads, needs or removes it.
 */
const plugin: SandboxedPlugin = {
  mcp: shipMcp,
  routes: {
    "shipments-list": shipmentsList,
    "shipment-show": shipmentShow,
    "quote-rates": quoteRates,
    "prepare-label-preview": preparePreview,
    "buy-label": buyLabel,
    // Editors and Administrators; lower roles do not see Shipping.
    admin: { public: false, permission: "content:edit_any", methods: ["POST"], handler: shippingAdmin },
    // The store's own code carries paid orders to Ship and bought labels back here; it refuses anyone signed in.
    sync: { public: false, permission: "plugins:manage", methods: ["POST"], handler: syncOrders },
    // Print label opens this in a new tab, where EmDash's admin sign-in is not passed on: the signed five-minute token is the authority.
    label: { public: true, methods: ["GET"], response: "raw", request: { body: "none" }, handler: printLabel },
  },
};

export default plugin;
