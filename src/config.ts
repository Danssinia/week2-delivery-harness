/**
 * Settings read from the environment. Secrets are never read from or written to a file.
 *
 * - SIMHOURS_RELAY_KEY (required): the shown-once `swrelay.v1.…` key (guide: "save the
 *   shown-once swrelay.v1.… key in SIMHOURS_RELAY_KEY").
 * - SIMHOURS_URL (required): the Sim Hours host, e.g. https://<sim hours>. The relay is at
 *   `/api/mcp/relay` on it. DEFAULT: the guide names no variable for the host; this is ours.
 * - HARNESS_LOG_DIR (optional, default `logs`): where the raw item log is written.
 * - HARNESS_DB_PATH (optional, default `data/harness.sqlite`): the memory file. DEFAULT: our own
 *   name and place; `*.sqlite` is in .gitignore.
 * - HARNESS_CONVERSATIONS_DIR (optional, default `conversations`): the discovery Q&A logs and
 *   mold decisions (kept for Final 3's `conversations/`).
 */
export interface Config {
  relayKey: string;
  relayUrl: URL;
  logDir: string;
  dbPath: string;
  conversationsDir: string;
}

export class ConfigError extends Error {}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const relayKey = env.SIMHOURS_RELAY_KEY?.trim();
  if (!relayKey) {
    throw new ConfigError(
      "SIMHOURS_RELAY_KEY is not set. Export the relay key shown when you registered the Relay endpoint, then start again.",
    );
  }

  const host = env.SIMHOURS_URL?.trim();
  if (!host) {
    throw new ConfigError("SIMHOURS_URL is not set. Export the Sim Hours host, e.g. https://<sim hours>.");
  }
  let relayUrl: URL;
  try {
    relayUrl = new URL("/api/mcp/relay", host);
  } catch {
    throw new ConfigError(`SIMHOURS_URL is not a valid URL: ${host}`);
  }
  if (relayUrl.protocol !== "https:" && relayUrl.hostname !== "localhost" && relayUrl.hostname !== "127.0.0.1") {
    throw new ConfigError("SIMHOURS_URL must be https:// (the relay key is a bearer token).");
  }

  return {
    relayKey,
    relayUrl,
    logDir: env.HARNESS_LOG_DIR?.trim() || "logs",
    dbPath: env.HARNESS_DB_PATH?.trim() || "data/harness.sqlite",
    conversationsDir: env.HARNESS_CONVERSATIONS_DIR?.trim() || "conversations",
  };
}
