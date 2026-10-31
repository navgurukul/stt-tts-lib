import type { SpeechToSpeechInitConfig } from "speech-to-speech";
import { wasmConfigFromForm, type WasmFormConfig } from "./wasmPaths";

export type StsHeuristicsForm = {
  shortFillerWords: boolean;
  longFillerWords: boolean;
  shortFillerDelayMs: number;
  longFillerDelayMs: number;
  fillerRequestTimeoutMs: number;
  languageHint: string;
};

export type StsInitForm = {
  voiceId: string;
  apiEndpoint: string;
  apiKey: string;
  model: string;
  heuristics: StsHeuristicsForm;
  wasm: WasmFormConfig;
};

export function toSpeechToSpeechInitConfig(
  form: StsInitForm,
): SpeechToSpeechInitConfig {
  return {
    stt: {
      preserveTranscriptOnStart: false,
      vad: {
        minSpeechMs: 200,
        minSilenceMs: 1500,
      },
      heuristics: {
        apiEndpoint: form.apiEndpoint.trim(),
        apiKey: form.apiKey,
        model: form.model.trim(),
        shortFillerWords: form.heuristics.shortFillerWords,
        longFillerWords: form.heuristics.longFillerWords,
        shortFillerDelayMs: form.heuristics.shortFillerDelayMs,
        longFillerDelayMs: form.heuristics.longFillerDelayMs,
        fillerRequestTimeoutMs: form.heuristics.fillerRequestTimeoutMs,
        languageHint: form.heuristics.languageHint,
      },
    },
    tts: {
      voiceId: form.voiceId,
      ...wasmConfigFromForm(form.wasm),
      autoPlay: true,
    },
    bargeIn: true,
    smartBargeIn: true,
  };
}

export async function probeLlmProxy(apiEndpoint: string): Promise<{
  ok: boolean;
  nvidiaKeyConfigured?: boolean;
  status?: number;
}> {
  const probe = apiEndpoint.startsWith("/llm/")
    ? "/llm/health"
    : apiEndpoint.replace(/\/v1\/chat\/completions\/?$/, "/health");
  try {
    const healthRes = await fetch(probe);
    if (!healthRes.ok) {
      return { ok: false, status: healthRes.status };
    }
    const body = (await healthRes.json()) as { nvidiaKeyConfigured?: boolean };
    return { ok: true, nvidiaKeyConfigured: body.nvidiaKeyConfigured };
  } catch {
    return { ok: false };
  }
}
