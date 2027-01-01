# Conversation bench

A repeatable test of a spoken conversation in `stt.mode: "vad"`: voice clips are played into a stand-in microphone and the bench scores what the library does with them. It exists so that "the conversation feels right" has numbers that can be compared before and after a change.

```bash
powershell -File bench/make-clips.ps1   # once, Windows: makes the voice clips
node bench/make-clips-mac.mjs           # once, macOS: the same clips in the Mac's voices
npm run bench                           # about 10 minutes, headless Chrome
npm run bench -- --only=turn,pause      # some scenarios
npm run bench -- --stt='{"vad":{"minSilenceMs":800}}' --label=short-silence
```

Other switches: `--echo=-12` feeds the assistant's voice back into the microphone at that level in every scenario (interruptions over a loudspeaker); `--echoLevels=-12` runs the `echo` scenario at one level; `--log=1` adds the library's own log to the result file; `--voices=m`; `--headed` shows the browser.

Needs Node 22 or newer and Google Chrome (`CHROME_PATH` if it is not in the usual place). Results go to `bench/results/<label>.json`.

## What is real and what is a stand-in

| Part | In the bench |
| --- | --- |
| Voice detector (Silero through `vad-web`) | Real |
| Conversation layer, interruptions, the audio player | Real |
| Microphone | Stand-in: a Web Audio graph. No real microphone is opened. |
| Recogniser | Stand-in: scripted from each clip's word timings. Nothing is sent to a speech service. |
| The assistant's voice | Stand-in: recorded clips returned in place of Piper. |
| The user's voice | Computer voices, unless you add recordings (below). |

So the bench tells you what the library does given a recogniser that behaves as modelled. It does not tell you what Chrome's recogniser returns for real speech, or what a real room or real loudspeakers do. For those there is the real-room test at the end of this page, and a person: see the wiki's "Open questions".

## The recogniser model

`model` in `main.ts`, overridable with `--model='{"audioStartMs":0}'`:

| Setting | Default | Meaning | Where the number comes from |
| --- | --- | --- | --- |
| `audioStartMs` | 300 | Time from `start()` until audio is captured. Words said earlier are not heard. | `audiostart` fired 260 and 404 ms after `start()` in two runs, Chrome 159 on Windows. Two runs on one machine. |
| `minHeardFraction` | 0.6 | Share of a word that must be captured for it to be recognised. | Assumed. |
| `resultLagMs` | 300 | Delay before a word appears as an interim result. | Assumed. |
| `finalAfterMs` | 800 | A pause this long makes the words so far final. | Assumed. |
| `stopFlushMs` | 150 | Time from `stop()` to the last result and `end`. | Assumed. |
| `idleEndMs` | 8000 | A session that hears nothing ends by itself. | Assumed. |
| `hearsAssistant` | false | The recogniser also hears the assistant's voice, in full. Worst case for loudspeakers. | A switch, not a measurement. |

If you measure any of these on a real browser, change the default and say how you measured it.

## Scenarios and scores

| Scenario | What happens | Scores |
| --- | --- | --- |
| `answer` | The user answers about 0.3 s and about 0.9 s after the assistant stops. | delivered or not, words lost at the start |
| `stray` | A far voice, too faint for the detector, speaks shortly before the user. | whether its words were delivered as the user's |
| `turn` | The user says a sentence or a one-word answer while the assistant is silent. | delivered or not, words lost at the start, total words lost, delay from end of speech to `onFinalTranscript` |
| `short` | A one-word answer ("yes", "five", "stop", "no") that the voice detector calls too short. The detector's minimum is raised to 700 ms for this scenario, because a computer voice says "yes" slowly enough to pass the real minimum and a person often does not. | delivered or not |
| `pause` | A sentence with a thinking pause of 700, 1000 or 1500 ms in the middle. The pause is silence from the last sound of the first half to the first sound of the second; each row records it as `actualPauseMs`. | cut off (a final transcript arrived during the pause) |
| `stop-word` | "Stop", "wait", "no", "hold on", "pause" 1.5 s into the assistant's reply. | assistant went quiet, after how long; interruption confirmed; did it start talking again. Two score lines: stopped, and stopped only after it had carried on for a moment (the word came late). To model a browser that reports words late, as one live test on a Mac suggests Chrome does for a short word: `--stt='{"listenAhead":"always"}' --model='{"resultLagMs":1800}'`. |
| `interrupt` | A full sentence over the reply. | same |
| `backchannel` | "Okay", "right" over the reply. | should pause and carry on, not count as an interruption |
| `noise` | A burst, claps, a tone, key clicks, a hum over the reply. | should neither pause nor stop the assistant |
| `echo` | The assistant's own voice fed back into the microphone at -6, -12, -20, -30 and -40 dB with nobody speaking, and no echo cancellation. | times it paused itself, times it interrupted itself |
| `own-word` | The assistant's reply begins with a stop word of its own ("Stop.", "Wait.", "No.", "Pause."), nobody speaks, and the recogniser is set to hear the loudspeaker, at each of the echo levels. Says something only with `--stt='{"listenAhead":"always"}'`. Add `--sts='{"echoGuard":false}'` for the case where the echo guard cannot tell whose voice it was. | times it paused itself, times it stopped itself, anything delivered as the user's words. Counted only when the recogniser wrote the stop word (`ownWordWritten` in the row); tries in which it did not, or in which the assistant was never audible, are left out and their number is given |

The echo scenario is harsher than a laptop, where the browser cancels most of the echo, and it is not the same as one.

A `turn` is scored on every final transcript of its session joined together, so a turn delivered in two parts has lost no words; `finals` says how many parts it came in.

