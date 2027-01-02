# speech-to-speech

TypeScript utilities for speech-to-text (STT) and text-to-speech (TTS) in the browser. Ships ESM/CJS bundles with full TypeScript declarations.

**Features:**

- 🎤 **STT**: Browser Web Speech with silent session rotation and live interim captions
- 🗣️ **Speech-to-speech**: VAD-gated hooks (`initializeSpeechToSpeech` / `useSpeechToSpeech`) with optional filler words; you own the agent LLM
- 🔊 **TTS**: Piper neural TTS with automatic model downloading
- ⚡ **WASM caching**: Browser Cache API for Piper / ONNX assets
- 🎵 **Shared audio queue**: One app-wide player via `useSharedAudioPlayer()`
- 🧩 **React hooks** (main export): `useSpeechToText`, `useTextToSpeech`, `useSpeechToSpeech`, `useSharedAudioPlayer`
- 📦 **Vite plugin**: `speech-to-speech/vite` serves `/ort/` and `/vad/` in dev and production builds

## Prerequisites

| Requirement             | `useSpeechToText`                        | `useTextToSpeech`                           | `useSpeechToSpeech` (VAD always on)                |
| ----------------------- | ---------------------------------------- | ------------------------------------------- | -------------------------------------------------- |
| **Browser**             | Chrome, Edge, or Safari (Web Speech API) | Modern browser + Web Audio                  | Same as STT + TTS                                  |
| **`onnxruntime-web`**   | Not required                             | **Required** (peer dependency)              | **Required**                                       |
| **COOP / COEP headers** | Not required                             | Recommended for WASM                        | **Required** (`SharedArrayBuffer` / ORT WASM)      |
| **Microphone**          | User permission                          | —                                           | User permission                                    |
| **HTTPS or localhost**  | Recommended for mic                      | —                                           | **Required** for `getUserMedia`                    |
| **Vite (optional)**     | —                                        | Use `speech-to-speech/vite` if you use Vite | **Strongly recommended** (serves ORT + VAD assets) |

Install:

```bash
npm install speech-to-speech onnxruntime-web
```

Peer dependencies (install in your app):

