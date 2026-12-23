/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 *
 * Feature checks for the newer parts of the browser's SpeechRecognition:
 * on-device processing (`processLocally`, `available()`, `install()`) and
 * recognising from a microphone track the page supplies (`start(track)`).
 */

/**
 * Where the browser turns speech into text.
 * - `"off"` (default): the browser decides. In Chrome that is a web service.
 * - `"prefer"`: on the device when the browser and language allow it,
 *   otherwise the browser's default.
 * - `"require"`: on the device only. If that is not possible, listening
 *   fails with `on-device-unavailable` and no audio leaves the device.
 */
export type OnDeviceRecognitionMode = "off" | "prefer" | "require";

/**
 * Hint for how demanding the speech is, used when checking for and
 * installing an on-device language pack. Browsers that do not know the hint
 * ignore it.
 */
export type OnDeviceRecognitionQuality =
  | "command"
  | "dictation"
  | "conversation";

/**
 * - `"available"`: the language pack is installed and usable.
 * - `"downloadable"` / `"downloading"`: supported, but the pack is not ready.
 *   Browsers also report `"downloadable"` for an installed pack until the
 *   page has asked for it once.
 * - `"unavailable"`: this browser cannot recognise the language on-device.
 * - `"unsupported"`: this browser has no on-device recognition at all.
 */
export type OnDeviceRecognitionStatus =
  | "available"
  | "downloadable"
  | "downloading"
  | "unavailable"
  | "unsupported";

type RecognitionStatics = {
  available?: (options: Record<string, unknown>) => Promise<string>;
  install?: (options: Record<string, unknown>) => Promise<boolean>;
  prototype?: object;
};

function getRecognitionConstructor(): RecognitionStatics | null {
  if (typeof window === "undefined") return null;
  const scope = window as unknown as Record<string, unknown>;
  return (
    (scope.SpeechRecognition as RecognitionStatics | undefined) ??
    (scope.webkitSpeechRecognition as RecognitionStatics | undefined) ??
    null
  );
}

function packOptions(
  language: string,
  quality?: OnDeviceRecognitionQuality,
): Record<string, unknown> {
  const options: Record<string, unknown> = {
    langs: [language],
    processLocally: true,
  };
  if (quality) options.quality = quality;
  return options;
}

/** True when this browser can process speech on the device at all. */
export function supportsOnDeviceRecognition(): boolean {
  const ctor = getRecognitionConstructor();
  return (
    !!ctor &&
    typeof ctor.available === "function" &&
    typeof ctor.install === "function"
  );
}

/**
 * Whether `language` (a BCP 47 tag such as `"en-US"` or `"hi-IN"`) can be
 * recognised on this device right now. Never throws.
 */
export async function getOnDeviceRecognitionStatus(
  language: string,
  quality?: OnDeviceRecognitionQuality,
): Promise<OnDeviceRecognitionStatus> {
  const ctor = getRecognitionConstructor();
  if (!ctor || !supportsOnDeviceRecognition()) return "unsupported";
  try {
    const status = await ctor.available!(packOptions(language, quality));
    if (
      status === "available" ||
      status === "downloadable" ||
      status === "downloading"
    ) {
      return status;
    }
    return "unavailable";
  } catch {
    // Invalid language tag, or the document is not active.
    return "unavailable";
  }
}

/**
 * Ask the browser to install the on-device language pack for `language`.
 * Resolves `true` once it is installed (or already was). Resolves `false`
 * when the browser refuses, which includes a download that was not started
 * from a click or key press. Never throws.
 */
export async function installOnDeviceRecognition(
  language: string,
  quality?: OnDeviceRecognitionQuality,
): Promise<boolean> {
  const ctor = getRecognitionConstructor();
  if (!ctor || !supportsOnDeviceRecognition()) return false;
  try {
    return (await ctor.install!(packOptions(language, quality))) === true;
  } catch {
    return false;
  }
}

type UserAgentData = {
  mobile?: boolean;
  brands?: { brand: string; version: string }[];
};

/** First Chromium release where `SpeechRecognition.start()` takes a track. */
const AUDIO_TRACK_MIN_CHROMIUM = 135;

/**
 * True when `SpeechRecognition.start(audioTrack)` is honoured. There is no
 * direct check: a browser without the feature ignores the argument and
 * silently listens to its own microphone feed. It shipped in desktop
 * Chromium 135 and is not in Chrome for Android, so this goes by version.
 */
export function supportsRecognitionAudioTrack(): boolean {
  if (typeof navigator === "undefined" || !getRecognitionConstructor()) {
    return false;
  }
  const data = (navigator as unknown as { userAgentData?: UserAgentData })
    .userAgentData;
  if (data?.brands?.length) {
    if (data.mobile) return false;
    const chromium = data.brands.find((entry) => entry.brand === "Chromium");
    return !!chromium && Number(chromium.version) >= AUDIO_TRACK_MIN_CHROMIUM;
  }
  const userAgent = navigator.userAgent || "";
  if (/android|iphone|ipad|mobile/i.test(userAgent)) return false;
  const match = userAgent.match(/Chrom(?:e|ium)\/(\d+)/);
  return !!match && Number(match[1]) >= AUDIO_TRACK_MIN_CHROMIUM;
}
