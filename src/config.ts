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

/**
 * Ticket reader settings (ticket 12). Read separately from `loadConfig` so `describe` and the
 * one-off reader script can use them without the relay key.
 *
 * Order: NVIDIA (if its key is set, short budget) → keyword rules → Gemini (if its key is set) → a
 * person. See docs/notes/reader-routing.md.
 *
 * - NVIDIA_API_KEY (optional): our own build.nvidia.com key. Never written to a file or log.
 * - HARNESS_NVIDIA_MODEL (optional): DEFAULT `nvidia/nemotron-3.5-lightning-30b-a3b`, listed by
 *   NVIDIA's GET /v1/models (Dec 2026; `nemotron-3-nano-30b-a3b` answered HTTP 410, end of life).
 * - HARNESS_NVIDIA_FALLBACK_MODEL (optional): DEFAULT `nvidia/nemotron-3.5-bolt-e4b`, tried before
 *   Gemini; `none` turns it off.
 * - HARNESS_NVIDIA_THINKING (optional): `off` (DEFAULT) or `on`.
 * - HARNESS_NVIDIA_BUDGET_MS (optional, default 25000; 10000 before ticket 17, raised so a busy NVIDIA
 *   gets longer waits): NVIDIA's whole share of a reading, so a
 *   slow NVIDIA falls back to the rules quickly.
 * - HARNESS_NVIDIA_ATTEMPT_MS (optional, default 12000; was 5000): the most time one NVIDIA call may take.
 * - GEMINI_API_KEY (needed to read tickets): our own free-tier key. Never written to a file or log.
 *   Without it, every ticket goes to a person.
 * - HARNESS_READER_MODEL (optional): the model name. DEFAULT `gemini-3.8-flash`, the latest stable
 *   Flash model on the Gemini API free tier (Google's models and pricing pages, Dec 2026).
 * - HARNESS_READER_FALLBACK_MODEL (optional): tried when the first model is unavailable, overloaded
 *   or slow. DEFAULT `gemini-3.7-flash`; `none` turns it off.
 * - HARNESS_READER_THINKING (optional): Gemini's thinkingLevel. DEFAULT `low`, the lowest level
 *   gemini-3.8-flash accepts (Google's thinking page: `minimal` "Not supported on … gemini-3.8-flash").
 * - HARNESS_READER_BUDGET_MS (optional, default 90000): the most time one reading may take, all
 *   retries included. The reader also always stops 15 s before the delivery deadline.
 * - HARNESS_READER_ATTEMPT_MS (optional, default 30000): the most time one model call may take.
 */
export const DEFAULT_READER_MODEL = "gemini-3.8-flash";
export const DEFAULT_READER_FALLBACK_MODEL = "gemini-3.7-flash";
export const DEFAULT_NVIDIA_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b";
export const DEFAULT_NVIDIA_FALLBACK_MODEL = "nvidia/nemotron-3.5-bolt-e4b";

export interface ReaderSettings {
  /** The Gemini key. */
  apiKey?: string;
  nvidiaApiKey?: string;
  /** NVIDIA's first model name. */
  nvidiaModel: string;
  /** NVIDIA's first model, then its fallback (if any). */
  nvidiaModels: string[];
  nvidiaThinkingOff: boolean;
  nvidiaBudgetMs: number;
  nvidiaAttemptTimeoutMs: number;
  /** Every model name in the order tried: NVIDIA's two, then Gemini's two. */
  models: string[];
  /** Gemini's first model, then its fallback (if any). */
  geminiModels: string[];
  /** Gemini's first model name. */
  model: string;
  thinkingLevel: string;
  budgetMs: number;
  attemptTimeoutMs: number;
}