- **`onnxruntime-web`** — Piper TTS and VAD inference in the browser
- **`react`** (optional) — only for the hooks. Apps without React import from `speech-to-speech/core` (see [non-React helpers](#advanced-non-react--imperative-helpers))
- **`vite`** (optional) — only if you import `speech-to-speech/vite`

`@ricky0123/vad-web` is bundled as a dependency of `speech-to-speech` for neural VAD; the Vite plugin copies its `dist` assets to `/vad/` at dev/build time. You do **not** need to vendor VAD source into your repo.

**Before first run (Vite apps):**

1. For **TTS** or **STS**, add `speechAssetsPlugin` and COOP/COEP headers (see [Vite configuration](#vite-configuration-required)).
2. **React:** import hooks from `speech-to-speech` in Client Components (`"use client"` in Next.js App Router).
4. **STS:** `await sts.initialize(config)` → `await sts.startConversation()` (session) → `await sts.startTranscription()` when the user should speak (mic / VAD or manual Web Speech).

Demos in this repo:

- **`sample-consumer/`** — full app (STT, TTS, STS tabs) at `/`
- **`sample-consumer/sts-only.html`** — **STS-only** page using **`useSpeechToSpeech` alone** (no separate STT/TTS/player hooks in app code)

Both have a **Try it on and off** box for `listenAhead`, `sharedMicrophone` and `echoGuard`: pick a setting, initialise and talk, press **Change settings**, pick the other and talk again. "Library default" sets nothing, so you hear what an app gets when it leaves the option out. An option that changes how a conversation feels gets a switch there in the change that adds it.

## Quick Start

Install and (for TTS/STS) peer deps:

```bash
npm install speech-to-speech onnxruntime-web
```

All hooks below are imported from the **package root** (React 18+). They are real React hooks — call them at the top level of a component, not inside callbacks.

```typescript
"use client";

import {
  useSpeechToText,
  useTextToSpeech,
  useSpeechToSpeech,
  useSharedAudioPlayer,
  type SpeechToSpeechInitConfig,
} from "speech-to-speech";
```

### Which hook do I need?

| Goal                                     | Hook                    | Loads                                               |
| ---------------------------------------- | ----------------------- | --------------------------------------------------- |
| Live captions / dictation only           | `useSpeechToText`       | Web Speech (browser)                                |
| Read text aloud                          | `useTextToSpeech`       | Piper WASM + shared queue                           |
| Voice agent (mic → you → TTS reply)      | **`useSpeechToSpeech`** | VAD + Web Speech + Piper + queue + optional fillers |
| Share one playback queue across features | `useSharedAudioPlayer`  | App-wide singleton (also used inside STS/TTS hooks) |

---

### `useSpeechToText` — speech-to-text only

No VAD, no TTS. Best for note-taking or forms where the user explicitly starts/stops listening.

**Configure** when starting (or pass the same options on every `startTranscription`):

| Option                      | Default | Meaning                                                                                                      |
| --------------------------- | ------- | ------------------------------------------------------------------------------------------------------------ |
| `continueOnSilence`         | `true`  | `true` → final text when you call `stopTranscription()`. `false` → final after `silenceThresholdMs` of silence. |
| `silenceThresholdMs`        | `1500`  | Used when `continueOnSilence` is `false`.                                                                    |
| `language`                  | `en-US` | Web Speech BCP-47 tag.                                                                                       |
| `preserveTranscriptOnStart` | `false` | On a **new** `startTranscription()` on the same hook instance, keep text from prior `stopTranscription()` and append. Set via `initializeSpeechToText()` once; avoid passing a new `init` on every start (that recreates the STT instance). |

**Returns:** `listening`, `listeningReady`, `transcript`, `words`, `startTranscription(init?)`, `stopTranscription()`, `pauseMicrophone()`, `resumeMicrophone()`, `clearTranscription()`, `destroyTranscription()`.

`pauseMicrophone` / `resumeMicrophone` stop and restart Web Speech without a final transcript (transcript kept). Used for STT-only flows; STS exposes the same on `useSpeechToSpeech`.

```tsx
const stt = useSpeechToText({
  onLog: (msg, level) => console.log(level, msg),
  onInterimTranscript: setCaption,
  onFinalTranscript: (text) => saveTurn(text),
});

<button onClick={() => stt.startTranscription({ continueOnSilence: true })}>
  Listen
</button>
<button onClick={() => stt.stopTranscription()}>Stop</button>
// On unmount the hook calls destroyTranscription(); or call stt.destroyTranscription() explicitly.
```

---

### `useTextToSpeech` — text-to-speech only

**Flow:** `await tts.initialize({ voiceId, autoPlay?, wasmPaths?, enableWasmCache? })` → `await tts.speak(text)` or `speakSentences(text)`.

**Returns:** `ready`, `initializing`, `isPlaying`, `queueSize`, `isSynthesizing`, `player`, `initialize`, `prefetchAssets`, `speak`, `speakSentences`, `stopSpeaking`, `isReady()`.

`isPlaying` / `queueSize` / `isSynthesizing` update in real time on the shared queue (including STS filler synthesis).

The hook wires the **shared audio player** with `autoPlay` from your config so synthesized audio drains the queue automatically.

```tsx
const tts = useTextToSpeech();

useEffect(() => {
  void tts.initialize({
    voiceId: "hi_IN-navgurukul-medium",
    autoPlay: true,
    enableWasmCache: true,
  });
}, []);

await tts.speakSentences("Hello. This is sentence two.");
```

Optional: `await tts.prefetchAssets({ wasmPaths })` before `initialize` to warm the WASM cache.

---

### `useSharedAudioPlayer` — one queue for the whole app

Singleton queue used by `useTextToSpeech` and `useSpeechToSpeech` internally. Use directly only if you enqueue raw `Float32Array` audio or need `player.configure()` before other hooks.

```tsx
const { player, isPlaying, queueSize, isSynthesizing } = useSharedAudioPlayer({
  autoPlay: true,
  volume: 1,
});

player.enqueue(audioSamples, 22050);
player.stopAndClear();
player.getQueueSize();
```

- **`isPlaying`**, **`queueSize`**, **`isSynthesizing`** (React state) stay in sync with the shared queue and in-flight Piper work.
- Vanilla apps: **`getSpeechAudioState()`** and **`addSpeechAudioStateListener()`** from `speech-to-speech/core`.
- **`isPlaying`** also updates via `addPlayingChangeListener` (safe alongside STS agent callbacks).
- **`setPlayingChangeCallback`** replaces a single callback — prefer listeners if multiple subsystems subscribe.

---

### `useSpeechToSpeech` — full STS pipeline (recommended for voice UIs)

One hook owns **neural VAD**, **Web Speech** (per utterance), **Piper TTS**, **shared queue** (`autoPlay`), optional **filler heuristics**, and **agent state**. You still own the **main LLM** in `onFinalTranscript`.

**Pipeline (session vs listening)**

1. `await sts.initialize({ stt, tts, bargeIn?, smartBargeIn? })` — loads models, VAD (when `stt.mode` is `"vad"`), Piper; stores heuristics.
2. `await sts.startConversation()` — **session only** (agent state, optional intro TTS). **No mic** until step 3.
3. `await sts.startTranscription()` — **`vad`:** neural VAD mic; Web Speech starts after validated speech. **`manual`:** Web Speech + fillers immediately; you end turns with `pauseTranscription()` (or `stopTranscription()`).
4. While the user speaks → `onInterimTranscript` / `sts.interimTranscript`; optional fillers (LLM → TTS → **enqueue**, playback paused until final).
5. **Final text:** **`vad`** — VAD speech end → Web Speech `stop()` → **`onFinalTranscript(text)`** once. **`manual`** — `pauseTranscription()` / `stopTranscription()` → final. SDK opens playback so queued fillers play; your agent TTS appends on the **same queue** via `speakSentences`.
6. `sts.stopConversation()` or `sts.destroy()` on teardown.

**`bargeIn`** (default `true`): speech during assistant playback can interrupt. **`false`**: ignore VAD speech starts until playback finishes (half-duplex).

**`smartBargeIn`** (default `true`, requires `bargeIn`): pause agent audio and open the mic. When the user stops, **two or more words** in any language (or one of stop / wait / no / hey / hold / pause, the Hindi रुको / रुकिए / बस / नहीं, or a word from **`interruptWords`**) **confirms** the interrupt: **`onBargeIn`** fires (abort your in-flight agent LLM), **every queued clip of the reply is removed**, including sentences synthesised while the user was interrupting (fillers for the new turn are kept), then **`onFinalTranscript`** carries that utterance. Shorter noise **resumes** agent playback from the paused position and drops the barge transcript. **`smartBargeIn: false`**: clear the whole queue as soon as speech starts (instant barge).

**The assistant's own words are not an interruption.** Where Web Speech hears the loudspeaker, the words it writes during a pause can be the assistant's own. If the two or more words heard are nothing but words that follow one another in what the assistant said in the last 8 seconds, they are taken for its echo and the reply carries on. One word of the user's among them, or the words in another order, and it is an interruption as before. A longer word may be one letter out ("vapor" for "vapour"). What this costs: a user who says only a run of the assistant's last words ("the oceans?") does not interrupt it. A single stop word is not covered by this rule; for that see "A single stop word in this mode" under `listenAhead`. It needs the audio to have been queued with its words: `speak` and `speakSentences` do that, and `enqueueAudioIntoPlayer(audio, sampleRate, text)` for audio of your own. Checked with unit tests and the conversation bench, not with a live microphone: how Chrome writes down an echo it half hears is not known, and a garbled echo will still pass for an interruption.

**Speaking in a gap** (`vad` mode). If the user starts speaking while the assistant is between two sentences (nothing sounding, the next sentence still being synthesised) and more of the reply arrives before the user has finished, two or more words (or a stop word) count as an interruption: that audio is removed and **`onBargeIn`** fires. One ordinary word is more likely an answer ("yes", "five") than a murmur, so it stays a turn of its own and the reply is left alone.

**After an interruption** `speak` and `speakSentences` queue nothing more from a reply that was still being synthesised, even without an abort signal. Audio your app queues itself with `enqueueAudioIntoPlayer`, and replies it starts later, are still yours to stop in **`onBargeIn`**.

**How fast it reacts.** In a conversation the VAD reports speech after 250 ms of it (`vad.minSpeechMs`; with the VAD's own default of 400 ms a lone "no", "stop" or "wait" was never reported). Measured in Chrome on a laptop with synthetic voices: the assistant goes quiet 250 to 550 ms after the user starts speaking. Whether it was a real interruption is decided when the user stops (`vad.minSilenceMs`, default 1200 ms, after the last word), so after a lone "okay" the assistant is silent for about two seconds before it carries on. The recogniser opens only once the VAD has reported speech, so a very short word is usually over before it listens. **A lone "stop", "no" or "ruko" therefore does not stop the assistant over loudspeakers:** 0 of 30 with a person's voice (Mac, built-in speakers and microphone, Chrome 153) and 0 of 70 with a synthetic voice (Windows laptop). The assistant pauses and carries on (17 of the 30), or does not react because the VAD did not report the word either (13 of the 30). Two or more words do interrupt it. Raise `vad.minSpeechMs` if room noise or the assistant's own voice pauses it too often.

**Integration checklist (no extra SDK steps)**

| Do                                                                                                                                      | Don't                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Call your LLM in **`onFinalTranscript`** and **`await sts.speakSentences(reply)`**                                                      | Call **`clearSpeaking` / `stopAndClear`** in `onFinalTranscript` unless you intend to skip fillers            |
| Abort in-flight agent fetch in **`onBargeIn`** (`AbortController`, etc.)                                                                | Run a separate audio player for fillers — they use the shared queue                                           |
| Use **`getConversationHistory`** when fillers are enabled                                                                               | Assume **`onSpeakingChange(false)`** equals final text — UI can go idle on VAD end before `onFinalTranscript` |
| Optional: **`pauseMicrophone` / `resumeMicrophone`** for AI-spoken intros (VAD stays on; filler timers pause/resume; queued audio kept) | Call **`discardQueuedBefore`** / **`discardAgentAudio`** from app code unless you manage the queue yourself outside STS                 |

**Microphone pause / resume** (STS only): `sts.pauseMicrophone()` stops Web Speech without emitting a final transcript; transcript text is kept. VAD keeps listening. **`resumeMicrophone()`** continues the same utterance. Filler LLM timers pause on mic pause and resume with remaining delay; audio already in the queue is not removed. See `sample-consumer` interview intro (`runInterviewStart` + pause/resume around `speakSentences`).

**Initialize config** (`SpeechToSpeechInitConfig`):

```typescript
await sts.initialize({
  stt: {
    mode: "vad", // or "manual" — manual: no VAD; consumer drives utterances via pauseTranscription()
    language: "en-US",
    preserveTranscriptOnStart: false,
    vad: {
      minSpeechMs: 250, // default in a conversation
      minSilenceMs: 1200,
      assetPaths: { baseAssetPath: "/vad/", onnxWASMBasePath: "/ort/" },
    },
    heuristics: {
      // Optional — omit or leave fillers false to disable
      apiEndpoint: "/llm/v1/chat/completions", // same-origin + proxy under COEP
      apiKey: "your-app-token", // every visitor can read this: see "Filler heuristics"
      model: "gpt-4o-mini",
      shortFillerWords: true,
      longFillerWords: false,
      shortFillerDelayMs: 5000,
      longFillerDelayMs: 10000,
      fillerRequestTimeoutMs: 15000,
    },
  },
  tts: {
    voiceId: "hi_IN-navgurukul-medium",
    autoPlay: true,
    enableWasmCache: true,
  },
  bargeIn: true,
  smartBargeIn: true,
});
```

**Handlers** (argument to `useSpeechToSpeech({ ... })`):

| Handler                   | When                                                                                                                                                                                                 |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onInterimTranscript`     | Live caption (also in `sts.interimTranscript`)                                                                                                                                                       |
| `onFinalTranscript`       | Web Speech final text is ready — fires **immediately** (does not wait for filler audio to finish playing). Queued fillers start draining right after this callback returns. **Start your LLM here.** |
| `onFillerGenerated`       | Filler text ready (TTS already enqueued on shared player)                                                                                                                                            |
| `onBargeIn`               | Confirmed interrupt over a reply (sounding, or still arriving) — **abort agent LLM**; `onFinalTranscript` follows                                                                                                           |
| `onMicrophonePauseChange` | `pauseMicrophone` / `resumeMicrophone` (or speech over playback lifting mic hold)                                                                                                                    |
| `getConversationHistory`  | `{ role, content }[]` for filler LLM context                                                                                                                                                         |
| `onAgentStateChange`      | `idle` \| `listening` \| `speaking` (also `sts.agentState`)                                                                                                                                          |
| `onSpeakingChange`        | VAD speech start/stop (UI); may fire **before** final text is ready                                                                                                                                  |
| `onLog`                   | SDK logs                                                                                                                                                                                             |

**Hook return value** (no need to import `useTextToSpeech` / `useSharedAudioPlayer` for a typical agent):

| Field / method                                                                               | Purpose                                    |
| -------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `ready`, `initializing`                                                                      | After `initialize()`                       |
| `conversationActive`, `transcriptionActive`, `micPaused`                                     | Session / listening / mic hold             |
| `interimTranscript`, `agentState`, `isPlaying`, `queueSize`, `isSynthesizing`                  | UI state (shared queue + synthesis)        |
| `player`                                                                                     | Shared queue (`getQueueSize()`, etc.)      |
| `initialize(config)`                                                                         | Load models + wire STS                     |
| `startConversation()` / `stopConversation()`                                                 | Open / close conversation session          |
| `startTranscription()` / `pauseTranscription()` / `resumeTranscription()` / `stopTranscription()` | Start mic pipeline; **manual** turn boundaries |
| `pauseMicrophone()` / `resumeMicrophone()`                                                   | Hold Web Speech without final (VAD can stay on in `vad` mode) |
| `speak` / `speakSentences`                                                                   | Agent (or prompt) TTS                      |
| `stopAgentSpeech()`                                                                          | Stop agent TTS only                        |
| `clearTranscription`, `setConversationHistory`, `appendConversationTurn`                     | Transcript / history                       |
| `enqueueAudioIntoPlayer`, `startSpeaking`, `stopSpeaking`, `resumeSpeaking`, `clearSpeaking` | Low-level queue control                    |
| `destroy()`                                                                                  | Release VAD, STT, player — call on unmount |
| `isTtsReady()`                                                                               | Before `speakSentences`                    |

```tsx
const history = useRef<{ role: "user" | "assistant"; content: string }[]>([]);

const sts = useSpeechToSpeech({
  getConversationHistory: () => history.current,
  onBargeIn: () => {
    agentAbortRef.current?.abort();
  },
  onFinalTranscript: async (text) => {
    history.current.push({ role: "user", content: text });
    const reply = await fetchYourChatApi(text, history.current);
    history.current.push({ role: "assistant", content: reply });
    await sts.speakSentences(reply);
  },
  onFillerGenerated: (type, text) => console.log("filler", type, text),
});

await sts.initialize(/* config above */);
await sts.startConversation();
await sts.startTranscription(); // when the user should speak
// manual mode: sts.pauseTranscription() ends the utterance → onFinalTranscript
// sts.destroy() in useEffect cleanup
```

Use **refs** for `speakSentences` inside `onFinalTranscript` if you hit stale closures (see `sample-consumer/StsOnlyApp.tsx`).

**Speech-to-speech (details):**

- VAD **voice start** → Web Speech `start()`; **`beginUtteranceFillers()`** when filler heuristics are enabled (every transcribed utterance, including over smart barge).
- While **user speaking** (internal gate) → filler TTS **enqueues** but does not play.
- VAD **voice end** → Web Speech `stop()` → **`onFinalTranscript`** → playback gate opens → fillers drain, then agent clips from **`speakSentences`**.
- Web Speech uses **`continueOnSilence: true` internally**; utterance boundaries come from **VAD**, not browser silence.
- **`heuristics`** → filler LLM only (not the agent reply). See [Filler heuristics](#filler-heuristics--consumer-setup) below.

### Filler heuristics — consumer setup

**Client config** (required when `shortFillerWords` or `longFillerWords` is true):

| Field                                                | Meaning                                                                                                                                                                                                                                              |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiEndpoint`                                        | Your route that accepts OpenAI-style chat completions (e.g. `/v1/chat/completions`). With **COEP** enabled (STS/Vite), use a **same-origin** path and reverse-proxy to your backend — do not call `http://localhost:8787` directly from the browser. |
| `apiKey`                                             | Bearer token **your server** validates (not the upstream LLM provider key).                                                                                                                                                                          |
| `model`                                              | Model id your server passes to the real LLM.                                                                                                                                                                                                         |
| `shortFillerWords` / `longFillerWords`               | Enable timed fillers (default delays 5s / 10s).                                                                                                                                                                                                      |
| `maxHistoryTurns`                                    | Prior turns included in `messages` (default `10` → up to 20 messages).                                                                                                                                                                               |
| `shortFillerSystemPrompt` / `longFillerSystemPrompt` | Optional overrides. **Defaults (v1.0.7+)** are conversation-agnostic (support, coaching, companion, interview, etc.). Override for a fixed persona or domain script. |
| `getConversationHistory` (hook handler)              | **Recommended** when your app owns chat state. Prior user/assistant turns are sent in each filler LLM request (see below). Omit to use SDK-managed history (`appendConversationTurn` for assistant replies). |

**Default filler behavior (no custom system prompts)**

| Filler | Timing (defaults) | LLM role |
| ------ | ----------------- | -------- |
| **Short** | ~5s after utterance start | Brief listening cue (5–12 words): “got it”, “I’m with you”, optionally echoing the partial transcript |
| **Long** | ~10s after utterance start | Short paraphrase (15–25 words) of what the user said so far — comprehension only, not a full answer |

Prompts are **not** tied to interviews; use **`shortFillerSystemPrompt` / `longFillerSystemPrompt`** when you need a specific voice (e.g. clinical intake, sales, tutor).

**Conversation context (`getConversationHistory`)**

Fillers should stay on-topic across turns. Pass prior messages from your app:

```tsx
const history = useRef<{ role: "user" | "assistant"; content: string }[]>([]);

const sts = useSpeechToSpeech({
  getConversationHistory: () => history.current,
  onFinalTranscript: async (text) => {
    history.current.push({ role: "user", content: text });
    const reply = await yourAgentLlm(text, history.current);
    history.current.push({ role: "assistant", content: reply });
    await sts.speakSentences(reply);
  },
});
```

The SDK trims to **`maxHistoryTurns`** (default `10` user+assistant pairs) and inserts those messages **before** the filler user message (partial transcript). If you omit **`getConversationHistory`**, the SDK keeps user turns from each final transcript; call **`sts.appendConversationTurn({ role: "assistant", content })`** after each agent reply so long fillers see assistant context too.

Also enable **TTS** with `autoPlay: true`, and optionally `onFillerGenerated()` on `useSpeechToSpeech`.

**What the SDK sends** (`POST` to `apiEndpoint`):

```http
Authorization: Bearer <apiKey>
Content-Type: application/json
```

```json
{
  "model": "<heuristics.model>",
  "messages": [
    { "role": "system", "content": "<short or long filler system prompt>" },
    … up to maxHistoryTurns of user/assistant from getConversationHistory() …
    { "role": "user", "content": "Filler type: SHORT filler…\nPartial transcript…" }
  ],
  "stream": false
}
```

**What your server should do**

1. Authenticate `Authorization: Bearer <apiKey>` (reject 401 if invalid).
2. Forward the JSON body to your LLM provider (OpenAI-compatible API) using the **provider key on the server only**.
3. Return a normal chat completion JSON; the SDK uses `choices[0].message.content` as filler text.
4. On success, the SDK **synthesizes** that string and **enqueues** it on the shared audio player (playback stays paused until **`onFinalTranscript`** for that utterance).

**Playback order (one shared queue)**

1. User speaks → filler clips enqueue (silent while the speaking gate is closed).
2. Web Speech emits final text → **`onFinalTranscript`** runs at once (your LLM can start in parallel).
3. SDK opens the speaking gate → queued fillers play.
4. Your **`speakSentences(agentReply)`** enqueues agent clips **after** fillers already in the queue.

`onFinalTranscript` is **not** gated on `waitUntilIdle()` or filler playback completion.

No separate filler API or queue wiring is required in the app when using `useSpeechToSpeech`.

**Example server handler (Node)**

```javascript
// `requireSignedInUser` stands for your app's own session check. Add a
// rate limit per user as well.
app.post("/v1/chat/completions", requireSignedInUser, async (req, res) => {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (token !== process.env.APP_API_KEY) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  // Do not forward the body as it came: the caller would choose the model
  // and the length of the answer, at your cost.
  const messages = Array.isArray(req.body?.messages)
    ? req.body.messages.slice(-22)
    : [];
  const upstream = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      messages,
      max_tokens: 60,
      stream: false,
    }),
  });
  res.status(upstream.status).send(await upstream.text());
});
```

> **The `apiKey` is not a secret.** It is sent from the browser, so anyone who opens your app can read it. It tells your server which app is calling; it does not keep strangers out. A route that checks only this token and forwards whatever it is sent is a free proxy to your LLM account. Keep the provider's key on the server, check your own sign-in, and fix the model and the answer length on the server, as above.

Advanced: pass `completeFiller` on `heuristics`, or `createFillerCompletionFromServer(apiEndpoint, apiKey)` from `speech-to-speech`.

> **Note:** Import hooks from **`speech-to-speech`** only. Low-level classes under `speech-to-speech/stt` and `speech-to-speech/tts` are internal. The subpath `speech-to-speech/react` is a deprecated alias of the same React hooks.

### Advanced: non-React / imperative helpers

The package exports **`initializeSpeechToText`**, **`initializeTextToSpeech`**, **`initializeSpeechToSpeech`**, and **`prefetchTextToSpeechAssets`** for vanilla TS or custom frameworks.

**Apps without React** (vanilla, Vue, Svelte, …) import these from **`speech-to-speech/core`**. That entry has everything the main entry has except the hooks, and does not need `react` installed. The main `speech-to-speech` entry includes the hooks and therefore needs React. Both entries share one audio queue and one runtime, so a page can use either.

```ts
import {
  initializeTextToSpeech,
  getSpeechAudioState,
  setSpeechLogLevel,
} from "speech-to-speech/core";
```

The `initialize*` functions store settings and load files. To listen, speak or hold a conversation without React, use the `create*` functions, which the hooks are built on:

```ts
import {
  initializeSpeechToText,
  createSpeechToTextControls,
  initializeTextToSpeech,
  createTextToSpeechControls,
} from "speech-to-speech/core";

initializeSpeechToText({ language: "hi-IN" });
const stt = createSpeechToTextControls({
  onInterimTranscript: (text) => showCaption(text),
  onFinalTranscript: (text) => handle(text),
});
stt.startTranscription(); // later: stt.stopTranscription()

await initializeTextToSpeech({ voiceId: "hi_IN-navgurukul-medium" });
const tts = createTextToSpeechControls();
await tts.speakSentences("Hello. How can I help?");
```

`createSpeechToSpeechControls(handlers)` gives the conversation (after `initializeSpeechToSpeech`), and `createSharedAudioPlayer()` a player with its own queue. React apps should use the hooks.

| React hook          | Imperative preload (optional)                                  |
| ------------------- | -------------------------------------------------------------- |
| `useSpeechToText`   | `initializeSpeechToText` (usually via `startTranscription(init)`) |
| `useTextToSpeech`   | `initializeTextToSpeech` inside `tts.initialize()`             |
| `useSpeechToSpeech` | `initializeSpeechToSpeech` inside `sts.initialize()`           |

**Prefetch WASM** (TTS/STS): `prefetchTextToSpeechAssets({ voiceId, wasmPaths })` or `tts.prefetchAssets()`.

## Consumer hooks API (cheat sheet)

|                                | STT                          | TTS                        | STS                                |
| ------------------------------ | ---------------------------- | -------------------------- | ---------------------------------- |
| **Hook**                       | `useSpeechToText(handlers?)` | `useTextToSpeech()`        | `useSpeechToSpeech(handlers?)`     |
| **Load**                       | `startTranscription(init?)`     | `await initialize(config)` | `await initialize(config)`         |
| **Run**                        | `stopTranscription()`           | `speak` / `speakSentences` | `startConversation()` then `startTranscription()` |
| **Stop**                       | `destroyTranscription()`     | `stopSpeaking()`           | `stopConversation()` / `destroy()` |
| **Needs Vite `/ort` + `/vad`** | No                           | Yes                        | Yes                                |
| **Needs mic**                  | Yes                          | No                         | Yes                                |

See [Quick Start](#quick-start) for config fields, handlers, and examples.

### `SpeechToSpeechSttConfig` (inside `initialize({ stt })`)

| Field        | Description                                                                                                                                                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`       | **`"vad"`** (default): neural VAD utterance boundaries + mic on `startTranscription()`. **`"manual"`**: Web Speech on `startTranscription()`; final on `pauseTranscription()` / `stopTranscription()` (no VAD gating).          |
| `vad`        | Neural VAD tuning (`minSpeechMs`, `minSilenceMs`, `assetPaths` → `/vad/` + `/ort/`). Used when `mode: "vad"`.                                                                                                                   |
| `heuristics` | Filler LLM: **`apiEndpoint`**, **`apiKey`**, **`model`**, `shortFillerWords`, `longFillerWords`, delays, `fillerRequestTimeoutMs`, prompts, `maxHistoryTurns`. Optional `completeFiller`. Alias: `llmEndpoint` → `apiEndpoint`. |
| `language`   | Web Speech BCP-47 tag (default `en-US`).                                                                                                                                                                                        |

| `listenAhead` | `vad` mode. Keep Web Speech open while the conversation waits for the user, so the first words of a turn are heard. Default **`true`** on desktop, `false` on Android and iOS. See below. |

| `sharedMicrophone` | `vad` mode. Web Speech listens to the VAD's microphone stream (echo cancellation on) in place of opening the microphone a second time, so it does not hear the loudspeaker. Needs a browser whose recogniser accepts a track (measured on Chrome 159); ignored elsewhere. Default **`true`** on desktop, `false` on Android and iOS. See below. |

`continueOnSilence` / `silenceThresholdMs` apply to **`useSpeechToText` only**, not STS (VAD defines utterance ends).

#### `listenAhead`: hearing the first words

In `vad` mode the VAD reports speech only after it has heard `minSpeechMs` of it (250 ms), and the browser then needs a few hundred milliseconds more before Web Speech captures audio. If Web Speech is opened only then, it never hears the start of the turn: "My name is Ravi" arrives as "Ravi", and a lone "yes" may not arrive at all.

With `listenAhead` Web Speech is already open while the conversation waits for the user. The VAD still decides when a turn starts and ends, and nothing else about turns changes:

- Text is shown to the app (`onInterimTranscript`) only once the VAD has reported speech.
- Words that Web Speech reported before the user began to speak (someone else in the room) are left out of the turn. If Web Speech has rewritten those words in the meantime, some of them can remain. "Began to speak" is the first sound the VAD noticed: short words with gaps between them ("one ... two ... three") are confirmed only by the second or third word, and the first ones still belong to the turn.
- The VAD can miss a soft first word altogether. So a turn the VAD has confirmed also takes the words Web Speech reported up to one pause (`vad.minSilenceMs`, 1.2 seconds by default) before the VAD noticed a sound. Only a new utterance counts: words that follow earlier ones with less than half a second between them carry on somebody else's sentence, and are left out. The cost: a short remark by someone else that begins and ends in that last moment before the user speaks is taken as the start of the turn. In all, a turn reaches back at most 2.5 seconds from the moment the VAD confirmed speech. The log says when early words were taken, and how early they were.
- A sound the VAD calls too short to be speech (a quick "yes", "no", "five") is still delivered as a turn when Web Speech has one to three words for it, at the latest 0.8 seconds after the VAD gave up on it. With no words, or more than three, it is ignored as before. Only the words for that sound are taken, none from before it. Such a turn ends when Web Speech has reported no new word for 0.8 seconds, so a speaker who is still talking is not cut off; if the VAD confirms speech meanwhile, it is one turn and the VAD ends it as usual. It is not done for a sound that began while the assistant was audible. With `listenAhead: false` such a word is lost, as it always was.
- At the end of a turn `onFinalTranscript` waits for the browser to close the Web Speech session, at most 0.6 seconds. The browser reports the last word, or a correction, after it has been told to stop; without the wait that word was dropped. The log says how long the browser took each time (`The recogniser closed … ms after the stop`). With `listenAhead: false` the final is sent at once, as before.
- Web Speech is closed while the assistant speaks, and opens again when its reply is over. An answer that starts within about a second of the assistant's last sound can still lose its first word (in the simulated bench: every time at 0.3 s, 5 of 14 at 0.9 s, none at 1.0 s).
- After two minutes with no turn Web Speech is closed until the user next speaks.
- If Web Speech fails while only waiting, nothing is reported at that moment: it is tried again when the user speaks. `onError` is called if it fails again then, or if that turn comes out empty.

`listenAhead: "always"` also keeps Web Speech open while the assistant speaks, so that an answer given the moment the assistant finishes keeps its first word, and Web Speech is already listening when the user speaks over the assistant. With `sharedMicrophone` (below) Web Speech then listens to the echo-cancelled stream and did not write down the assistant's own words in a test with loudspeakers; without it, it did, and those words can be taken for the user's, so use headphones. A turn in this mode takes no words from before the sound the VAD noticed, because they may be the assistant's own: a first word the VAD missed is lost, as it was before.

**A single stop word in this mode (draft; three live runs by one person, and it does not pass).** A spoken "stop" is about as long as the VAD's minimum. In one person's test on a Mac, with loudspeakers, Web Speech wrote "Stop" down every time, but the VAD either reported nothing, or paused the reply and let it carry on before the word arrived, and the word was lost. So with `listenAhead: "always"` a stop word is now taken from Web Speech alone. Runs with a person's voice (20 and 21 December 2026, one person, a Mac's own loudspeakers and microphone, Chrome 159) stopped the assistant 1 time in 12, twice. Read try by try, they say this: **a stop word said once over the assistant was written by Web Speech in none of 24 tries**, although it reached the microphone loudly. When the assistant did not stop, the tester said the word again, and only then did Web Speech write anything: the word twice ("stop stop", "no no"), or "top top". So on that machine nothing in this library can stop the assistant on one "stop" said once; what it can do is react when the word is said again, and that is handled below. **Corrected the same afternoon, with more runs:** asked to say the word once and wait, the same person had it written in 7 of 24 tries (3 of 12 on loudspeakers, 4 of 12 with headphones) and a second person in 2 of 12. So Web Speech writes a lone stop word in about one try in three or four, not never, and headphones do not help: it is the recogniser, not the echo. Said twice, the word got through in 14 of 18. The wiki page "Voice check" has every run; issue 21 is the plan to hear the word without Web Speech.

- While a reply is playing, queued or being synthesised, a new utterance that is exactly one stop word (the built-in list, or `interruptWords`) pauses the reply once nothing has followed it for 0.3 seconds. The interruption is confirmed, as for any other, when Web Speech has reported nothing more for 0.8 seconds or the VAD ends the turn: `onBargeIn`, then `onFinalTranscript` with the word. If Web Speech changes the word meanwhile ("stop" becomes "shop"), the reply carries on. With `smartBargeIn: false` the reply stops at once and that cannot be undone.
- A word Web Speech writes in a stop word's place counts as that stop word: "top" for "stop" (measured), "know" for "no", "weight" for "wait", "bus" for "bas" (expected, not measured). This holds in every mode, also for the one word heard while a reply is paused. The app still gets the word as Web Speech wrote it.
- A stop word said again is taken the same way: up to three stop words and nothing else ("stop stop", "no no no", "no wait"), 0.3 seconds after the last of them. Before 21 December two words were left to the VAD, which in three of the measured tries had noticed nothing.
- A new utterance means Web Speech had added no word for half a second before it. A stop word in the middle of a sentence, or followed by other words within 0.3 seconds, is left to the VAD as before. So are four or more stop words.
- A pause that turns out not to be an interruption no longer restarts Web Speech in this mode, so a word the browser reports late still arrives, and is then taken as above. The reply has carried on for a moment by then.
- Where the echo guard can compare levels, the word is believed only if something at the microphone was louder than the assistant's echo in the 2.2 seconds before Web Speech reported it, or the VAD had taken a sound for speech in that time. A sound that comes after the report does not count.
- Where the echo guard cannot tell (a player without `getOutputLevel`, the guard turned off, or before it has heard the assistant for about half a second in this conversation), the assistant's own words decide. The player remembers the words of each clip it plays. A stop word that a clip of the last 3 seconds contains is taken for the assistant's own voice coming back from the loudspeaker, and ignored. So is one that a recogniser writes the same way ("know" for "no", "weight" for "wait", "stopped" for "stop", a Hindi word in the other script). `speak` and `speakSentences` hand the player their words. For audio your app makes itself, pass the words as the third argument: `enqueueAudioIntoPlayer(audio, sampleRate, "No, that is not right.")`.

What this does not do, and what is not known:

- **Another voice stops the assistant.** A stop word from someone else in the room, or from a television, is taken like the user's. Nothing here can tell the voices apart, and the VAD cannot be asked to: it did not notice the user's own "stop".
- **The assistant's own words can still stop it in three cases**, all where Web Speech hears the loudspeaker (no `sharedMicrophone`, or a device without echo cancellation). One: the echo guard cannot tell and the audio was queued without its words (`enqueueAudioIntoPlayer` with two arguments, or a player of your own without `getRecentlySpokenText`). Two: the echo guard cannot tell and the recogniser writes the assistant's word as a stop word in a way the short list of sound-alikes does not cover. Three: the guard can tell, and a cough or other sound louder than the echo came in the 2.2 seconds before the assistant's own "No." was reported; the guard then believes a voice was there.
- **The price of the own-words check:** while the echo guard cannot tell, your "no" is ignored if the assistant said "no" or "know" in the last 3 seconds. Once the guard has heard the assistant for about half a second, a voice louder than the echo is believed whatever the assistant was saying.
- Two words reported late ("hold on", after the VAD has let the reply carry on) are still lost.
- It needs Web Speech open. After a recogniser error while waiting, or two minutes with no turn, it is closed until the VAD next reports speech.
- The 0.3, 2.2 and 3 seconds are reasoned, not measured. The log says when a word was heard, taken or ignored and why (`[Stop word] …`), which is what to read in a live test.
- Checked with unit tests and the conversation bench only (`bench/README.md`). In the bench, with a person's recorded voice and words reported 1.8 seconds late, the assistant stopped for 4 of 5 stop words where it stopped for none before; the fifth is "hold on". With words reported after 0.3 seconds it stopped for 5 of 5 before and after. For the assistant's own words, the bench has a case where a reply begins with a stop word, nobody speaks, and the recogniser is set to hear the loudspeaker: with the echo guard off the assistant stopped itself 4 of 4 times without the own-words check and 0 of 4 with it. With the guard on, the stop word was ignored before and after. At a faint echo (-30 dB) the assistant still interrupted itself in 5 of 12 runs, before and after alike, by another path: the echo guard took the echo for a voice, the reply was paused, and the assistant's own next words confirmed an interruption. The own-words rule for interruptions (see `smartBargeIn`) ends that: 0 of 12, with the reply pausing once and carrying on in 4 of the 12. In the bench's worst case (the recogniser hears every word of the assistant, echo at -12 dB) noises that stopped the assistant fell from 4 of 5 to 1 of 5. The bench's recogniser is a model: how late Chrome really reports a word, and how often the VAD notices it, is for a person with a microphone to find out.

**Privacy and cost.** With the browser's online recogniser, microphone audio now goes to its speech service whenever the conversation is waiting for the user, not only once speech has been detected. `manual` mode and `useSpeechToText` already work that way. Set `listenAhead: false` to open Web Speech only on detected speech, as before.

#### `sharedMicrophone`: one microphone stream for the VAD and Web Speech

Left to itself, Web Speech opens its own copy of the microphone. That copy has no echo cancellation: on a laptop with loudspeakers it wrote down the assistant's own words in 8 of 10 test runs. The VAD's stream is opened with echo cancellation, noise suppression and automatic gain, and the browser takes the assistant's voice out of it.

With `sharedMicrophone` (the default in `vad` mode on desktop) each Web Speech session is started on a copy of the VAD's track, `recognition.start(track)`. In the same test Web Speech then wrote none of the assistant's words (0 of 7 runs) and still wrote down a voice in the room.

- Needs a browser whose recogniser accepts a track. Measured on Chrome 159; the argument is a recent addition to Web Speech. Browsers that do not know it ignore it and open the microphone as before, so nothing breaks, but nothing improves either.
- If the VAD has no microphone open when a session starts, that session uses the microphone as before.
- If the browser refuses the track, reports `audio-capture` or `service-not-allowed` on it, closes two sessions on it in a row within a second, or keeps failing on it, Web Speech opens the microphone itself from then on, and only a failure there reaches `onError`. The log says so. The track is tried again once the VAD has reopened the microphone.
- The VAD's own track is never stopped by Web Speech: each session gets a copy and stops the copy when it ends.
- Chrome sometimes does not report the end of a session it was asked to stop (3 of 21 stops in one person's test on a Mac, Chrome 159; once it stayed that way for about a minute, and nothing was heard meanwhile). A session that has not ended 300 ms after the stop, once its results are no longer wanted, is aborted; if it has still not ended a second later, the recogniser object is replaced. The log says so both times. Checked with unit tests only: whether the abort makes Chrome end such a session has not been seen in a browser.
- Off by default on Android and iOS, where it has not been tried.
- `stt: { sharedMicrophone: false }` restores the old behaviour.
- It does not by itself make a single word said over the assistant ("stop") interrupt it: in the same test none did, with or without `listenAhead: "always"`. For what `listenAhead: "always"` now does about that, see "A single stop word in this mode" above.
- Measured on one Windows laptop with Chrome 159, a USB microphone and computer voices (`npm run bench:room`, see `bench/README.md`). Not yet checked with a person speaking, on other machines, or on a phone.

Code that uses `STTLogic` directly can hand it a track of its own: `new STTLogic(onLog, onTranscript, { audioTrack: () => track })`. `useSpeechToText` has no VAD stream and is unchanged.

### Removed

`createSpeechService()` is not exported by this package. Use `useSpeechToSpeech`, or `createSpeechToSpeechControls` without React.

## Vite Configuration (Required)

For Vite-based projects, add this configuration to `vite.config.ts`. The plugin serves ONNX Runtime files at **`/ort/*`** and VAD worklet/model files at **`/vad/*`** (from `onnxruntime-web` and `@ricky0123/vad-web` in `node_modules`). It can also copy those folders into your build output when `copyForProduction: true`.

**Do not copy plugin source into your app** — import from the package:

### Basic Configuration

```typescript
import { defineConfig } from "vite";
import { speechAssetsPlugin } from "speech-to-speech/vite";

export default defineConfig({
  plugins: [speechAssetsPlugin({ copyForProduction: true })],

  server: {
    port: 3000,
    headers: {
      // Required for SharedArrayBuffer (WASM multi-threading)
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
    fs: {
      allow: [".."],
    },
  },
  optimizeDeps: {
    // Force pre-bundling for dev server compatibility
    include: ["onnxruntime-web", "@realtimex/piper-tts-web"],
    esbuildOptions: {
      target: "esnext",
    },
  },
  worker: {
    format: "es",
  },
  build: {
    target: "esnext",
  },
  assetsInclude: ["**/*.wasm", "**/*.onnx"],
});
```

### Advanced Configuration (legacy manual ORT middleware)

Prefer `speechAssetsPlugin` above. If you still have issues with ONNX paths, you can use a custom middleware (ORT only — it does not serve `/vad/`):

```typescript
import { defineConfig } from "vite";
import path from "path";
import fs from "fs";

// Custom plugin to serve ONNX runtime files from node_modules
function serveOrtFiles() {
  return {
    name: "serve-ort-files",
    configureServer(server: any) {
      server.middlewares.use("/ort", (req: any, res: any, next: any) => {
        const urlPath = req.url.split("?")[0];
        const filePath = path.join(
          __dirname,
          "node_modules/onnxruntime-web/dist",
          urlPath,
        );

        if (fs.existsSync(filePath)) {
          const ext = path.extname(filePath);
          const contentType =
            ext === ".mjs" || ext === ".js"
              ? "application/javascript"
              : ext === ".wasm"
                ? "application/wasm"
                : "application/octet-stream";

          res.setHeader("Content-Type", contentType);
          res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
          res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
          fs.createReadStream(filePath).pipe(res);
        } else {
          next();
        }
      });
    },
  };
}

// Custom plugin to patch CDN URLs in piper-tts-web
function patchPiperTtsWeb() {
  return {
    name: "patch-piper-tts-web",
    transform(code: string, id: string) {
      if (id.includes("@mintplex-labs/piper-tts-web")) {
        return code.replace(
          /https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/onnxruntime-web\/1\.18\.0\//g,
          "/ort/",
        );
      }
      return code;
    },
  };
}

export default defineConfig({
  plugins: [serveOrtFiles(), patchPiperTtsWeb()],
  resolve: {
    alias: {
      "onnxruntime-web/wasm": path.resolve(
        __dirname,
        "node_modules/onnxruntime-web/dist/ort.webgpu.mjs",
      ),
    },
  },
  optimizeDeps: {
    exclude: ["@mintplex-labs/piper-tts-web"],
    include: ["onnxruntime-web"],
    esbuildOptions: {
      define: { global: "globalThis" },
    },
  },
  server: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
    fs: { allow: [".."] },
  },
  build: {
    assetsInlineLimit: 0,
  },
});
```

## Next.js Configuration (Required)

For Next.js projects, you need additional configuration since this library uses browser-only APIs.

### 1. Configure Headers in `next.config.js`

```javascript
/** @type {import('next').NextConfig} */
const nextConfig = {
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          { key: "Cross-Origin-Embedder-Policy", value: "require-corp" },
        ],
      },
    ];
  },
  webpack: (config, { isServer }) => {
    if (!isServer) {
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false,
        path: false,
      };
    }
    return config;
  },
};

module.exports = nextConfig;
```

### 2. Client-Side Only Usage

Since this library uses browser APIs, you **must** ensure it only runs on the client:

```typescript
"use client";

import { useEffect, useState } from "react";
import { useTextToSpeech } from "speech-to-speech";

export default function SpeechComponent() {
  const tts = useTextToSpeech();
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
    void tts.initialize({
      voiceId: "hi_IN-navgurukul-medium",
      autoPlay: true,
    });
  }, [tts.initialize]);

  if (!mounted) return null;

  return (
    <button
      onClick={() => void tts.speak("Hello!")}
      disabled={!tts.ready}
    >
      {tts.ready ? "Speak" : "Loading..."}
    </button>
  );
}
```

## Exports

**Applications should import only from the main entry:**

```typescript
import {
  // React hooks (recommended)
  useSpeechToText,
  useTextToSpeech,
  useSpeechToSpeech,
  useSharedAudioPlayer,
  // Imperative preload (used inside hooks or vanilla apps)
  initializeSpeechToText,
  initializeTextToSpeech,
  initializeSpeechToSpeech,
  prefetchTextToSpeechAssets,
  // Without React: what listens, speaks and holds a conversation
  createSpeechToTextControls,
  createTextToSpeechControls,
  createSpeechToSpeechControls,
  createSharedAudioPlayer,
  getCompatibilityInfo,
  getSpeechAudioState,
  addSpeechAudioStateListener,
} from "speech-to-speech";

