/**
 * Starts the harness (Friday wiring, plan piece 8): reads the environment (and `.env` when present),
 * connects out to the relay, and runs the loop until Ctrl+C.
 *
 *   submit_order (new product) → src/factory-job.ts: samples → discovery → mold → product repo (App)
 *     → examine → stage loop (Claude Code, Sonnet) → gate → v1.0.0 or the fallback → mark_build_complete
 *   submit_order (change) → src/change-pipeline.ts → v1.1.0 beside v1.0.0 → switch → report_change_live
 *   deliver / webhooks → the live version's process (src/runtime/), which asks the harness for every
 *     world call, model call and money move (kill switch, budget, exactly once, ledger).
 *
 * Refuses to start without SIMHOURS_RELAY_KEY, SIMHOURS_URL or the GitHub App settings. No key is
 * ever printed: only the names of missing settings.
 */
import { existsSync } from "node:fs";
import { claudeCodeBuilder } from "./builder.js";
import { assertOutsideWorkdir, defaultHoldoutDir } from "./checks.js";
import { ConfigError, loadConfig, readerSettings, routerSettings } from "./config.js";
import { createDeliver } from "./deliver.js";
import { createFactoryJob } from "./factory-job.js";
import { createFrontDoor } from "./front-door.js";
import { gitHubAppFrom, githubSettings } from "./github-app.js";
import { createLedger } from "./ledger.js";
import { fileLogger } from "./log.js";
import { openMemory } from "./memory.js";
import { createModelGuard } from "./model-guard.js";
import { createOrderFlow, type OrderFlow } from "./order-flow.js";
import { createProductRepos, defaultWorkdir } from "./product-repo.js";
import { examinerModelsFrom, readerModelsFrom } from "./reader-models.js";
import { ACTIVE_RUN_RECONNECT_CAP_MS, connectRelay, RECONNECT_BACKOFF_MS, RECONNECT_STABLE_MS, ReconnectingRelay } from "./relay.js";
import { RunActivity } from "./run-activity.js";
import { createItemHandler, RelayLoop, rememberReplies } from "./relay-loop.js";
import { ChannelBook, createHarnessOps } from "./runtime/harness-ops.js";
import { createRuntimeHandlers } from "./runtime/runtime-handlers.js";
import { createVersionManager } from "./runtime/versions.js";
import { createWebhookHandler } from "./webhook.js";
import { connectWorld } from "./world-client.js";

function refuse(message: string): never {
  console.error(`Refusing to start: ${message}`);
  process.exit(1);
}

async function main() {
  if (existsSync(".env")) process.loadEnvFile(".env");
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) refuse(err.message);
    throw err;
  }
  const gs = githubSettings();
  if ("missing" in gs) refuse(`the GitHub App settings are missing: ${gs.missing.join(", ")} (see .env)`);
  if (!existsSync(gs.privateKeyPath)) refuse("GITHUB_APP_PRIVATE_KEY_PATH does not point to a file");

  const logger = fileLogger(config.logDir);
  const memory = openMemory(config.dbPath);
  const router = routerSettings();
  const ledger = createLedger(router.ledgerDir);
  const guard = createModelGuard({ memory, budgetUsd: router.runBudgetUsd });
  const rs = readerSettings();
  const routing = { ledger, guard, router };
  const models = {
    product: readerModelsFrom(rs, routing, { purpose: "product_read" }),
    discovery: readerModelsFrom(rs, routing, { purpose: "discovery", maxTokens: 4_096 }),
    analyse: readerModelsFrom(rs, routing, { purpose: "analyse", maxTokens: 4_096 }),
    change: readerModelsFrom(rs, routing, { purpose: "change", maxTokens: 4_096 }),
    examiner: examinerModelsFrom(rs, routing),
  };

  const workdir = defaultWorkdir();
  const holdoutDir = defaultHoldoutDir();
  assertOutsideWorkdir(holdoutDir, workdir);
  const repos = createProductRepos({ gh: gitHubAppFrom(gs, { retry: { onRetry: (r) => logger.event("github_retry", r) } }), memory, logger, workdir });

  // The live app: version processes that ask the harness for everything outside their own logic.
  let orders: OrderFlow | undefined;
  const activity = new RunActivity();
  const channels = new ChannelBook();
  const ops = createHarnessOps({ memory, logger, guard, channels, models: models.product, client: (runId, productId) => orders?.appClient(productId, runId ?? undefined) });
  const manager = createVersionManager({ ops, logger, memory });
  const handlers = createRuntimeHandlers(manager);

  const job = createFactoryJob({
    memory,
    logger,
    ledger,
    connect: connectWorld,
    repos,
    manager,
    builder: claudeCodeBuilder(),
    channels,
    models,
    conversationsDir: config.conversationsDir,
    holdoutDir,
    recordsPath: "releases/records.jsonl",
    gatesDir: "gates",
    claimsPath: "CLAIMS.md",
  });
  orders = createOrderFlow({ memory, logger, buildJob: job, connect: connectWorld, onOrder: (o) => activity.order(o) });

  logger.event("harness_started", {
    mode: "factory (Friday)",
    github_org: gs.org,
    workdir,
    holdouts: holdoutDir,
    ledger_dir: router.ledgerDir,
    run_budget_usd: router.runBudgetUsd,
    builder: "claude-code (sonnet, restricted)",
    examiner: models.examiner.map((m) => m.name),
    openrouter: router.openrouter ? router.openrouter.model : `off: ${router.openrouterOff}`,
  });

  const deliver = createDeliver({ memory, logger, handlers });
  const webhook = createWebhookHandler({ memory, logger, desk: handlers });
  const relay = new ReconnectingRelay(
    () => connectRelay(config.relayUrl, config.relayKey),
    (event, detail) => {
      logger.event(event, { url: config.relayUrl.href, ...detail });
      // Every relay reconnect is a retry in the ledger (ledger/_harness/retries.jsonl).
      if (event === "relay_connect_failed" || event === "relay_dropped") {
        ledger.retry({ run_id: null, product_id: null, kind: "relay_reconnect", what: "relay", attempt: 0, wait_ms: Number(detail?.next_wait_ms ?? detail?.reconnect_in_ms ?? 0), error: String(detail?.error ?? ""), outcome: "retrying" });
      }
    },
    RECONNECT_BACKOFF_MS,
    RECONNECT_STABLE_MS,
    Date.now,
    () => (activity.active() ? ACTIVE_RUN_RECONNECT_CAP_MS : undefined),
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
    await Promise.race([loop.stop().then(() => webhook.idle()), new Promise((r) => setTimeout(r, 30_000))]);
    await manager.stopAll();
    await relay.close();
    memory.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main();
