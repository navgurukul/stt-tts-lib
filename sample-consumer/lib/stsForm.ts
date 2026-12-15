import type { SpeechToSpeechInitConfig } from "speech-to-speech";
import { normalizeNvidiaApiEndpoint } from "./stsAgentTurn";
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
  /** STS `stt.mode` — default vad in the form mapper when omitted. */
  sttMode?: "vad" | "manual";
  /** STS `stt.vad.endOfTurn` — "silence" when omitted. */
  endOfTurn?: "silence" | "smart";
  heuristics: StsHeuristicsForm;
  wasm: WasmFormConfig;
};

export function toSpeechToSpeechInitConfig(
  form: StsInitForm,
): SpeechToSpeechInitConfig {
  const apiEndpoint = normalizeNvidiaApiEndpoint(form.apiEndpoint);
  return {
    stt: {
      mode: form.sttMode ?? "vad",
      preserveTranscriptOnStart: false,
      vad: {
        minSpeechMs: 200,
        minSilenceMs: 1500,
        endOfTurn: form.endOfTurn ?? "silence",
      },
      heuristics: {
        apiEndpoint,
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
  const endpoint = normalizeNvidiaApiEndpoint(apiEndpoint);
  if (endpoint.startsWith("/nvidia")) {
    return { ok: true, nvidiaKeyConfigured: true };
  }
  const probe = endpoint.startsWith("/llm/")
    ? "/llm/health"
    : endpoint.replace(/\/v1\/chat\/completions\/?$/, "/health");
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
