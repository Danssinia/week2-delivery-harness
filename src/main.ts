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
  const deliver = createDeliver({ memory, logger });
  const relay = new ReconnectingRelay(
    () => connectRelay(config.relayUrl, config.relayKey),
    (event, detail) => logger.event(event, { url: config.relayUrl.href, ...detail }),
  );
  const loop = new RelayLoop({
    relay,
    logger,
    handle: rememberReplies(createItemHandler(createFrontDoor({ ...orders.tools, deliver }), logger), memory, logger),
  });
  loop.start();

  let stopping = false;
  const shutdown = async () => {
    if (stopping) process.exit(1); // second Ctrl+C: leave now
    stopping = true;
    logger.event("shutting_down");
    await Promise.race([loop.stop(), new Promise((r) => setTimeout(r, 30_000))]);
    await relay.close();
    memory.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main();