Computer voices are easy for the voice detector: they are clear, evenly loud and slow. A maintainer's real-microphone run found the detector missing or confirming late on quick human speech in cases where this bench showed no loss. Read a clean `turn` score as "the logic is right when the detector hears the speech", not as "a person will be heard". The `short` scenario covers one of those cases; the others need a person's voice (see `npm run bench:room` from pull request 10, and the checks each pull request lists).

## Clips on a Mac

`node bench/make-clips-mac.mjs` makes the same 50 clips with macOS' `say`, in the voices Daniel and Samantha. `--m=<voice> --f=<voice>` choose others; `say -v '?'` lists what is installed. Clips of other voices that `meta.json` already lists stay listed.

It was written and unit-tested on Windows, against a stand-in for `say`. Nobody has run it on a Mac yet: the first run there is its test.

Two things differ from the Windows clips, so the numbers do too:

- **The voices.** The numbers quoted in pull requests and in the wiki were made with the two Windows voices. Use Mac-made clips to compare a change before and after on the same clips, not against those numbers.
- **Word timings.** The Windows voice engine reports when each word starts; `say` does not. Without them the bench spreads the words across the speech by their length, as it does for recordings of people. Measured on the 30 Windows clips of more than one word, against the engine's own times: a word's start is off by 54 ms in the middle case, by 200 ms or more for one word in ten, and by 487 ms at worst. One-word clips are not affected (the word spans the whole speech either way). Scores of sentences can move, most of all the words lost at the start of a turn.

## Using recordings of real people

Put 16 kHz mono WAV files in `bench/clips/` and list them in `bench/clips/meta.json`:

```json
[{ "id": "t1_asha", "file": "t1_asha.wav", "kind": "turn", "voice": "asha", "text": "My name is Asha." }]
```

`kind` is one of `turn`, `pre`, `post` (the two halves of a `pause` pair, ids ending `a_<voice>` and `b_<voice>`), `stop`, `interrupt`, `backchannel`, `agent`. Leave `words` out: the bench then spreads the words across the speech by their length. Run with `--voices=asha`. The assistant's reply clips (`kind: "agent"`, voice `f`) must stay.

The clips are not committed to the repository.

## Real-room test

The same library on the real thing: the real microphone, the real loudspeakers and Chrome's own recogniser. Only the voices are recorded clips.

```bash
npm run bench:room -- --yes               # everything, about 15 minutes
npm run bench:room -- --yes --voices=m    # one voice, about 8 minutes
npm run bench:room -- --yes --only=devices,timing
```

Before you run it:

- It opens the microphone and plays voices aloud, and everything the microphone picks up goes to the browser's speech service for the length of the run. That is why it wants `--yes`.
- Loudspeakers on, no headphones, a quiet room, and say nothing while it runs. A person talking shows up in the scores as words nobody played.
- Chrome's automatic gain control moves the system's microphone volume while it runs (here from 84% to 92%). Note the value first and put it back afterwards.
- Run `--only=devices` first. It shows which microphones hear the loudspeakers at all. On the laptop this was written on, the built-in microphone returned silence and the default one was a USB microphone.

How it works: the assistant's clips play through the library's own player, in Chrome. The "user" clips are played by another program (`room-voice.ps1`; `afplay` or `aplay` elsewhere, not yet run by anyone), so Chrome's echo canceller does not know them and treats them as a voice in the room. `room.mjs` decides what happens when and does the scoring; `room.ts` is the page.

| Scenario | What happens | Scores |
| --- | --- | --- |
| `devices` | Every microphone listens to silence, to the assistant and to a voice in the room. | loudness at each microphone |
| `levels` | The same for the default microphone, as it is and as the library gets it (echo cancellation, noise suppression and gain control on). | how much of the assistant's echo the browser removes; the delay of the outside player |
| `timing` | The recogniser is opened and closed ten times. | time from `start()` to audio being captured, and from `stop()` to `end` |
| `turn` | A voice in the room says a turn, with `listenAhead` off and on. | delivered or not, first word lost, words lost, delay to the final text |
| `echo` | The assistant speaks and nobody else does: echo guard off, on, and on with the recogniser open during replies. | times it paused or interrupted itself, anything delivered as the user's words |
| `hears` | The recogniser alone while the assistant plays, then a voice in the room as a check that it was listening. | what it wrote down |
| `hears-own-stream` | The same, with the recogniser given a microphone stream opened the way the library opens its own (echo cancellation, noise suppression and gain control on) through `start(track)`. | what it wrote down |
| `interrupt`, `stop-word`, `backchannel` | A voice in the room speaks 1.5 s into the assistant's reply. | paused, after how long, interruption confirmed, what was heard |

Other switches: `--volume=0.25` plays the assistant quieter, which stands in for a user who is louder at the microphone than the loudspeaker is; `--meters=0` opens no meter streams (and skips `levels`); `--repeat=5` for the two `hears` scenarios; `--runs=20` for `timing`; `--log=1` puts the library's own log and Chrome's own recogniser events (`chrome-...`) in each row's `events`; `--stt='{"sharedMicrophone":false}'` and `--sts='{...}'` add settings to every scenario; `--timeout=30` (minutes) closes the browser if a run hangs; `--label=`. The summary's last line says how many of the library's recogniser sessions were asked to listen on the shared stream and how many opened the microphone themselves.

What it cannot tell you:

- The "user" comes out of the same loudspeaker as the assistant, at the same loudness unless you use `--volume`. A person sits elsewhere and is usually louder at the microphone than the echo. An interruption that fails here at full volume has not been shown to fail for a person.
- The voices are computer voices, and Chrome's recogniser makes more mistakes on them over a loudspeaker than on a person. Read `heard` in the result file before trusting a count of lost words.
- One run is one room, one microphone and one loudspeaker volume. Say which when you quote a number.
