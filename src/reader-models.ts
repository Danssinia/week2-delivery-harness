/**
 * The ticket reader's real models, in the order tried (after the keyword rules): NVIDIA's two
 * Nemotron models, then Gemini's first model and its fallback. A backend whose key is not set is left out.
 */
import type { ReaderSettings } from "./config.js";
import { geminiModel } from "./gemini.js";
import { nvidiaModel } from "./nvidia.js";
import type { ReaderModel } from "./ticket-reader.js";

export function readerModelsFrom(settings: ReaderSettings): ReaderModel[] {
  const models: ReaderModel[] = [];
  const nvidiaKey = settings.nvidiaApiKey;
  if (nvidiaKey) {
    for (const model of settings.nvidiaModels) models.push(nvidiaModel({ apiKey: nvidiaKey, model, thinkingOff: settings.nvidiaThinkingOff }));
  }
  const geminiKey = settings.apiKey;
  if (geminiKey) {
    for (const model of settings.geminiModels) models.push(geminiModel({ apiKey: geminiKey, model, thinkingLevel: settings.thinkingLevel }));
  }
  return models;
}
