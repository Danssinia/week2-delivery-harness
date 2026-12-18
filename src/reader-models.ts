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

export function readerModelsFrom(settings: ReaderSettings, routing?: Routing): ReaderModel[] {
  const models: ReaderModel[] = [];
  const free = (m: ReaderModel) => (routing ? routed(m, { purpose: "reader", ledger: routing.ledger, guard: routing.guard }) : m);

  const nvidiaKey = settings.nvidiaApiKey;
  if (nvidiaKey) {
    for (const model of settings.nvidiaModels) models.push(free(nvidiaModel({ apiKey: nvidiaKey, model, thinkingOff: settings.nvidiaThinkingOff })));
  }
  // OpenRouter is paid: only ever used through the router (budget + kill switch), never bare.
  const or = routing?.router.openrouter;
  if (routing && or) {
    const m = openRouterModel({ apiKey: or.apiKey, model: or.model, maxTokens: or.maxTokens, fetch: routing.fetch });
    models.push(routed(m, { purpose: "reader", ledger: routing.ledger, guard: routing.guard, price: or.price, maxOutTokens: or.maxTokens }));
  }
  const geminiKey = settings.apiKey;
  if (geminiKey) {
    for (const model of settings.geminiModels) models.push(free(geminiModel({ apiKey: geminiKey, model, thinkingLevel: settings.thinkingLevel })));
  }
  return models;
}
