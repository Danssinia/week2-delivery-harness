/** Kind handlers for tests of the delivery plumbing: no world calls. */
import type { DeliveryHandlers } from "../src/deliver.js";

export const stubHandlers: DeliveryHandlers = {
  async ticketCreated(d) {
    const ticket = typeof d.payload.ticket_id === "string" ? ` ${d.payload.ticket_id}` : "";
    return { status: "deferred", summary: `Ticket${ticket} not decided (test stub).` };
  },
  async schedule(name) {
    return { status: "handled", summary: `Scheduled job "${name}" noted; no action taken.` };
  },
};