// Same helpers without the hooks, for apps that do not use React
import { initializeTextToSpeech } from "speech-to-speech/core";

// Vite dev/build plugin (vite.config.ts only — Node)
import { speechAssetsPlugin } from "speech-to-speech/vite";
```

Optional utilities (not hooks): `cleanTextForTTS` from `speech-to-speech/tts`.  

The `speech-to-speech/stt` and `speech-to-speech/tts` subpaths expose low-level classes used internally by the hooks; they are not documented for app integration.

## Errors, repeated words, and logging

### Recognition errors — `onError`

When speech recognition cannot continue, listening stops and `onError` is called with `{ code, message }`. This happens when the microphone is denied (`not-allowed`) or missing (`audio-capture`), the language is unsupported (`language-not-supported`), the browser blocks the service (`service-not-allowed`), or the browser fails five times in a row straight after starting (for example `network` while offline). Ordinary silence (`no-speech`) and the browser's routine session restarts are still handled silently.

```tsx
const stt = useSpeechToText({
  onError: ({ code, message }) => {
    // listening is already false here
    showBanner(code === "not-allowed" ? "Please allow the microphone." : message);
  },
});
```

`onFinalTranscript` is not called for an error. What was heard before it is still in `transcript` (hook) / `getTranscript()` (imperative). `useSpeechToSpeech` accepts the same `onError` handler.

### Voice detection errors (speech-to-speech, `vad` mode)

In `vad` mode the same `onError` also reports problems with voice detection, which opens the microphone before speech recognition does:

| `code`          | When                                                                                                                                         |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `not-allowed`   | The microphone permission was denied. `startTranscription()` resolves `false`; call it again after the user allows the microphone. If the user chose Block, the browser does not ask a second time: tell them to allow the microphone from the icon beside the address bar. |
| `audio-capture` | No working microphone, or during the conversation the microphone was lost or audio stopped arriving and could not be brought back. Listening has stopped. |
| `vad-failed`    | Voice detection itself could not load or start (for example the `/vad/` or `/ort/` files are missing). `message` carries the reason.          |

What the library now does by itself, without an error:

- **Stop during the permission prompt.** If the conversation is stopped or destroyed while the browser is still asking for the microphone, the microphone is closed as soon as it opens, and `startTranscription()` resolves `false`.
- **A lost microphone.** If the microphone is unplugged or taken by another app, it is opened again (the browser's current default device is used). `onError` fires only if that fails, or if the microphone is lost more than three times within 30 seconds.
- **Audio that stops arriving.** If the browser stops delivering audio for about five seconds while the page is visible (for example it suspended the audio context), the audio context is woken, then the microphone is reopened. After two failed tries, about 20 seconds in all, `onError` reports `audio-capture`. A hidden page is not judged, and a muted microphone is not detected: it still delivers silence.
- **After any failure** the next `startTranscription()` starts afresh.

### The assistant hearing itself — `echoGuard`

On loudspeakers the microphone picks up the assistant's own voice. The voice detector reports it as speech, however faint, so the assistant would pause itself again and again. Making the detector stricter does not help: an echo is real speech.

The echo guard (speech-to-speech, `vad` mode, on by default) compares how loud the microphone is with how loud the assistant is playing. While the assistant speaks alone that ratio stays near one value. The guard learns it, and how late the microphone hears the loudspeaker, as the assistant speaks. Speech during a reply counts as the user's only when the microphone is louder than the echo by a margin (6 dB).

```ts
initialize({ stt, tts, echoGuard: { marginDb: 9 } }); // stricter
initialize({ stt, tts, echoGuard: false });           // off
```

- A user who is no louder at the microphone than the loudspeaker cannot interrupt while the guard is on. Headphones or a lower volume fix that.
- With headphones, or where the browser's echo cancellation removes the echo, the guard learns that almost nothing comes back and lets the user through.
- If the user starts to answer before the detector has let go of the echo, the guard starts the turn itself once the room is quiet.
- The first time the assistant speaks, the guard needs about a tenth of a second of its voice before it has an opinion; until then speech is taken as the user's, as before.
- Where there is an echo, a loud noise during a reply can pause the assistant for a moment (it carries on, as after any sound with no words). Without the guard the echo itself would do that all the time.
- The guard finds a delay between loudspeaker and microphone of up to 0.8 s. With a slower loudspeaker (some wireless ones) it is of little use; turn it off there.
- **Bluetooth headsets ([issue 30](https://github.com/navgurukul/stt-tts-lib/issues/30)):** a Bluetooth microphone can deliver its sound in bursts. When no frames come from the microphone for 150 ms the guard has to throw its levels away, and for the next 0.15 to 0.8 s it has nothing to compare with. It used to call speech in that time the assistant's own voice: on one such headset, on 23 December 2026, it ignored a tester's loud single word in 11 of 12 tries, each time with no frames arriving at that moment. Now it has no opinion there, and the speech is taken as the user's, as with the guard off; the log says so (`[Echo guard] Cannot tell after a gap in microphone frames`). The price: over a loudspeaker, an echo that the detector reports in that short time can pause the assistant for a moment. On the same headset with this change, on 24 December, it ignored none of 23 words.
- **A loud word can look like a new delay.** The guard then used to learn "the echo" from the word itself, and ignore it. Now, if it had learnt from at least one second of the assistant speaking, it goes by that until it has 500 ms at the new delay. On the bench (computer voices, no echo cancellation, nobody speaking) this cost no measurable extra self-pauses: 113 in 180 replies, against 116 without it. It has not been tried with a person's voice.
- The log line for speech the guard ignores (`[Echo guard] Speech no louder than the assistant's echo`) says what it went by: its reason, the microphone's level, the echo it expected, for how long the microphone had been louder, the delay in use, how much it had learnt, and whether frames from the microphone had been missing. The line for speech it takes back as the user's says the same.
- It compares loudness, nothing else. It has been measured only on a simulated echo with no echo cancellation; how it behaves with a real room and the browser's echo cancellation is not yet known.
- A player of your own needs `getOutputLevel()` for the guard to work, and `addPlayingChangeListener()` if your app also sets `setPlayingChangeCallback`; without them the guard is off.

