/**
 * The ticket reader's real models, in the order tried (after the keyword rules): NVIDIA's
 * Nemotron, then Gemini's first model and its fallback. A backend whose key is not set is left out.
 */
import type { ReaderSettings } from "./config.js";
import { geminiModel } from "./gemini.js";
import { nvidiaModel } from "./nvidia.js";
import type { ReaderModel } from "./ticket-reader.js";

export function readerModelsFrom(settings: ReaderSettings): ReaderModel[] {
  const models: ReaderModel[] = [];
  if (settings.nvidiaApiKey) {
    models.push(nvidiaModel({ apiKey: settings.nvidiaApiKey, model: settings.nvidiaModel, thinkingOff: settings.nvidiaThinkingOff }));
  }
  const geminiKey = settings.apiKey;
  if (geminiKey) {
    for (const model of settings.geminiModels) models.push(geminiModel({ apiKey: geminiKey, model, thinkingLevel: settings.thinkingLevel }));
  }
  return models;
}
