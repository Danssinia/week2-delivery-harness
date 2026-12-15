/**
 * The front door: the tools Sim Hours calls on the harness (Factory contract v1).
 *
 * Ticket 01 answers `describe` only. `submit_order`, `order_status` and `deliver` come in
 * tickets 03 and 04; until then they, like any unknown tool, get an `error` reply.
 */
import pkg from "../package.json" with { type: "json" };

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
 * DEFAULT: `models` is empty until the ticket reader's free model is chosen (ticket 12).
 */
export function describe(): DescribeOutput {
  return {
    contract_version: "1",
    name: pkg.name,
    version: pkg.version,
    models: [],
  };
}

export type ToolHandler = (args: Record<string, unknown>) => Promise<Record<string, unknown>>;

export function createFrontDoor(extraTools: Record<string, ToolHandler> = {}) {
  const tools: Record<string, ToolHandler> = {
    describe: async () => describe(),
    ...extraTools,
  };

  return {
    async call(tool: string | undefined, args: Record<string, unknown>): Promise<ToolResult> {
      const handler = tool ? tools[tool] : undefined;
      if (!handler) {
        return { error: { code: "unknown_tool", message: `No tool named ${JSON.stringify(tool ?? null)}` } };
      }
      return { output: await handler(args) };
    },
  };
}

export type FrontDoor = ReturnType<typeof createFrontDoor>;
