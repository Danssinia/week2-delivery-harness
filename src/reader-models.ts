/**
 * The ticket reader's real models, in the order tried (after the keyword rules): NVIDIA's two
 * Nemotron models, then OpenRouter (paid, only when its key, model and prices are set), then
 * Gemini's first model and its fallback. A backend whose key is not set is left out.
 *
 * With `routing`, every model goes through the model router (src/model-router.ts): ledger line per
 * call, kill switch, and the run's budget for OpenRouter.
 */
import type { ReaderSettings, RouterSettings } from "./config.js";
import { geminiModel } from "./gemini.js";
import type { Ledger } from "./ledger.js";
import type { ModelGuard } from "./model-guard.js";
import { routed } from "./model-router.js";
import { nvidiaModel } from "./nvidia.js";
import { openRouterModel } from "./openrouter.js";
import type { ReaderModel } from "./ticket-reader.js";

export interface Routing {
  ledger: Ledger;
  guard: ModelGuard;
  router: RouterSettings;
  fetch?: typeof fetch;
}

/**
 * `opts.purpose` names the calls in the ledger (DEFAULT "reader"); `opts.maxTokens` lets a longer
 * job (discovery's mold) have longer answers than a ticket reading.
 */
export function readerModelsFrom(settings: ReaderSettings, routing?: Routing, opts: { purpose?: string; maxTokens?: number } = {}): ReaderModel[] {
  const models: ReaderModel[] = [];
  const purpose = opts.purpose ?? "reader";
  const free = (m: ReaderModel) => (routing ? routed(m, { purpose, ledger: routing.ledger, guard: routing.guard }) : m);

  const nvidiaKey = settings.nvidiaApiKey;
  if (nvidiaKey) {
    for (const model of settings.nvidiaModels) models.push(free(nvidiaModel({ apiKey: nvidiaKey, model, thinkingOff: settings.nvidiaThinkingOff, maxTokens: opts.maxTokens })));
  }
  // OpenRouter is paid: only ever used through the router (budget + kill switch), never bare.
  const or = routing?.router.openrouter;
  if (routing && or) {
    const maxTokens = Math.max(or.maxTokens, opts.maxTokens ?? 0);
    const m = openRouterModel({ apiKey: or.apiKey, model: or.model, maxTokens, fetch: routing.fetch });
    models.push(routed(m, { purpose, ledger: routing.ledger, guard: routing.guard, price: or.price, maxOutTokens: maxTokens, weeklyCapUsd: or.weeklyCapUsd }));
  }
  const geminiKey = settings.apiKey;
  if (geminiKey) {
    for (const model of settings.geminiModels) models.push(free(geminiModel({ apiKey: geminiKey, model, thinkingLevel: settings.thinkingLevel })));
  }
  return models;
}

/**
 * The examiner's models: OpenRouter first when it is set (plan decision: a strong model from a
 * different family than the builder, picked when the key arrives), then NVIDIA, then Gemini. All
 * routed, with purpose "examine" and room for long answers.
 */
export function examinerModelsFrom(settings: ReaderSettings, routing: Routing, maxTokens = 8_192): ReaderModel[] {
  const all = readerModelsFrom(settings, routing, { purpose: "examine", maxTokens });
  return [...all.filter((m) => m.provider === "openrouter"), ...all.filter((m) => m.provider !== "openrouter")];
}