### A lone "stop" — `stopWordModel` (an experiment, off by default)

Chrome's recogniser seldom writes one short word that is said over the assistant's voice. In the voice check of 22 December 2026 it wrote a lone stop word in 0 of 96 tries over the assistant (two people and a computer voice, Chrome 159 on laptops). So the voice detector pauses the reply, no word arrives, and the reply carries on.

With `stopWordModel` a small speech model in the page is given every short sound at the microphone and writes down the words in it. What counts is a sound that is "stop", "wait" or "no" and nothing else, or with the Hindi model "रुको", "रुकिए", "बस" and the like.

```ts
initialize({
  stt,
  tts,
  stopWordModel: {
    modelUrl: "/models/en.tzf.gz",
    engineUrl: "/models/tinyasr-relaxed.wasm",
    // Hindi: modelUrl "/models/hi-mr-ur.tzf.gz" and language: "hi".
  },
});

const sts = useSpeechToSpeech({
  onStopWordModel: (event) => {
    if (event.type === "state") console.log("model", event.state); // loading, ready, failed
    else console.log(event.words, event.acted, event.why);         // every short sound it checked
  },
});
```

**What it does.** It acts in one case only: the voice detector has paused the reply for a sound, and the model hears nothing but a stop word in that sound ("stop", "no no"). Then the reply is stopped at once: `onBargeIn`, the queued reply is removed, and the turn goes on until the detector ends it. `onFinalTranscript` carries what Web Speech wrote for the turn, or the model's word when Web Speech wrote nothing. Every other hearing is only reported through `onStopWordModel` and the log (lines begin `[Stop-word model]`): a stop word in a sound the detector did not pause the reply for, a stop word the assistant itself said in the last 3 seconds, a sound that is another word.

