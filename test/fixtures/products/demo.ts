/** A test product for the runtime: what it does is chosen by payload.action. */
import type { Product, ProductContext } from "../../../src/runtime/product-api.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const codeOf = (e: unknown) => (e as { code?: string }).code ?? "error";

async function act(action: string, p: Record<string, unknown>, ctx: ProductContext): Promise<string> {
  switch (action) {
    case "echo":
      return `served by ${ctx.version}`;
    case "slow":
      await sleep(Number(p.ms ?? 300));
      return `slow done by ${ctx.version}`;
    case "refund":
      try {
        const r = await ctx.money("payments_refund", { amount: p.amount }, ctx.idempotencyKey(String(p.ticket), "refund"));
        return `refunded ${JSON.stringify(r)}`;
      } catch (e) {
        return `error:${codeOf(e)}`;
      }
    case "world_refund":
      try {
        await ctx.world("payments_refund", { amount: 1 }, "k1");
        return "called";
      } catch (e) {
        return `error:${codeOf(e)}`;
      }
    case "killed":
      return `killed=${await ctx.killed()}`;
    case "read": {
      const r = await ctx.read({ system: "read", user: String(p.text ?? ""), schema: { type: "object" } });
      return JSON.stringify(r);
    }
    case "state":
      if (p.put !== undefined) await ctx.state.put("k", p.put);
      return `state=${JSON.stringify(await ctx.state.get("k"))}`;
    case "env":
      return JSON.stringify(Object.keys(process.env));
    case "crash":
      process.exit(3);
    case "throw":
      throw new Error("boom");
    default:
      return "unknown action";
  }
}

export const product: Product = {
  handlers: {
    "ticket.created": async (d, ctx) => ({ status: "handled", summary: await act(String(d.payload.action ?? "echo"), d.payload, ctx) }),
    "schedule.*": async (d, ctx) => ({ status: "handled", summary: `${d.kind} done by ${ctx.version}` }),
  },
  webhooks: {
    "approval.decided": async (ev, ctx) => {
      const r = await ctx.money("payments_refund", { amount: ev.data.amount }, ctx.idempotencyKey(String(ev.data.approval_id), "refund"));
      return { outcome: "refunded", detail: JSON.stringify(r) };
    },
  },
};