export function readerSettings(env: NodeJS.ProcessEnv = process.env): ReaderSettings {
  const ms = (v: string | undefined, dflt: number) => {
    const n = Number(v);
    return v && Number.isFinite(n) && n > 0 ? n : dflt;
  };
  const model = env.HARNESS_READER_MODEL?.trim() || DEFAULT_READER_MODEL;
  const fb = env.HARNESS_READER_FALLBACK_MODEL?.trim() || DEFAULT_READER_FALLBACK_MODEL;
  const withFallback = (first: string, second: string) => (second.toLowerCase() === "none" || second === first ? [first] : [first, second]);
  const geminiModels = withFallback(model, fb);
  const nvidiaModel = env.HARNESS_NVIDIA_MODEL?.trim() || DEFAULT_NVIDIA_MODEL;
  const nvidiaModels = withFallback(nvidiaModel, env.HARNESS_NVIDIA_FALLBACK_MODEL?.trim() || DEFAULT_NVIDIA_FALLBACK_MODEL);
  return {
    apiKey: env.GEMINI_API_KEY?.trim() || undefined,
    nvidiaApiKey: env.NVIDIA_API_KEY?.trim() || undefined,
    nvidiaModel,
    nvidiaModels,
    nvidiaBudgetMs: ms(env.HARNESS_NVIDIA_BUDGET_MS, 25_000),
    nvidiaAttemptTimeoutMs: ms(env.HARNESS_NVIDIA_ATTEMPT_MS, 12_000),
    nvidiaThinkingOff: (env.HARNESS_NVIDIA_THINKING?.trim().toLowerCase() || "off") !== "on",
    models: [...nvidiaModels, ...geminiModels],
    geminiModels,
    model,
    thinkingLevel: env.HARNESS_READER_THINKING?.trim() || "low",
    budgetMs: ms(env.HARNESS_READER_BUDGET_MS, 90_000),
    attemptTimeoutMs: ms(env.HARNESS_READER_ATTEMPT_MS, 30_000),
  };
}

/**
 * Model router settings (plan piece 1): the ledger, the budget per run and the paid model.
 *
 * - HARNESS_LEDGER_DIR (optional, default `ledger`): where the ledger's JSONL files go. Committed.
 * - HARNESS_RUN_BUDGET_USD (optional, default 1.00): the most a run may spend on paid model calls.
 *   DEFAULT: $1.00 of the $3 OpenRouter credit, so three runs fit.
 * - OPENROUTER_API_KEY (optional): our own key. Never written to a file or log.
 * - HARNESS_OPENROUTER_MODEL (optional, no default): chosen from OpenRouter's live model list when
 *   the key arrives (plan decision 3).
 * - HARNESS_OPENROUTER_PRICE_IN_PER_M / HARNESS_OPENROUTER_PRICE_OUT_PER_M: the model's prices in
 *   dollars per million tokens. Required: without a price the budget cannot be checked before a
 *   call, so OpenRouter stays off.
 * - HARNESS_OPENROUTER_MAX_TOKENS (optional, default 1024): the most tokens one answer may use.
 */
export interface RouterSettings {
  ledgerDir: string;
  runBudgetUsd: number;
  openrouter?: { apiKey: string; model: string; price: { inPerM: number; outPerM: number }; maxTokens: number };
  /** Why OpenRouter is off, when it is (for the start-up log). */
  openrouterOff?: string;
}

export function routerSettings(env: NodeJS.ProcessEnv = process.env): RouterSettings {
  const num = (v: string | undefined) => {
    const n = Number(v);
    return v !== undefined && v.trim() !== "" && Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  const ledgerDir = env.HARNESS_LEDGER_DIR?.trim() || "ledger";
  const runBudgetUsd = num(env.HARNESS_RUN_BUDGET_USD) ?? 1.0;
  const apiKey = env.OPENROUTER_API_KEY?.trim();
  const model = env.HARNESS_OPENROUTER_MODEL?.trim();
  const inPerM = num(env.HARNESS_OPENROUTER_PRICE_IN_PER_M);
  const outPerM = num(env.HARNESS_OPENROUTER_PRICE_OUT_PER_M);
  const maxTokens = num(env.HARNESS_OPENROUTER_MAX_TOKENS) || 1024;
  if (!apiKey) return { ledgerDir, runBudgetUsd, openrouterOff: "OPENROUTER_API_KEY is not set" };
  if (!model) return { ledgerDir, runBudgetUsd, openrouterOff: "HARNESS_OPENROUTER_MODEL is not set" };
  if (inPerM === undefined || outPerM === undefined) {
    return { ledgerDir, runBudgetUsd, openrouterOff: "HARNESS_OPENROUTER_PRICE_IN_PER_M / _OUT_PER_M are not set (no unmetered spending)" };
  }
  return { ledgerDir, runBudgetUsd, openrouter: { apiKey, model, price: { inPerM, outPerM }, maxTokens } };
}
