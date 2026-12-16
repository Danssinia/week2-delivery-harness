/**
 * The front door: the tools Sim Hours calls on the harness (Factory contract v1).
 *
 * `describe` is answered here. `submit_order` and `order_status` come from the order flow
 * (src/order-flow.ts), `deliver` from src/deliver.ts. An unknown tool gets an `error` reply.
 */
import pkg from "../package.json" with { type: "json" };
import { readerSettings } from "./config.js";

export type ToolResult = { output: Record<string, unknown> } | { error: { code: string; message?: string } };

export interface DescribeOutput {
  contract_version: "1";
  name: string;
  version: string;
  models: string[];
  [key: string]: unknown;
}

/**
 * Guide: describe → contract_version ("1"), name, version (repo_url, harnesses, models).
 * `models` lists the ticket reader's free models in the order tried: NVIDIA, then Gemini (config.ts).
 */
export function describe(models: string[] = readerSettings().models): DescribeOutput {
  return {
    contract_version: "1",
    name: pkg.name,
    version: pkg.version,
    models,
  };
}

/** What a tool knows about the inbox item that carried the call. */
export interface CallContext {
  messageId?: string;
  /** The Sim Hours run of the inbox item (its top-level run_id). Repeats are detected per run. */
  runId?: string;
  /** When the answer is due (epoch ms), if the item says. */
  deadlineWallMs?: number;
}

export type ToolHandler = (args: Record<string, unknown>, ctx: CallContext) => Promise<Record<string, unknown>>;

/** Thrown by a tool to answer with an `error` reply ({"code": "..."}) instead of an output. */
export class ToolError extends Error {
  constructor(
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

export function createFrontDoor(extraTools: Record<string, ToolHandler> = {}) {
  const tools: Record<string, ToolHandler> = {
    describe: async () => describe(),
    ...extraTools,
  };

  return {
    async call(tool: string | undefined, args: Record<string, unknown>, ctx: CallContext = {}): Promise<ToolResult> {
      const handler = tool && Object.hasOwn(tools, tool) ? tools[tool] : undefined;
      if (!handler) {
        return { error: { code: "unknown_tool", message: `No tool named ${JSON.stringify(tool ?? null)}` } };
      }
      try {
        return { output: await handler(args, ctx) };
      } catch (err) {
        if (err instanceof ToolError) return { error: { code: err.code, message: err.message } };
        throw err;
      }
    },
  };
}

export type FrontDoor = ReturnType<typeof createFrontDoor>;
