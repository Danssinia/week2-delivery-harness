/** The refund desk behind `deliver`, on the fake world, for seam-1 tests. */
import { createDeliver, type DeliveryRecord } from "../src/deliver.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import type { WorldAccess } from "../src/order-flow.js";
import { createRefundDesk, type RefundDeskOptions } from "../src/refund-desk.js";
import { createTicketReader, type ReaderModel, type ReaderResult } from "../src/ticket-reader.js";
import { createWorldClient } from "../src/world-client.js";
import { APP_TOKEN, FakeWorld, type FakeOrder } from "./fake-world.js";

export const RUN = "run-A";
export const NOW = "2026-12-14T08:00:00-05:00";
const app: WorldAccess = { role: "app", mcpUrl: "https://world.example/mcp", token: APP_TOKEN };

export const E1_ORDER: FakeOrder = {
  order_id: "HT-10421",
  customer_id: "C-1",
  email: "ana@example.com",
  delivered_at: "2026-12-01",
  shipping_fee: 695,
  lines: [
    { line_id: "L1", name: "Ridge Rain Jacket", paid: 18000 },
    { line_id: "L2", name: "Merino Hiking Socks", paid: 2400 },
  ],
};

export interface SetupOptions {
  reader?: (text: string) => ReaderResult;
  /** Desk timing (answer margin, default deadline, 503 budget). */
  desk?: Pick<RefundDeskOptions, "answerMarginMs" | "defaultDeliveryMs" | "callBudgetMs">;
  /** A shared world (e.g. across a restart). */
  world?: FakeWorld;
  /** A memory file (e.g. across a restart). Default: in memory. */
  memoryPath?: string;
  retryPausesMs?: number[];
  /** Reader models (the default reader has none: keyword rules only). */
  models?: ReaderModel[];
}

export function setup(opts: SetupOptions = {}) {
  const world = opts.world ?? new FakeWorld();
  const memory = openMemory(opts.memoryPath ?? ":memory:");
  const log = memoryLogger();
  const client = createWorldClient({ access: app, connect: world.connect, logger: log.logger, retryPausesMs: opts.retryPausesMs ?? [1] });
  const reader = opts.reader
    ? { read: async (r: { text: string }) => opts.reader!(r.text) }
    : createTicketReader({ models: opts.models ?? [], memory, logger: log.logger, sleep: async () => {} });
  const handlers = createRefundDesk({ memory, logger: log.logger, reader, client: () => client, ...opts.desk });
  const deliver = createDeliver({ memory, logger: log.logger, handlers });
  let n = 0;
  const send = async (ticketId: string, orderId: string | undefined, over: Record<string, unknown> = {}, deadlineWallMs?: number) =>
    deliver(
      {
        product_id: "ord-1",
        request_id: `req-${++n}`,
        kind: "ticket.created",
        virtual_now: NOW,
        payload: orderId ? { ticket_id: ticketId, order_id: orderId } : { ticket_id: ticketId },
        ...over,
      },
      { runId: RUN, ...(deadlineWallMs !== undefined ? { deadlineWallMs } : {}) },
    );
  const ticket = (id: string, text: string, order: FakeOrder | undefined, email?: string) => {
    world.halden.tickets[id] = { text, email: email ?? order?.email };
    if (order && !world.halden.orders.some((o) => o.order_id === order.order_id)) world.halden.orders.push(order);
  };
  const deliveries = () => log.deliveries as unknown as DeliveryRecord[];
  return { world, memory, log, send, ticket, deliveries, h: world.halden, desk: handlers, deliver };
}


/** E2: a two-person tent, $420, delivered Nov 28 (day 16 on Dec 14). */
export const E2_ORDER: FakeOrder = {
  order_id: "HT-10388",
  customer_id: "C-2",
  email: "lee@example.com",
  delivered_at: "2026-11-28",
  shipping_fee: 0,
  lines: [{ line_id: "L1", name: "Two-Person Tent", paid: 42000 }],
};