**`quietMoment: true`** (an experiment inside the experiment, off by default) adds a second case: no reply is in progress, and the model hears nothing but a stop word. Chrome's recogniser often writes nothing for one short word, also when the assistant is silent, and the word is then lost. With `quietMoment` the model's word is kept for the user's turn and is that turn's text (`onFinalTranscript`) when the recogniser has no words for it; when it has, its words are what the app gets, once. If the voice detector called the sound too short and no turn is open, one is opened for it and ended as any short answer is. It is not taken when the app has had a turn's text since the sound began, when the sound began as the assistant's voice ended, when the assistant said the word itself in the last three seconds, or when other sound had ended less than 0.7 s before it. The event's `asTurn` says the word was taken. Nothing here knows whose voice it was: a lone "no" from somebody else in the room, or from a television, becomes a turn, as it does today when the recogniser writes it.

What that rests on (22 December 2026): two people said "stop", "wait" and "no" in a quiet moment 12 times each in two runs. The model heard the word in 23 of 24 tries; the app got it in 11 of 24 (runs with the model, which then only reported) and 6 of 24 (runs without). In the conversation bench with computer voices the model heard a lone stop word in 0 of 69 tries where nobody said one outside a reply. Not yet run by a person with `quietMoment` on.

With a computer voice through a laptop's loudspeakers in a quiet room (23 December 2026): with `quietMoment` on, 15 of 15 quiet stop words reached the app; without it, 0 of 12. Chrome wrote none of the 27; the model heard 26. In a room where somebody else was talking (15 tries the evening before), the test words were lost in the talk, the model was asked about 36 pieces of that talk and heard a lone "no" in one, and that became a turn nobody had meant. Other sound had ended about 0.4 s before it. So a stop word is taken in a quiet moment only when the microphone had been quiet for 0.7 s before it: a word said on its own has a pause before it, a piece of running talk seldom has. The 0.7 s is a first guess from that one turn; the model's log line and the event (`quietBeforeMs`) now say how long it had been quiet, so runs can show whether it costs real words.

**`act: false`** is listening only: everything is reported and no reply is ever stopped. Use it to count what the model would have done: where it would have stopped a reply, or with `quietMoment` taken a turn, the reason begins `listening only:`.

**What it costs.** Nothing while the option is not set: neither the model nor its code is fetched. When it is set, the conversation starts without waiting for it, and:

- the model, 35 MB for English or 32 MB for Hindi, and its engine, 1 MB of WebAssembly, are downloaded once from the addresses you give. The browser keeps both in its Cache Storage, under those addresses (only on `https` or `localhost`);
- it takes about 100 MB of memory while it is on;
- it runs in a worker of its own, started from a blob: a page with a Content Security Policy must allow `worker-src blob:` and `'wasm-unsafe-eval'`. It needs no other page headers, and no package.

