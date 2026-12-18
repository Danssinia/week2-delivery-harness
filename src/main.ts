/**
 * Starts the harness: reads the environment, connects out to the relay, and runs the loop
 * until Ctrl+C. Refuses to start without SIMHOURS_RELAY_KEY.
 */
import { ConfigError, loadConfig } from "./config.js";
import { createBuildJob } from "./build-job.js";
import { createDeliver } from "./deliver.js";
import { createDiscovery } from "./discovery.js";
import { createFrontDoor } from "./front-door.js";
import { fileLogger } from "./log.js";
import { openMemory } from "./memory.js";
import { createOrderFlow } from "./order-flow.js";
import { readerSettings, routerSettings } from "./config.js";
import { createLedger } from "./ledger.js";
import { createModelGuard } from "./model-guard.js";
import { readerModelsFrom } from "./reader-models.js";
import { createRefundDesk } from "./refund-desk.js";
import { createTicketReader } from "./ticket-reader.js";
import { createWebhookHandler } from "./webhook.js";
import { connectWorld } from "./world-client.js";
import { connectRelay, ReconnectingRelay } from "./relay.js";
import { createItemHandler, RelayLoop, rememberReplies } from "./relay-loop.js";

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`Refusing to start: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }

  const logger = fileLogger(config.logDir);
  const memory = openMemory(config.dbPath);
  logger.event("memory_opened", { path: config.dbPath });
  const discover = createDiscovery({ memory, logger, conversationsDir: config.conversationsDir });
  const buildJob = createBuildJob({ memory, logger, connect: connectWorld, discover });
  const orders = createOrderFlow({ memory, logger, buildJob, connect: connectWorld });
  const rs = readerSettings();
  const router = routerSettings();
  const ledger = createLedger(router.ledgerDir);
  const guard = createModelGuard({ memory, budgetUsd: router.runBudgetUsd });
  logger.event("model_router", {
    ledger_dir: router.ledgerDir,
    run_budget_usd: router.runBudgetUsd,
    openrouter: router.openrouter ? router.openrouter.model : `off: ${router.openrouterOff}`,
  });
  const reader = createTicketReader({
    models: readerModelsFrom(rs, { ledger, guard, router }),
    memory,
    logger,
    budgetMs: rs.budgetMs,
    attemptTimeoutMs: rs.attemptTimeoutMs,
    nvidiaBudgetMs: rs.nvidiaBudgetMs,
    nvidiaAttemptTimeoutMs: rs.nvidiaAttemptTimeoutMs,
  });
  // The refund desk gets the app-token client for the delivery's run and product, never the factory one.
  const handlers = createRefundDesk({ memory, logger, reader, client: (runId, productId) => orders.appClient(productId, runId) });
  const deliver = createDeliver({ memory, logger, handlers });
  const webhook = createWebhookHandler({ memory, logger, desk: handlers });
  const relay = new ReconnectingRelay(
    () => connectRelay(config.relayUrl, config.relayKey),
    (event, detail) => logger.event(event, { url: config.relayUrl.href, ...detail }),
  );
  const loop = new RelayLoop({
    relay,
    logger,
    handle: rememberReplies(createItemHandler(createFrontDoor({ ...orders.tools, deliver }), logger, webhook), memory, logger),
  });
  loop.start();

  let stopping = false;
  const shutdown = async () => {
    if (stopping) process.exit(1); // second Ctrl+C: leave now
    stopping = true;
    logger.event("shutting_down");
    await Promise.race([loop.stop().then(() => Promise.all([webhook.idle(), handlers.idle()])), new Promise((r) => setTimeout(r, 30_000))]);
    await relay.close();
    memory.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main();
