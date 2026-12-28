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

/** One behaviour to compare. `default` leaves the choice to the library. */
export type TryChoice = "default" | "on" | "off";

/**
 * Behaviours the demo lets you try both ways. Every option of the library
 * that changes how a conversation feels gets a switch here, so that it can
 * be compared with the same voice in the same room.
 */
export type StsTryForm = {
  /** `stt.listenAhead`. `always` also listens while the assistant speaks. */
  listenAhead: TryChoice | "always";
  /** `stt.sharedMicrophone`. */
  sharedMicrophone: TryChoice;
  /** `echoGuard`. */
  echoGuard: TryChoice;
  /** `tts.synthesisWorker`: make the voice in a worker. The library's default is off. */
  speechWorker: TryChoice;
};

export const defaultTryForm: StsTryForm = {
  listenAhead: "default",
  sharedMicrophone: "default",
  echoGuard: "default",
  speechWorker: "default",
};

function onOff(choice: TryChoice | undefined): boolean | undefined {
  if (choice === "on") return true;
  if (choice === "off") return false;
  return undefined;
}

/**
 * The choices that count in this mode. The first three only exist in VAD
 * mode; the voice can be made in a worker in both.
 */
export function tryFormForMode(
  tryOut: StsTryForm,
  mode: "vad" | "manual",
): StsTryForm {
  return mode === "manual"
    ? { ...defaultTryForm, speechWorker: tryOut.speechWorker }
    : tryOut;
}

/** One line for the log: what this conversation was started with. */
export function describeTryForm(
  tryOut: StsTryForm | undefined,
  mode: "vad" | "manual" = "vad",
): string {
  const t = tryOut ?? defaultTryForm;
  const say = (choice: string) =>
    choice === "default" ? "library default" : choice;
  const worker = `voice made in a worker: ${say(t.speechWorker ?? "default")}`;
  if (mode === "manual") return worker;
  return (
    `listen ahead: ${say(t.listenAhead)}, ` +
    `shared microphone: ${say(t.sharedMicrophone)}, ` +
    `echo guard: ${say(t.echoGuard)}, ` +
    worker
  );
}

export type StsInitForm = {
  voiceId: string;
  apiEndpoint: string;
  apiKey: string;
  model: string;
  /** STS `stt.mode` — default vad in the form mapper when omitted. */
  sttMode?: "vad" | "manual";
  heuristics: StsHeuristicsForm;
  wasm: WasmFormConfig;
  /** Left out: every behaviour stays at the library's default. */
  tryOut?: StsTryForm;
};

export function toSpeechToSpeechInitConfig(
  form: StsInitForm,
  /** Makes the speech worker. Used only when the form asks for one. */
  makeSpeechWorker?: () => Worker,
): SpeechToSpeechInitConfig {
  const apiEndpoint = normalizeNvidiaApiEndpoint(form.apiEndpoint);
  const tryOut = form.tryOut ?? defaultTryForm;
  const listenAhead =
    tryOut.listenAhead === "always" ? "always" : onOff(tryOut.listenAhead);
  const sharedMicrophone = onOff(tryOut.sharedMicrophone);
  const echoGuard = onOff(tryOut.echoGuard);
  const speechWorker =
    onOff(tryOut.speechWorker) === true ? makeSpeechWorker : undefined;
  return {
    stt: {
      mode: form.sttMode ?? "vad",
      preserveTranscriptOnStart: false,
      vad: {
        minSpeechMs: 200,
        minSilenceMs: 1500,
      },
      // A choice of "default" sets nothing, so the library decides.
      ...(listenAhead !== undefined ? { listenAhead } : {}),
      ...(sharedMicrophone !== undefined ? { sharedMicrophone } : {}),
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
      // Off and "default" set nothing: the voice is made on the page.
      ...(speechWorker ? { synthesisWorker: speechWorker } : {}),
    },
    bargeIn: true,
    smartBargeIn: true,
    ...(echoGuard !== undefined ? { echoGuard } : {}),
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