**The files** are those of [TinyASR](https://github.com/dkaraush/tinyasr) (Apache 2.0). The library has no address of its own for them: serve them from your app, or name a public copy whose server allows your page to fetch it. Take the engine and the model from the same version. The library does not check them against a known hash.

| File | Where the demo gets it (fixed versions) | Size | SHA-256 |
| --- | --- | --- | --- |
| `en.tzf.gz` | [huggingface.co/TelegramMessenger/TinyASR](https://huggingface.co/TelegramMessenger/TinyASR), revision `cff162d1` | 35,370,459 bytes | `90099a89382206519d84202a902d818cac6779187932e2b1f4571c48ba314574` |
| `hi-mr-ur.tzf.gz` (Hindi, Marathi, Urdu) | the same | 31,845,582 bytes | `e3e961db0dfb0fc7508b70015280a1e7aae97d5a458840ca08b7d475e59a94ed` |
| `tinyasr-relaxed.wasm` | [github.com/dkaraush/tinyasr](https://github.com/dkaraush/tinyasr), `web/`, commit `8fe38ebb` | 1,012,675 bytes | `e153915b0398af07b7c86c4335186bb874a1e2923022d00ced53fc6175411074` |

`tinyasr-relaxed.wasm` needs relaxed SIMD (Chrome 114 and later); `tinyasr.wasm`, from the same folder, does without. The engine also reads the voice detector's `silero_vad_v5.onnx`, which the library already serves for itself (`stt.vad.assetPaths.baseAssetPath`).

Until 2 January 2027 this option ran Vosk's small English model. An address of a Vosk `.tar.gz` no longer works.

**Measured so far** (2 January 2027, on one laptop, recorded clips given to the engine outside a page; the last column is the Vosk model this replaced, on the same clips):

| What | TinyASR | Vosk |
| --- | --- | --- |
| One person, quiet room: the stop word heard | 12 of 12 | 11 of 12 |
| The same person over the assistant's voice (Chrome wrote it in 0 of 12) | 7 of 12 | 5 of 12 |
| Computer voices in a quiet room | 52 of 60 | 38 of 60 |
| Computer voices over the assistant's voice | 16 of 48 | 8 of 48 |
| Computer voices saying another everyday word: taken for a stop word | 4 of 120 | 8 of 120 |
| "Know", "weight": the same sounds, so it cannot tell them apart | 10 of 24 | 12 of 24 |
| A sentence with a stop word inside it: taken for a lone stop word | 0 of 12 | 0 of 12 |
| The assistant speaking alone: a stop word heard in the whole recording | 1 of 16 | 0 of 16 |

Hindi model, clean computer voices, 6 clips a word, with the words it is told to expect: "रुको" 6, "रुकिए" 6, "नहीं" 6, "बस" 5; "stop" and "wait" in a Hindi voice 2 and 0, so choose the English model for English words.

The counts of people in live conversations further up, and those of December in the wiki, were made with the Vosk model. They say nothing about this one.

**Not known yet:** how a person's live run goes with this model, how often it stops a reply for a person's ordinary words, a person saying the Hindi words, other accents, and phones.

**Limits.**

- One language at a time: "stop", "wait" and "no" with the English model, रुको, रुकिए, रुक, बस and नहीं with the Hindi one. `interruptWords` and the other built-in words (hey, hold, pause) still depend on Web Speech.
- `vad` mode with `bargeIn`. With `smartBargeIn: false` the reply has already stopped by the time the model answers, so it only reports.
- Its answer comes about half a second after the word ends: a quarter of a second of quiet to know the sound is over, then the check.
- One sound is checked at a time. A sound that ends during a check is not checked.
- It does not know whose voice it hears. A stop word from someone else in the room, or from a television, stops the assistant.
- If the model cannot be loaded, `onStopWordModel` reports `failed` with the reason, the conversation goes on without it, and loading is tried again when the next conversation starts.

### Repeated words — `transcriptDedupe`

| Value                  | Behaviour                                                                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"boundary"` (default) | Keeps what the speaker said, including deliberate repeats ("no no no", "very very good"). Only text repeated where the browser restarted a recognition session is removed. |
| `"aggressive"`         | Behaviour up to 1.0.10: every repeated word or phrase is collapsed, including deliberate ones. Use this if you see duplicated text on a device.   |
| `"off"`                | Text is joined exactly as the browser delivered it.                                                                                               |

Set it on `startTranscription({ transcriptDedupe })` / `initializeSpeechToText`, or on `stt` in the speech-to-speech config.

**`cumulativeFinals`** (default `false`). Some browsers have been reported to repeat everything said so far in each new final result ("hello", "hello how", "hello how are"). With `cumulativeFinals: true`, a final that begins with the whole of the previous one replaces it. Leave it off unless you have seen this on a device: with it on, a speaker who pauses and starts again with the same words ("hello", then "hello how are you") loses the earlier ones. Chrome 158 on Android does not need it (checked on an emulator). When three finals in a row each repeat the one before, the log says "Final results look cumulative" once; that is the sign to turn it on. It is set in the same places as `transcriptDedupe`.

**Sentence markers.** Chrome's recogniser has been seen to put a marker of its speech model, `</S>`, into a result as if it were a word (once, on a Mac with Chrome 159). `<s>` and `</s>`, in capitals or not, are taken out of every result before the transcript is built, in every `transcriptDedupe` mode including `"off"`. The log says "The recogniser's text had a sentence marker in it" once for each turn it happens in (the count starts again when listening starts and when the transcript is cleared), so you can count how often it happens.

### Voice download progress — `onDownloadProgress`

The first use of a voice downloads its model (tens of megabytes). Pass `onDownloadProgress` in the TTS config to show progress; it receives `{ loaded, total, percent }` and is not called once the voice is stored in the browser.

```ts
await tts.initialize({
  voiceId: "hi_IN-navgurukul-medium",
  onDownloadProgress: ({ percent }) => setProgress(percent ?? 0),
});
```

### On-device recognition — `onDeviceRecognition`

By default Chrome sends the audio to a web service to turn it into text, so recognition needs the internet and speech leaves the device. Chrome and Edge 139+ can also do it on the device, once a language pack is installed.

```ts
stt.startTranscription({ language: "en-US", onDeviceRecognition: "prefer" });
```

| Value             | Behaviour                                                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `"off"` (default) | The browser decides. Same as every earlier version.                                                                                   |
| `"prefer"`        | On the device when the browser and language allow it. Otherwise, and if on-device recognition fails mid-session, the browser default. |
| `"require"`       | On the device only. If that is not possible, listening stops with `onError` code `on-device-unavailable`. Audio is never sent out.    |

Things to know:

- **First use downloads a language pack.** Browsers only start that download from a click or key press, so call `startTranscription()` from one. With `"prefer"` the library waits up to 1.5 seconds and then carries on with the browser default; the download continues and the next start uses it. Change that wait with `onDevicePackWaitMs`. A larger value keeps more first sessions on the device but makes the first start slower. `0` never waits, so a session is on-device only when the browser already reports the pack as available; a browser may report an installed pack as "downloadable" until it has been asked for, so `0` can cost you the first session of a page load. With `"require"` it waits for the download.
- **Languages are limited, and the list depends on the platform.** Chrome 159 offered packs for `en-US` and `en-IN` on both Windows and macOS. For `hi-IN` the same Chrome version reported `"unavailable"` on Windows and `"downloadable"` on macOS. So do not hard-code a list; ask the user's own browser before showing the option: `await getOnDeviceRecognitionStatus("hi-IN")` returns `"available"`, `"downloadable"`, `"downloading"`, `"unavailable"` or `"unsupported"`.
- **`onRecognitionSetup`** tells you what a session ended up using: `{ onDevice, onDeviceStatus, microphone }`. Use it to show "works offline" or "language pack downloading".
- **It starts more slowly.** With a real microphone on Chrome 159 (macOS) the on-device recogniser took about 3 seconds to begin listening, and words spoken before that were lost. `startTranscription()` returns at once either way, so show "listening" from `onListeningReady` (below), not from the call.
- Accuracy can differ from the web service. Compare on your own users' speech before making it the default. One small real-microphone check (8 sentences, `en-IN`, Chrome 159 on macOS) gave 18.5% word errors on the device against 22% for the web service, and neither kept a Hinglish sentence.

Set it on `startTranscription({ ... })` / `initializeSpeechToText`, or on `stt` in the speech-to-speech config.

### When the browser is really listening — `onListeningReady`

`startTranscription()` returns before the browser has started listening. Usually the gap is short, but it can be seconds: on-device recognition warming up, a microphone permission prompt the user has not answered, or a slow device. Anything said in the gap is not heard.

```tsx
const stt = useSpeechToText({
  onListeningReady: ({ delayMs, restart, onDevice }) => {
    // The browser reported that it is listening, delayMs after the start.
  },
});

// stt.listening      — a start was asked for
// stt.listeningReady — the browser is listening; show "speak now" from this
```

It fires once for each start and resume, and after each of the library's silent restarts (`restart: true`). `delayMs` is the time nothing was heard: from the start or resume, or for a restart from the moment the previous browser session ended. It is not called if listening is stopped, or fails, before the browser gets there, and a second `startTranscription()` while already listening does nothing.

Browsers end a recognition session by themselves every so often (after a silence, or about once a minute), and the library opens the next one. **`onListeningInterrupted`** fires when that happens and `onListeningReady` follows when the browser is listening again; `listeningReady` is `false` in between. With the web service the gap is short. If you see long gaps (`restart: true` with a large `delayMs`), words are being lost mid-session. `useSpeechToSpeech` takes the same handler; in `vad` mode recognition opens when the voice detector hears speech, so it fires once per utterance and `delayMs` shows how much of the start of each utterance the recogniser missed.

### Managed microphone — `microphone: "managed"` (experimental)

Normally the browser opens its own microphone feed for recognition, and the page cannot configure it. With `microphone: "managed"` the library opens the microphone itself with echo cancellation, noise suppression and gain control, and hands that feed to recognition. Override the settings with `microphoneConstraints`.

```ts
stt.startTranscription({
  language: "en-US",
  onDeviceRecognition: "prefer",
  microphone: "managed",
});
```

**It only takes effect together with on-device recognition**, on desktop Chrome or Edge 135+. Tested on Chrome 159 (Windows) with a recorded clip:

| Session                         | A supplied feed gives                                      |
| ------------------------------- | ---------------------------------------------------------- |
| On-device (`en-US` pack)        | The right text.                                            |
| Chrome's web service (default)  | Empty text. Mozilla's own audio-track demo does the same.  |

The same real-microphone check, with a video playing on the speakers, gave 25% word errors with the managed feed, no better than without it. Treat this option as unproven for echo until someone measures a benefit.

So the library uses the managed feed only when the session is actually on-device. In every other case (on-device off, no language pack, Android, an older browser, or `"prefer"` falling back mid-session) it uses the browser's own microphone and does not open a second feed. `onRecognitionSetup` reports which one a session got. As a safety net, a managed feed that returns two empty results and no text at all is also dropped.

**With the shared microphone.** Speech-to-speech in `vad` mode already starts each Web Speech session on a copy of the VAD's microphone track (`sharedMicrophone`, on by default on desktop). There the managed microphone is not opened: the VAD's stream has echo cancellation on, and a second microphone would undo the sharing. `onRecognitionSetup` then reports `"browser"`. On that path Chrome's web service does return text for a live microphone track (Chrome 159, Windows and macOS); the empty text in the table above was measured with a recorded clip as the feed. Whether a managed feed would also work with the web service has not been measured.

It is marked experimental because it has only been tested with a recorded clip on one browser, not with a real microphone and a speaker playing at the same time, which is the case it is meant for.

### Console logging — `setSpeechLogLevel`

The library prints only warnings and errors to the console by default, and never the transcript. To see the detailed trace while debugging:

```ts
import { setSpeechLogLevel } from "speech-to-speech";

setSpeechLogLevel("debug"); // "silent" | "error" | "warn" (default) | "info" | "debug"
```

The `onLog` handlers are not affected and still receive every message.

### Where assets come from

| Asset                          | Default source                                   | Self-hosting                                                                                  |
| ------------------------------ | ------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| ONNX Runtime WASM, VAD model (speech-to-speech) | Your own app (`/ort/`, `/vad/` via the Vite plugin) | Already self-hosted.                                                              |
| ONNX Runtime WASM (Piper TTS)  | jsDelivr CDN, for the `onnxruntime-web` version you installed | Pass `wasmPaths.onnxWasm`, for example `"/ort/"` when you use the Vite plugin.       |
| Piper phonemizer (WASM + data) | jsDelivr CDN, then kept in the browser Cache API | Pass `wasmPaths` with your own URLs.                                                          |
| NavGurukul's voice (model and pronunciation data) | GitHub Pages, then kept in browser storage | Not configurable yet. |
| Piper voice models             | Hugging Face, then kept in browser storage (OPFS) | Not configurable yet: the download location is fixed in `@realtimex/piper-tts-web`.           |

So a first run needs the network for the phonemizer (unless self-hosted) and for the voice; later runs work from the browser's stored copies.

## API Reference (hooks)

Detailed walkthrough: [Quick Start](#quick-start). Types: import from `speech-to-speech` (`SpeechToSpeechInitConfig`, `TextToSpeechInitConfig`, `SpeechToTextInitConfig`, etc.).

### `useSpeechToText`

| Return field             | Description                                  |
| ------------------------ | -------------------------------------------- |
| `listening`              | React state while Web Speech is active       |
| `listeningReady`         | The browser has reported that it is listening, and has not stopped since (see `onListeningReady`) |
| `transcript`             | Latest interim/final text (mirrors handlers) |
| `words`                  | Heard words from `onWordsUpdate`             |
| `startTranscription(init?)` | Start; optional `SpeechToTextInitConfig`     |
| `stopTranscription()`       | Stop; returns transcript string              |
| `clearTranscription()`   | Clear text                                   |
| `destroyTranscription()` | Tear down (also on unmount)                  |

**Handlers:** `onLog`, `onInterimTranscript`, `onFinalTranscript`, `onSpeakingChange`, `onWordsUpdate`.

**Example — manual stop (`continueOnSilence: true`):**

```tsx
const stt = useSpeechToText({
  onInterimTranscript: (live) => setCaption(live),
  onFinalTranscript: (final) => saveNote(final),
});

stt.startTranscription({ continueOnSilence: true });
// user speaks…
stt.stopTranscription();
```

**Example — silence-triggered final (`continueOnSilence: false`):**

```tsx
const stt = useSpeechToText({
  onFinalTranscript: (final) => sendToBackend(final),
});

stt.startTranscription({ continueOnSilence: false, silenceThresholdMs: 1500 });
```

### `useTextToSpeech`

| Return field                                                | Description                                      |
| ----------------------------------------------------------- | ------------------------------------------------ |
| `initialize(config)`                                        | `await` — loads Piper + configures shared player |
| `speak` / `speakSentences`                                  | Synthesize and enqueue                           |
| `stopSpeaking()`                                            | Stop agent playback                              |
| `prefetchAssets()`                                          | Warm WASM cache                                  |
| `ready`, `initializing`, `isPlaying`, `queueSize`, `isSynthesizing`, `player`, `isReady()` | State + queue access                             |

`autoPlay: true` (recommended) drains the shared queue after each enqueue.

### `useSpeechToSpeech`

Combines STS controls + TTS speak helpers + shared `player` + `isPlaying`. See [useSpeechToSpeech](#usespeechtospeech--full-sts-pipeline-recommended-for-voice-uis) for the full return table and pipeline.

`stopConversation()` stops VAD/STT, cancels pending fillers, and stops TTS playback. `destroy()` releases mic/VAD/STT resources.

### `useSharedAudioPlayer`

| Return      | Description                                                                                                                                                    |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `player`    | `enqueue`, `stopAndClear`, `waitUntilIdle`, `discardAgentAudio`, `discardFillers`, `getAgentQueueSize`, `discardQueuedBefore` (low-level; STS uses the first two for smart barge), `configure`, `addPlayingChangeListener`, … |
| `isPlaying`, `queueSize`, `isSynthesizing` | React state synced from the shared player + synthesis tracker                                                                                                  |

Singleton: one queue for the whole app unless you use `createSharedAudioPlayer()` for a separate instance.

### Speech-to-speech flow

```mermaid
sequenceDiagram
  participant VAD
  participant WS as Web Speech
  participant SDK as useSpeechToSpeech
  participant Q as Shared queue
  participant App as Your LLM + TTS

  VAD->>SDK: voice start
  SDK->>WS: start() + filler timers
  WS-->>SDK: onInterimTranscript
  Note over SDK,Q: filler LLM + TTS → enqueue (paused while speaking)
  VAD->>SDK: voice end
  SDK->>WS: stop()
  WS-->>SDK: final text
  SDK-->>App: onFinalTranscript(text) (immediate)
  App->>App: LLM (parallel)
  SDK->>Q: open playback gate → fillers play
  App->>Q: speakSentences(reply) when ready
```

---

## Interim Transcript Streaming

Get real-time partial results while the user is still speaking. `onInterimTranscript` fires on **every** recognition update (both interim and final results) with the full live transcript — including the text committed from prior silent session rotations — so you can render a continuously-growing caption without any gaps when the browser rotates the underlying Web Speech session.

Pass `onInterimTranscript` to `useSpeechToText` or `useSpeechToSpeech`:

```tsx
const stt = useSpeechToText({
  onFinalTranscript: (finalText) => console.log("Final:", finalText),
  onInterimTranscript: (liveText) => setCaption(liveText),
});

stt.startTranscription({ continueOnSilence: true });
```

For STS, use `sts.interimTranscript` or `onInterimTranscript` on `useSpeechToSpeech`.

---

## TTS Warmup

Prefetch WASM (and optionally the voice model) before the user triggers speech:

```ts
import { prefetchTextToSpeechAssets, useTextToSpeech } from "speech-to-speech";

// At app load, outside any component: fetch the files ahead of time.
void prefetchTextToSpeechAssets({ voiceId: "hi_IN-navgurukul-medium" });

// Later, in a component. The hook's own `initialize` must run before
// `speak`; with the files already fetched it is quick.
function Greeting() {
  const tts = useTextToSpeech();
  const greet = async () => {
    await tts.initialize({ voiceId: "hi_IN-navgurukul-medium" });
    await tts.speak("Hello");
  };
  return <button onClick={greet}>Greet</button>;
}
```

Low-level API: `prefetchTTSModel(voiceId)` from `speech-to-speech/tts`.

---

## Browser Compatibility Check

Gate your UI before attempting to start STT or TTS:

```ts
import { getCompatibilityInfo } from "speech-to-speech";

const { stt, tts, browser } = getCompatibilityInfo();

if (!stt) {
  showBanner(
    `Speech input is not supported in ${browser}. Please use Chrome or Edge.`,
  );
}
if (!tts) {
  showBanner("Text-to-speech is not supported in this browser.");
}
```

---

## Text Cleanup for TTS

Strip HTML, Markdown, and emoji from LLM responses before passing them to synthesis:

```ts
import { cleanTextForTTS } from "speech-to-speech/tts";

const raw = "**Hello** <b>world</b>! Here's a [link](https://example.com) 🎉";
const spoken = cleanTextForTTS(raw);
// → "Hello world Here's a link"

// Or opt-out of individual steps:
const spoken2 = cleanTextForTTS(raw, { removeEmojis: false });
// → "Hello world Here's a link 🎉"
```

---

## Audio Player Status Callbacks

React to playback state changes without polling:

```ts
import { useSharedAudioPlayer } from "speech-to-speech";

// In a component. The hook returns `{ player, isPlaying, ... }`.
const { player } = useSharedAudioPlayer();
player.setStatusCallback((status) => {
  console.log("[TTS]", status);
});
player.setPlayingChangeCallback((isPlaying) => {
  setTTSIndicator(isPlaying);
});
```

---

## Available Piper Voices

Voice models are downloaded automatically on first use (~20-80MB per voice). The Piper package's WASM files (~9MB) are cached automatically and reused across its voices.

| Voice ID                  | Language     | Description                    |
| ------------------------- | ------------ | ------------------------------ |
| `hi_IN-navgurukul-medium` (default) | Hindi, English and both in one sentence | NavGurukul's own voice, Indian accent, 33 MB |
| `en_US-hfc_female-medium` | English (US) | Female, medium quality         |
| `en_US-lessac-medium`     | English (US) | Neutral, medium quality        |
| `en_US-lessac-low`        | English (US) | Neutral, low quality (smaller) |
| `en_US-lessac-high`       | English (US) | Neutral, high quality (larger) |
| `en_GB-alba-medium`       | English (UK) | British accent                 |
| `de_DE-thorsten-medium`   | German       | German voice                   |
| `fr_FR-upmc-medium`       | French       | French voice                   |

See [Piper Voices](https://rhasspy.github.io/piper-samples/) for the complete list.

### NavGurukul's voice

`hi_IN-navgurukul-medium` is used when an app gives no `voiceId`. To keep another voice, name it, as before.

- Write Hindi in Devanagari ("आप कैसे हैं?"). Hindi in English letters ("aap kaise hain") is read as English.
- Write numbers and signs as words where it matters: "25%" and "3 × 4" are not yet read well in Hindi sentences.
- It brings its own pronunciation data (1 MB) and does not use the Piper package's WASM files, so `wasmPaths.piperData` and `wasmPaths.piperWasm` have no effect on it. `wasmPaths.onnxWasm` does.
- It is a first version, chosen by speech-recogniser scores (it heard 98% of the words). People have not rated it yet.

## Browser Compatibility

| Feature                  | Chrome | Firefox | Safari | Edge |
| ------------------------ | ------ | ------- | ------ | ---- |
| STT (Speech Recognition) | ✅     | ❌      | ✅     | ✅   |
| TTS (Piper ONNX)         | ✅     | ✅      | ✅     | ✅   |
| Neural VAD (STS)         | ✅     | ✅\*    | ✅\*   | ✅   |
| Web Audio API            | ✅     | ✅      | ✅     | ✅   |

\* Firefox supports VAD/TTS but not Web Speech STT — use Chrome/Edge/Safari for full speech-to-speech.

**Note:** Speech Recognition API requires Chrome, Safari, or Edge. Firefox does not support the Web Speech API.

## Troubleshooting

### TTS Issues

| Issue                   | Solution                                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Voice not found"       | Check voice ID spelling. Use `hi_IN-navgurukul-medium` for testing.                                                                                           |
| Slow first synthesis    | Normal - voice model (~20MB) and WASM files (~9MB) download on first use. Subsequent calls use cached assets.                                                 |
| Repeated WASM downloads | Ensure `enableWasmCache: true` (default). Check browser Cache API support.                                                                                    |
| No audio output         | Ensure browser supports Web Audio API. Check volume and audio permissions.                                                                                    |
| CORS errors             | Ensure Vite config has proper COOP/COEP headers (see above). For STS fillers/agent LLM, proxy chat API on the **same origin** (sample: `/llm/*` → port 8787). |

### STT Issues

| Issue                              | Solution                                                                                                                                                   |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Speech Recognition not supported" | Use Chrome, Safari, or Edge. Firefox doesn't support Web Speech API.                                                                                       |
| No transcript                      | Check microphone permissions. **STT:** `startTranscription()`. **STS:** `startConversation()` **and** `startTranscription()`.                               |
| Transcript stops (STT hook)        | With `continueOnSilence: true`, Web Speech may rotate silently — use `onInterimTranscript` for live UI; final needs `stopTranscription()`.                    |
| `onFinalTranscript` never fires    | **STT:** `continueOnSilence: true` → call `stopTranscription()`; `false` → speak first, then wait `silenceThresholdMs` after last result. **STS `vad`:** VAD end of utterance. **STS `manual`:** call `pauseTranscription()` or `stopTranscription()`. |
| Duplicated words in final          | Fixed in v0.1.5. If you still see duplicates on a device, set `transcriptDedupe: "aggressive"` (see [Repeated words](#repeated-words--transcriptdedupe)) and report the browser. |
| Works only with internet           | Chrome's default recognition is a web service. Try `onDeviceRecognition: "prefer"` (see [On-device recognition](#on-device-recognition--ondevicerecognition)); it needs Chrome / Edge 139+ and a language pack for the language. |
| Repeated words are missing         | Versions up to 1.0.10 collapsed every repeat ("no no no" → "no"). Later versions keep them by default (`transcriptDedupe: "boundary"`).                    |
| Listening stops with no transcript | Handle `onError` — the microphone was denied or missing, or the browser kept failing (see [Recognition errors](#recognition-errors--onerror)).             |

### VAD / speech-to-speech

| Issue                           | Solution                                                                                                   |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Stuck on “Loading VAD…”         | Ensure `speechAssetsPlugin` is registered and `/ort/` + `/vad/` return 200 in Network tab.                 |
| 404 on `/ort/*` or `/vad/*`     | Run `npm install onnxruntime-web` in the app; reinstall so the plugin can resolve `node_modules`.          |
| Mic never starts                | Call `await startConversation()` then `await startTranscription()` (not only `initialize`). Grant mic permission. |
| Fillers never play              | Ensure `tts.autoPlay: true`; do not `clearSpeaking` on `onFinalTranscript`; wait for VAD end → final.      |
| Agent talks over fillers        | Enqueue agent only in `onFinalTranscript` (after SDK opens playback), not on interim.                      |
| Barge-in kills filler audio     | Use default **`smartBargeIn: true`** (agent-only discard); instant barge (`false`) clears the whole queue. |
| Two voices after a false barge  | Upgrade to **≥ 1.0.6** — duplicate queue playback on resume (fixed).                                       |
| STT runs without user speech    | STS always uses VAD — use `useSpeechToText` for always-on Web Speech without neural VAD.                   |
| SharedArrayBuffer / COEP errors | Set COOP/COEP headers on dev and preview servers (see Vite config).                                        |
| Mic stays on, or listening never starts after the mic was denied | Fixed in the version after 1.0.10. Handle `onError` (`not-allowed`, `audio-capture`, `vad-failed`) — see [Voice detection errors](#voice-detection-errors-speech-to-speech-vad-mode). |

### Dev Server Issues (Vite)

| Issue                                           | Solution                                                                                                                |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| "Module externalized for browser compatibility" | Add `optimizeDeps.include` in Vite config (see above).                                                                  |
| WASM loading errors                             | Ensure COOP/COEP headers are set and `speechAssetsPlugin` is enabled.                                                   |
| Type error on `speechAssetsPlugin` in monorepo  | Cast `as PluginOption` if two copies of `vite` exist (`file:..` link). Published npm installs usually do not need this. |
| Works in production but not dev                 | Clear `.vite` cache: `rm -rf node_modules/.vite`                                                                        |

### Next.js Issues

| Issue                     | Solution                                                                    |
| ------------------------- | --------------------------------------------------------------------------- |
| "window is not defined"   | Use dynamic import inside `useEffect` or `next/dynamic` with `ssr: false`.  |
| "document is not defined" | Same as above - library must only run on client side.                       |
| SharedArrayBuffer errors  | Ensure COOP/COEP headers are set in `next.config.js` (see Next.js section). |
| WASM file not loading     | Check browser console for CORS errors. Verify headers config is applied.    |

## Build & Scripts

```bash
npm run build        # Bundle with tsup (ESM/CJS + d.ts) into dist/
npm run lint         # Type-check with tsc --noEmit
npm test             # Unit tests (Vitest + jsdom)
npm run check:dist   # After a build: verify entry points and that /core has no React import
npm run clean        # Remove dist/
```

Pull requests run all four checks in GitHub Actions (`.github/workflows/ci.yml`).

Working on this repo with Claude Code: `.claude/settings.json` sets the model to Fable at high effort for everyone who opens it.

## Built With

- **[ONNX Runtime Web](https://github.com/microsoft/onnxruntime)** - ML inference engine for WASM
- **[Piper TTS](https://github.com/rhasspy/piper)** - Neural text-to-speech by Rhasspy
- **[@realtimex/piper-tts-web](https://github.com/therealtimex/piper-tts-web)** - Browser wrapper for Piper
- **[Web Speech API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Speech_API)** - Browser speech recognition
- **[@ricky0123/vad-web](https://github.com/ricky0123/vad-web)** - Silero VAD for mic gating in speech-to-speech
- **[Web Audio API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Audio_API)** - Audio processing

## Changelog

### v1.1.0 (not published yet)

**New voice, and a new default.** `hi_IN-navgurukul-medium` reads Hindi, English and mixed sentences with an Indian accent. `useTextToSpeech`, `useSpeechToSpeech` and `TTSLogic` use it when no `voiceId` is given (`voiceId` is now optional). Apps that name a voice keep it. See [NavGurukul's voice](#navgurukuls-voice).

**Upgrading from 1.0.10.** This is a minor version, not a patch, because some defaults change:

| What changes | What to do |
| --- | --- |
| `TTSLogic` without a `voiceId` speaks with NavGurukul's voice, not `en_US-hfc_female-medium`. | `voiceId: "en_US-hfc_female-medium"` for the old voice. |
| `sampleRate` in synthesis results is the voice's own rate (22050 for most voices), not the output device's (often 44100 or 48000). | If you play or save the audio yourself, read `result.sampleRate`; do not assume a fixed rate. Audio sent through the library's player needs no change. |
| Repeated words are kept ("no no no" stays "no no no"). | Nothing, unless you relied on the old collapsing: `transcriptDedupe: "aggressive"`. |
| A denied or missing microphone, an unsupported language, or repeated browser failures stop listening and call `onError`. Before, the library restarted silently for ever. | Handle `onError` and show the user why listening stopped. |
| The console shows only warnings and errors. | `setSpeechLogLevel("debug")` for the old output. |
| Speech-to-speech in `vad` mode has an echo guard: speech during a reply counts as the user's only when the microphone is louder than the assistant's own voice coming back through the loudspeaker. | Nothing, or `echoGuard: false` for the old behaviour. |
| Speech-to-speech in `vad` mode on desktop keeps Web Speech open while waiting for the user (`listenAhead`), so the first words of a turn are heard. Microphone audio therefore reaches the browser's speech service while waiting, not only after speech is detected. `onFinalTranscript` then waits for the browser's last result, at most 0.6 seconds, so that the last word of a turn is not dropped. | Nothing, or `stt: { listenAhead: false }` for the old behaviour. |
| Speech-to-speech in `vad` mode on desktop starts Web Speech on the VAD's microphone stream (`sharedMicrophone`), so that it does not hear the loudspeaker. | Nothing, or `stt: { sharedMicrophone: false }` for the old behaviour. |
| `wasmPaths.onnxWasm` is used when you pass it (it was ignored before). | Check that the URL serves the WASM files of the `onnxruntime-web` version you have installed. |

- **Transcripts keep repeated words.** "no no no" is no longer turned into "no". Only text repeated across a browser recognition restart is removed. New option **`transcriptDedupe`** (`"boundary"` default, `"aggressive"` for the old behaviour, `"off"`).
- **Starting again with the same words keeps them, on Android too.** "hello", a pause, then "hello how are you" gives "hello hello how are you". Up to 1.0.10 the first "hello" was dropped. Merging finals that repeat everything said so far is now a setting, **`cumulativeFinals`**, off by default.
- **`onError`** on `useSpeechToText` / `useSpeechToSpeech`: microphone denied or missing, unsupported language, and repeated browser failures now stop listening and are reported, instead of restarting silently for ever. The STT hook's `listening` goes back to `false`.
- Recognition no longer stays dead when a restarted session fails straight away, or when `start` follows `stop` before the browser has closed the previous session.
- Results that the browser delivers after a session was stopped are no longer counted twice.
- **Voice detection (speech-to-speech `vad` mode) start, stop and failures:**
  - Stopping the conversation while the browser is asking for the microphone no longer leaves the microphone on.
  - After the microphone was denied once, `startTranscription()` no longer reports success while nothing is listening; the next try works.
  - A microphone that could not be opened, or voice detection that could not load, is reported through `onError` instead of only in the console.
  - A microphone that is unplugged, or audio that stops arriving, is recovered; if that fails `onError` reports `audio-capture`.
  - Destroying voice detection that never started no longer throws an unhandled error, and frees its model.
  - New exports from `speech-to-speech/stt`: `describeVadFailure`, type `VadFailure`, and `VADController.onError`.
- **Interrupting the assistant (smart barge-in):**
  - Interruptions in Hindi and other non-Latin scripts are now recognised. Words were counted with Latin letters only, so "नहीं मुझे यह नहीं चाहिए" counted as zero words and the assistant carried on. Numbers count as words too.
  - After a confirmed interruption the rest of the old reply no longer plays. Sentences synthesised while the user was interrupting used to stay in the queue.
  - Speaking while the assistant is between two sentences, with two or more words, is treated as an interruption (see `smartBargeIn`). Before, the rest of the old reply played after the user's new turn.
  - `speak` and `speakSentences` stop queuing a reply once the user has interrupted it, with or without an abort signal.
  - A false alarm cancels fillers not yet made and removes those already queued for it. (One being synthesised at that moment can still play.)
  - A lone short word ("no", "stop", "wait") can now be noticed by the voice detector: in a conversation `vad.minSpeechMs` defaults to 250 instead of 400; set it to 400 for the old behaviour. Over loudspeakers the recogniser still misses the word itself, so on its own it pauses the assistant and does not stop it (see **How fast it reacts** above).
  - New, an experiment, off by default: `stopWordModel`, a small speech model in the page that hears a lone "stop", "wait" or "no" over the assistant's voice, where Web Speech seldom writes it. See **A lone "stop"** above for what it costs and what has been measured. With `quietMoment: true` inside it (also off by default), a lone stop word said while the assistant is silent becomes the user's turn when Web Speech writes nothing for it.
  - New: `interruptWords` (extra single words that interrupt), Hindi stop words built in, `player.discardAgentAudio()`, `player.discardFillers()` and `player.getAgentQueueSize()`. Chinese, Japanese and Thai, written without spaces, are split into words where the browser has `Intl.Segmenter`.
- **`onDeviceRecognition`** (`"off"` default, `"prefer"`, `"require"`): process speech on the device in Chrome / Edge 139+ instead of a web service. `getOnDeviceRecognitionStatus()` and `installOnDeviceRecognition()` check and install the language pack. New `onRecognitionSetup` handler reports what a session is using. New `onError` code `on-device-unavailable`.
- **`onListeningReady`** and **`onListeningInterrupted`** on `useSpeechToText` / `useSpeechToSpeech`, and **`listeningReady`** on the STT hook: the browser has actually started listening (with how long it took), or has stopped while a restart is under way. Starting returns earlier than that, by seconds for on-device recognition.
- The STT hook's `listening` goes back to `false` when the library stops by itself after a silence (`continueOnSilence: false`); it used to stay `true`.
- **`onDevicePackWaitMs`**: how long `"prefer"` waits for a language pack (default 1500, as before).
- **`microphone: "managed"`** (experimental): recognise from an echo-cancelled feed the library opens. Used only for on-device sessions on desktop Chrome / Edge 135+, because Chrome's web service returns no text for a supplied feed; otherwise the browser's own microphone is used.
- **`speech-to-speech/core`**: the same API without the hooks, for apps that do not use React. The main entry is unchanged.
- All entry points (`speech-to-speech`, `/core`, `/react`, `/stt`, `/tts`, ESM and CJS) now share one audio queue, runtime and speech state. Previously each had its own copy.
- **`setSpeechLogLevel`**: the console now shows only warnings and errors by default, and never the transcript. Use `"debug"` for the previous output.
- **TTS could not start on a fresh install** ("No graph was found in the protobuf"): Piper always loaded ONNX Runtime's WASM for one fixed version from a CDN, whatever `onnxruntime-web` version the app had installed. The WASM is now loaded for the installed version, and `wasmPaths.onnxWasm` is honoured when you pass it (it was ignored before). A failed `initialize()` can also be retried without reloading the page.
- **TTS failed the first time in a fresh browser** (the same "No graph was found in the protobuf", a second cause): the voice was opened before its download had finished saving, so the first start read an empty model file and failed, and the second start worked. A voice now counts as downloaded only once the model and its config are saved and read back. A voice left damaged in the browser's storage (a tab closed mid-download, an error page saved in place of the model) is detected and downloaded again; before, that browser failed on every start until its site data was cleared. A download the server refuses now fails with the reason instead of a protobuf error.
- **Voice detection could fail after upgrading `onnxruntime-web`** ("no available backend found"): the Vite plugin told the browser to keep `/ort/` and `/vad/` files for a year, so the old runtime files stayed in use next to the new ones. The dev and preview server now sends them with `no-cache` and an `ETag`, so the browser checks on every load and downloads again only when a file has changed. A browser that already holds the old copies needs its site data cleared once. This covers `vite` and `vite preview` only: in production the copied `/ort/` and `/vad/` files are served by your own host, so do not give them a long cache lifetime there unless their URL changes with each release.
- Checked with `onnxruntime-web` 1.23.2 and 1.31.1 (the version a fresh install brings in December 2026): TTS and voice detection start and run on both.
- **`onDownloadProgress`** in the TTS config for the first-time voice download.
- TTS audio is read straight from Piper's WAV output instead of creating an `AudioContext` per sentence. `sampleRate` in synthesis results is now the voice's own rate (22050 for most voices) rather than the output device's.
- WASM cache: results are kept per URL, a failed download is retried on the next call, and self-hosted `wasmPaths` are no longer copied into memory.
- Packaging: `onnxruntime-web` is declared as the peer dependency it always was (the old `@onnxruntime/web` / `@onnxruntime/node` entries named packages that do not exist); CommonJS consumers get their own type declarations.
- `createOrtEnvironment` / `ensureOrtReady` are marked deprecated: they never configured ONNX Runtime.
- Unit tests and a GitHub Actions check for type-check, tests and build.

### v1.0.10

- **TTS audio state (realtime):** hooks expose **`queueSize`** and **`isSynthesizing`** alongside existing **`isPlaying`**. Imperative **`getSpeechAudioState()`** / **`addSpeechAudioStateListener()`**; **`player.addQueueChangeListener()`** for queue depth only.
- Synthesis tracking covers **`speak` / `speakSentences`** and STS filler Piper calls.

### v1.0.9

- **`useSpeechToText`:** `startTranscript` / `stopTranscript` renamed to **`startTranscription`** / **`stopTranscription`** (aligned with STS). Hook reuses one STT instance across starts so **`preserveTranscriptOnStart`** works when config is set via **`initializeSpeechToText`** (not a fresh `init` every start).
- **STS:** **`startConversation()`** = session only; **`startTranscription()`** starts mic (VAD or manual Web Speech). **`stt.mode: "vad" | "manual"`**. Manual turn end: **`pauseTranscription()`** / **`stopTranscription()`**.
- **Docs:** README updated for session vs listening, manual mode, STT naming, and troubleshooting.

### v1.0.8

- **Filler LLM:** no requests on empty or silent partials; short/long filler timers defer until **`partialTranscriptHasSpeech`** (no placeholder “no transcript yet” payload or silence fallback).
- **Filler prompts:** default short/long system prompts are **conversation-agnostic** (any voice UI). Override via **`shortFillerSystemPrompt`** / **`longFillerSystemPrompt`** on heuristics.
- **Exports:** **`partialTranscriptHasSpeech`**, **`buildFillerLlmUserMessage`**, **`DEFAULT_SHORT_FILLER_SYSTEM_PROMPT`**, **`DEFAULT_LONG_FILLER_SYSTEM_PROMPT`** from the package root.

### v1.0.7

- **Docs:** filler heuristics section covers default behavior, **`getConversationHistory`** for prior-turn context, and when to override system prompts.

### v1.0.6

- **Smart barge (false interrupt):** fixed overlapping agent TTS after a short noise during playback. Resuming no longer started the shared queue twice (`setSpeaking(false)` plus redundant `player.resume()`); **`AudioPlayer`** skips duplicate queue drains and stops any in-flight clip before starting the next.

### v1.0.5

- **`onFinalTranscript`** fires as soon as Web Speech final text is ready (not after filler playback finishes); the speaking gate opens after the handler returns so queued fillers can play while the agent LLM runs in parallel.
- **Filler pipeline (STS):** explicit `beginUtteranceFillers()` on VAD utterance start; `stt.start({ fillers: false })` so timers stay VAD-aligned; filler audio held until final, then shared-queue playback with agent **`speakSentences`** appended after fillers.
- **Smart barge-in (confirm):** `AudioPlayer.discardQueuedBefore()` removes **agent** clips only; filler audio enqueued during the interrupt is kept. Barge transcript baseline so end-of-utterance text does not false-trigger confirm.
- **`pauseMicrophone` / `resumeMicrophone`:** `pauseUtteranceFillers()` / `resumeUtteranceFillers()` (timers only; queued filler audio preserved).
- **Removed `startConversation({ enableTranscriptionByDefault })`** — Web Speech always opens on first validated VAD speech after `startConversation()` (same as default `true` behavior).
- **README:** STS integration checklist, filler playback order, barge/mic pause docs, troubleshooting.

### v1.0.4

- **`startConversation({ enableTranscriptionByDefault })`** — default `true`; `false` kept Web Speech closed until the first VAD speech start (user-first agent flows). _(Superseded in v1.0.5 — option removed; behavior is always “open Web Speech on first validated speech.”)_
- **`pauseMicrophone()` / `resumeMicrophone()`** on STS and STT — hold Web Speech without `onFinalTranscript`; VAD stays on; `micPaused` on `useSpeechToSpeech`; speech over playback lifts the hold for barge-in.
- **`bargeIn`** (default `true`) and **`smartBargeIn`** (default `true`) — pause playback and confirm interrupts (≥2 words or stop/wait/no/hey/hold); **`onBargeIn`** for aborting in-flight agent LLM requests; **`AudioPlayer.pauseKeepingPosition()`** for false barge-in resume.
- **`onMicrophonePauseChange`** handler on `useSpeechToSpeech`.
- **Sample AI interview flow:** `runInterviewStart` in `sample-consumer/components/StsPanel.tsx`, STS-only demo toggle in `StsPanel`.

### v1.0.3

- **React hooks** on the main export: `useSpeechToText`, `useTextToSpeech`, `useSpeechToSpeech`, `useSharedAudioPlayer`, plus imperative `initialize*` / `prefetchTextToSpeechAssets` for advanced use.
- **STS always uses neural VAD**; final transcripts on VAD speech end; Web Speech `continueOnSilence` forced internally.
- **Filler words** via `heuristics` + `onFillerGenerated`; consumer LLM/TTS on `onFinalTranscript`.
- **`speech-to-speech/vite`** — `speechAssetsPlugin` for `/ort/` and `/vad/`.
- **Hook-only consumer docs**; class APIs moved to internal subpaths.

### v0.1.6

- **`STTLogic` — silent session rotation.** Web Speech's internal session end (the ~60s browser timeout, error retries, any spontaneous `end` event) now triggers a fully-silent restart: the library commits the current session into an in-memory transcript and starts a fresh recognition session. `onTranscript` is **not** emitted during rotations, so the consumer sees one uninterrupted listening session.
- **`STTLogic` — dedup-safe transcript model.** The previous `results` concatenation + `collapseRepeats` safety net is replaced by a high-water-mark (`processedFinalCount`) that ingests each `isFinal` result exactly once. This eliminates the duplicate-word/line artifacts that could previously appear in the final transcript.
- **`STTLogic` — new option `continueOnSilence` (default `true`).**
  - `true` → manual-stop mode. `onTranscript` fires only when the consumer calls `stt.stop()`.
  - `false` → silence-triggered mode. `onTranscript` fires (and listening auto-stops) when the user has been silent for `silenceThresholdMs`.
- **`STTLogic` — new option `silenceThresholdMs` (default `1500`).** Silence window used when `continueOnSilence: false`.
- **`onInterimTranscript`** now fires on every recognition update (interim AND final), and always includes the committed transcript from prior silent rotations — UI captions stay gap-free.
- **Deprecated options (accepted for backward compatibility, now no-ops):** `sessionDurationMs`, `interimSaveIntervalMs`. Session rotation is browser-driven, not timer-driven.
- **Observability.** `STTLogic` emits colored `[STT]` console markers on session end, silent restart, and explicit stop, so you can verify behaviour from DevTools without any extra wiring.

### v0.1.5

- **`createSpeechService()`** — Unified service wrapper that wires STT + TTS together with a single ergonomic API. Supports `initializeSTT`, `initializeTTS`, `startListening`, `stopListening`, `speak`, `stopSpeaking`, and `getCompatibilityInfo`.
- **`onInterimTranscript`** — New option in `STTLogic` (and `createSpeechService().initializeSTT()`) to receive real-time partial transcript updates while the user is still speaking.
- **`prefetchTTSModel(voiceId)`** — Pre-warm a Piper voice early in app boot to eliminate cold-start latency on the first `speak()` call.
- **`getCompatibilityInfo()`** — Returns `{ stt, tts, browser }` for browser feature detection and UI gating.
- **`cleanTextForTTS(text, options?)`** — Strips HTML, Markdown, and emoji from text before synthesis. Options: `stripHtml`, `stripMarkdown`, `removeEmojis` (all default `true`).

### v0.1.4

- Automatic WASM caching via the browser Cache API — `piper_phonemize.data` (~9MB) and `piper_phonemize.wasm` are fetched once and reused across sessions.
- `ensureWasmCached`, `isWasmCached`, `clearWasmCache` utility functions.
- `enableWasmCache` and `wasmPaths` options on `TTSLogic` for self-hosted WASM.
- Speech-aware audio player — queue automatically pauses while the user is speaking.

---

## License

AGPL-3.0-or-later. See [LICENSE](LICENSE). (This line said MIT until 1.1.0; `LICENSE`, `package.json` and the source files have said AGPL throughout.)
