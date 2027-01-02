import type {
  SpeechToSpeechInitConfig,
  StopWordModelEvent,
} from "speech-to-speech";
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
  /**
   * `stopWordModel`, an experiment: a small speech model in the page that
   * listens for "stop", "wait" and "no". `listen`: it reports what it
   * hears and never stops a reply. Left out: off.
   */
  stopWordModel?: "off" | "listen" | "on";
  /** `stopWordModel.language`. Left out: English. */
  stopWordLanguage?: "en" | "hi";
  /** Where the model file is fetched from. Empty: the address below for the language. */
  stopWordModelUrl?: string;
  /**
   * `stopWordModel.quietMoment`: a lone stop word the model hears while
   * the assistant is silent becomes the user's turn when Chrome writes
   * nothing for it. Left out: off.
   */
  stopWordQuietMoment?: boolean;
};

/**
 * The demo's own choice, not the library's: TinyASR's model files on its
 * Hugging Face page (32 to 35 MB, fetched once and kept by the browser) and
 * its engine from its repository (1 MB), each at one fixed version. An app
 * should host the files itself; the library has no address of its own.
 */
const TINYASR_MODELS =
  "https://huggingface.co/TelegramMessenger/TinyASR/resolve/cff162d1ec1a8cd3bd18ad1ac893c5718f9a4f98/models";
export const DEMO_STOP_WORD_MODEL_URLS = {
  en: `${TINYASR_MODELS}/en.tzf.gz`,
  hi: `${TINYASR_MODELS}/hi-mr-ur.tzf.gz`,
} as const;
export const DEMO_STOP_WORD_ENGINE_URL =
  "https://raw.githubusercontent.com/dkaraush/tinyasr/8fe38ebb62eb4a3e20956a19eebe41331d333bcf/web/tinyasr-relaxed.wasm";

export const defaultTryForm: StsTryForm = {
  listenAhead: "default",
  sharedMicrophone: "default",
  echoGuard: "default",
  stopWordModel: "off",
  stopWordLanguage: "en",
  stopWordModelUrl: "",
  stopWordQuietMoment: false,
};

function onOff(choice: TryChoice | undefined): boolean | undefined {
  if (choice === "on") return true;
  if (choice === "off") return false;
  return undefined;
}

/** One line for the log: what this conversation was started with. */
export function describeTryForm(tryOut: StsTryForm | undefined): string {
  const t = tryOut ?? defaultTryForm;
  const say = (choice: string) =>
    choice === "default" ? "library default" : choice;
  return (
    `listen ahead: ${say(t.listenAhead)}, ` +
    `shared microphone: ${say(t.sharedMicrophone)}, ` +
    `echo guard: ${say(t.echoGuard)}, ` +
    `stop-word model: ${
      t.stopWordModel === "on"
        ? "on"
        : t.stopWordModel === "listen"
          ? "listening only"
          : "off"
    }${
      t.stopWordModel === "on" || t.stopWordModel === "listen"
        ? ` (${t.stopWordLanguage === "hi" ? "Hindi" : "English"}), also in a quiet moment: ${t.stopWordQuietMoment ? "on" : "off"}`
        : ""
    }`
  );
}

/** The stop-word model's last report, as one line under its switch. */
export function describeStopWordModel(event: StopWordModelEvent): string {
  if (event.type === "state") {
    if (event.state === "loading") {
      return "downloading or starting… (about 35 MB the first time)";
    }
    if (event.state === "ready") return `ready, loaded in ${event.ms ?? 0} ms`;
    return `not available: ${event.message ?? "it could not be loaded"}`;
  }
  const heard =
    event.words.length > 0 ? `“${event.words.join(" ")}”` : "no word";
  return `ready. Last sound: ${heard}, checked in ${event.ms} ms, ${
    event.acted
      ? "the reply was stopped"
      : event.asTurn
        ? `taken (${event.why})`
        : `not acted on (${event.why})`
  }`;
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

/**
 * The library makes its filler words with an LLM and refuses to start when
 * they are on and no key is set. So that the demo starts without a key, the
 * filler words are then off, whatever the two boxes say.
 */
export function fillersOffForWantOfKey(form: StsInitForm): boolean {
  return (
    form.apiKey.trim() === "" &&
    (form.heuristics.shortFillerWords || form.heuristics.longFillerWords)
  );
}

export function toSpeechToSpeechInitConfig(
  form: StsInitForm,
): SpeechToSpeechInitConfig {
  const apiEndpoint = normalizeNvidiaApiEndpoint(form.apiEndpoint);
  const hasKey = form.apiKey.trim() !== "";
  const tryOut = form.tryOut ?? defaultTryForm;
  const listenAhead =
    tryOut.listenAhead === "always" ? "always" : onOff(tryOut.listenAhead);
  const sharedMicrophone = onOff(tryOut.sharedMicrophone);
  const echoGuard = onOff(tryOut.echoGuard);
  const stopWordModel =
    tryOut.stopWordModel === "on" || tryOut.stopWordModel === "listen"
      ? {
          modelUrl:
            tryOut.stopWordModelUrl?.trim() ||
            DEMO_STOP_WORD_MODEL_URLS[tryOut.stopWordLanguage ?? "en"],
          engineUrl: DEMO_STOP_WORD_ENGINE_URL,
          ...(tryOut.stopWordLanguage === "hi"
            ? { language: "hi" as const }
            : {}),
          ...(tryOut.stopWordModel === "listen" ? { act: false } : {}),
          ...(tryOut.stopWordQuietMoment ? { quietMoment: true } : {}),
        }
      : undefined;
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
        shortFillerWords: hasKey && form.heuristics.shortFillerWords,
        longFillerWords: hasKey && form.heuristics.longFillerWords,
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
    ...(echoGuard !== undefined ? { echoGuard } : {}),
    // Off sets nothing: the model and its engine are then never fetched.
    ...(stopWordModel ? { stopWordModel } : {}),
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
