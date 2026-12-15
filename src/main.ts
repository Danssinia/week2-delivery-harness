/**
 * Starts the harness: reads the environment, connects out to the relay, and runs the loop
 * until Ctrl+C. Refuses to start without SIMHOURS_RELAY_KEY.
 */
import { ConfigError, loadConfig } from "./config.js";
import { createFrontDoor } from "./front-door.js";
import { fileLogger } from "./log.js";
import { connectRelay, ReconnectingRelay } from "./relay.js";
import { createItemHandler, RelayLoop } from "./relay-loop.js";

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
  const relay = new ReconnectingRelay(
    () => connectRelay(config.relayUrl, config.relayKey),
    (event, detail) => logger.event(event, { url: config.relayUrl.href, ...detail }),
  );
  const loop = new RelayLoop({ relay, logger, handle: createItemHandler(createFrontDoor()) });
  loop.start();

  let stopping = false;
  const shutdown = async () => {
    if (stopping) process.exit(1); // second Ctrl+C: leave now
    stopping = true;
    logger.event("shutting_down");
    await Promise.race([loop.stop(), new Promise((r) => setTimeout(r, 30_000))]);
    await relay.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main();
