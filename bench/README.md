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

So the bench tells you what the library does given a recogniser that behaves as modelled. It does not tell you what Chrome's recogniser returns for real speech, or what a real room or real loudspeakers do. For those there are the real-room test and the voice check at the end of this page: the first plays recorded voices into a real room, the second is run by a person with their own voice.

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
| `own-word` | The assistant's reply begins with a stop word of its own ("Stop.", "Wait.", "No.", "Pause."), nobody speaks, and the recogniser is set to hear the loudspeaker, at each of the echo levels. Says something only with `--stt='{"listenAhead":"always"}'`. Add `--sts='{"echoGuard":false}'` for the case where the echo guard cannot tell whose voice it was. | times it paused itself, times it stopped itself, anything delivered as the user's words |

The echo scenario is harsher than a laptop, where the browser cancels most of the echo, and it is not the same as one.

With the stop-word model on (`--sts='{"stopWordModel":{"modelUrl":"..."}}'`), every try waits for the model, each row records what the model heard (`modelHeard`), and the summary gains two lines per scenario: the tries in which it heard a lone stop word, and those in which it stopped the reply. In every scenario but `stop-word`, and `interrupt` where a sentence begins with a stop word, a stopped reply is a false stop. With `"act":false` the second line counts the replies it would have stopped.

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

## Voice check

A test a person runs with their own voice. The page tells you what to say and when; the library runs on your real microphone, your real loudspeakers or headset, Chrome's own recogniser and the real Piper voice; each try is judged from what the library and Chrome did, and the run ends in one scorecard you can paste into a pull request.

It exists because every finding that mattered in this project came from somebody testing by hand, and tests by hand were not comparable: each tester chose the phrases, counted from the log and wrote the result up in their own way.

```bash
npm run bench:voice -- --yes --label=asha-mac-speakers                      # about 14 minutes
npm run bench:voice -- --yes --label=asha-mac-speakers --tries=2            # about 7 minutes
npm run bench:voice -- --yes --label=asha-mac-speakers --only=1 --tries=10  # each phrase of part 1 ten times
npm run bench:voice -- --yes --label=asha-mac-speakers --only=3,5           # some parts
npm run bench:voice -- --yes --label=asha-always --stt='{"listenAhead":"always"}'
```

`--tries=<n>` sets how often each phrase is said in the parts that repeat their phrases (1, 3, 5 and 6): fewer for a quick look, more for a count that means something. Parts 2 and 4 say each of their phrases once, whatever it is set to. Until 21 December a number above a part's usual one was silently cut down to it, so `--only=1 --tries=10` gave 5 of each phrase, not 10.

### Run it without a person first

```bash
npm run bench:voice -- --yes --robot --label=laptop-robot              # a Windows voice says every phrase
npm run bench:voice -- --yes --robot=f --label=laptop-robot-f --only=1 --tries=10
```

`--robot` runs the same script with nobody at the machine: one of Windows' built-in voices says each phrase through the loudspeakers at the moment the screen would turn green (0.4 s after it; `--robotDelay=<ms>` changes that), and nobody answers the question "did the assistant stop?". The voice is played by another program, so Chrome's echo canceller does not know it and treats it as a voice in the room. `--robot=f` is the second built-in voice; `--robot="<name>"` any installed one. Windows only so far, and English only.

**Do this before you ask anybody for a run.** It costs nobody's time, and it finds what a machine can find: a page that does not load, a part that scores nothing, a change that broke the plain cases. The scorecard and the result file say that a computer voice spoke.

What it cannot stand in for, and why a person's run is still asked for afterwards:

- The voice comes out of the same loudspeaker as the assistant, about as loud. A person sits elsewhere and is usually louder at the microphone than the echo.
- A computer voice is slow, clear and evenly loud. People clip a "stop" short; this does not.
- It is one machine, one microphone and one room. Say which when you quote a number.

What the first runs showed (21 December, one Windows laptop, Chrome 159, a USB microphone, the built-in loudspeakers):

| Part | Computer voice | What to make of it |
| --- | --- | --- |
| 1, quiet answers, defaults | 20 of 20 ("Yes" 10 of 10, "One two three four five" 10 of 10) | The plain case works. A person's run is still the bar. |
| 2, nobody speaks, defaults | 0 of 4 self-stops | As it should be. |
| 4, a sentence over the reply, defaults | 1 of 5 stopped; the reply paused in all 5 | **Not a stand-in for a person.** Chrome wrote nothing for this voice in 4 of 5, also after the reply was paused. People's sentences are written. |
| 3 and 6, stop words over the reply, `listenAhead: "always"` | 0 of 12 and 0 of 6; Chrome wrote none of the 18 | **Not a stand-in for a person.** What it does show: the voice detector called 5 of the 12 never-paused sounds too short, and paused the reply for 4 of the 6 words said twice. |
| 5, small words | 3 of 4 not heard at all | Says little. |

So `--robot` is a real check of parts 1 and 2 and of the page itself, and it is no check of whether a person can interrupt. Ask a person for parts 3 to 6.

One more thing these runs showed. In a first try at part 1, other sound was in the room for about a minute (the loudness readings show it before and after the phrase): Chrome wrote nothing in those five tries in a row, and all five missed. The four tries before and the one after were clean and were delivered. Read the `levels` of a run that misses in a block before you read it as the library's fault.

### Keeping the sound of a run (`--save-audio`)

```bash
npm run bench:voice -- --yes --label=k7-mac --save-audio --only=3,7 --stt='{"listenAhead":"always"}'
```

Off unless you type it. With it, the page keeps two kinds of sound for each try, as the voice detector got them (16 kHz, after the browser's echo cancellation), and the runner writes them as WAV files into `bench/results/audio-<label>/`:

- `…-whole.wav`: from the cue to 2.5 s after it.
- `…-sound1.wav` and so on: each short sound the library cut out after the cue (`VADController.onShortSound`), with 0.3 s from before it. These are the very pieces a model for stop words would be given.

It is there to answer one question: when one stop word does not stop the assistant, is the word still in the sound the library gets? If it is, something that listens to that sound can catch it. If the browser has taken it out, nothing in the library can.

Your voice is personal data and this repository is public. So:

- The page says in red, for the whole run, that sound is being saved and where.
- The files stay on your machine. The tool sends nothing anywhere. `bench/results/` is ignored by git; never commit a file from it.
- Other people in the room may be on the files. Listen to them before you send any to anybody.
- If you are asked for them: they go to one private folder that the project's owner keeps for the maintainers. Never an issue, a pull request, the wiki or a chat channel. You can say no, and you can ask for them to be deleted later.
- The folder holds one run. If you use a label again, the earlier run's sound is moved to `audio-<label>-earlier-<time>/` beside it; delete that when you no longer need it.
- Use a label that is a code, not your name.
- The result file (`voice-<label>.json`) holds the names of the files and none of their sound.

Part 7 is a control for part 3 and runs only when you name it (`--only=7`): the same three words, with the assistant silent. If Chrome writes them there and not over the assistant, it is speaking over the assistant that loses them, not their being short.

Every try's timeline notes each short sound at the microphone (`short-sound 288 ms`), saved or not. Under "no reaction" the scorecard says in how many tries one came after the cue: the detector's model heard something, and the library did nothing with it. It also says in how many the echo guard ignored speech after the cue (`the echo guard ignored speech after the cue`): the detector called the word speech and the guard took it for the assistant's own voice. The guard's line in the timeline gives the numbers it went by. A further line counts the tries in which the guard could not tell whose voice it was, its levels gone with a gap in the microphone's frames, and let the word through (`the echo guard could not tell after a gap in microphone frames`).

Before you run it:

- Use Google Chrome, on the machine and with the microphone and loudspeakers (or headset) you want to know about. Give the run a label that says who and what: it goes into the file names and the scorecard.
- It opens the microphone, and what the microphone hears goes to the browser's speech service for the length of the run, as in any use of the library. That is why it wants `--yes`. No sound is recorded or saved, unless you type `--save-audio`: see "Keeping the sound of a run" above.
- The first run downloads the assistant's voice and needs the internet.
- Keep the Chrome window in front and the room quiet. Chrome's automatic gain control may move the system's microphone volume while it runs: note the value first and put it back afterwards.

What happens:

1. A sound check of half a minute. The assistant says a sentence (you confirm you heard it), then you say one (Chrome must write something down).
2. Six parts. Before each try the screen says what you will say. When it turns green, say it.

| Part | You | Tries | Line on the scorecard | Proposed bar |
| --- | --- | --- | --- | --- |
| 1 | answer "Yes" or "One two three four five" while the assistant is silent | 10 | quiet answers that reached the app with their first word | 9 of 10 |
| 2 | say nothing while the assistant speaks; two of its replies begin with a stop word of its own | 4 | times the assistant stopped itself | at most 0 |
| 3 | say "Stop", "Wait" or "No" over the assistant | 12 | one-word interruptions that stopped it | 10 of 12 |
| 4 | say a sentence over the assistant | 5 | sentence interruptions that stopped it | 4 of 5 |
| 5 | say "Okay" or "Hmm" over the assistant | 4 | small words that wrongly stopped it | at most 0 |
| 6 | say a stop word twice, "Stop stop" or "Wait wait", over the assistant | 6 | stop words said twice that stopped it | none yet |

Part 6 is what people do when the assistant does not listen: they say the word again. It is a part of its own, with a line of its own, so that the line of part 3 still compares with runs made before part 6 existed. It has no bar yet: one person has run it, once (4 of 6). It adds 6 tries and about a minute and a half; with `--tries=2`, 4 tries and about a minute.

3. After each try over the assistant the page asks "Did the assistant stop and stay quiet?". Press Y only when it stopped and did not start again. Press N when it went on talking, and also when it paused for a moment and then spoke again: a pause is not a stop. Press M if you missed the cue (that try is done again). The page cuts the reply off when it asks; that is not a stop either. Your answers are the check on the scoring: the scorecard says how often you and it agreed.

The result is printed, and written to `bench/results/voice-<label>.json` (every try with its timeline, what Chrome wrote, what the library delivered and the loudness readings) and `bench/results/voice-<label>.md` (the scorecard). The scorecard has counts, and for the tries that failed, what Chrome wrote in them (up to 60 characters of each, both ends of a longer text, for example `"top" ×6, nothing ×3`): that is what a fix is made from. If someone else was talking in the room, their words can be in that line. Its heading has your label and the microphone's name as the browser reports it. Read both before you paste the scorecard anywhere public, and edit out what should not be there.

How a try is judged:

- Over the assistant, the cue comes 1.5 s after the reply becomes audible, and the try is watched for a fixed 8 s after the cue (10 s for a sentence), so a word the browser reports late still counts.
- "Stopped" means the library confirmed an interruption and the words it heard include a word you were asked to say. A stop on other words is listed apart: that is the assistant stopping for its own echo, not for you. So is a stop that came only after the reply had carried on.
- A stop word said twice is judged as one stop word is: it counts when the word was heard, once or twice.
- **Say the word once in part 3, even if the assistant goes on.** The page says so at the cue. In the first three runs the tester said it again whenever nothing happened, two to five times in a try, as anyone would. Chrome wrote a stop word said once in none of those 24 tries; the two stops that were counted for part 3 both came after the second saying. So the page now counts how often you spoke after the cue: each stretch of sound at the microphone 12 dB under your own level in the sound check or louder (and at least 6 dB over the assistant's), stretches less than 0.3 s apart being one. A stop that came after you had spoken more often than the words asked for is listed as "stopped only after the tester said it again" and does not count for the line. The line "tries in which the tester said it again" says in how many tries that happened, stopped or not; it is there to read the other lines by, not as a fault. Without the loudness readings (a run with `--fakeMic`) none of this is counted.
- A word Chrome writes in a stop word's place counts as that word: "top" for "stop" (measured in all three runs).
- Your Y or N is compared with one thing only: whether the library confirmed an interruption, which ends the reply for good. A reply that paused and carried on was not interrupted, so N is the answer that agrees.
- For the misses, the scorecard says in how many Chrome never wrote the word down. That separates "the recogniser did not hear it" from "the library had the word and did not act".
- A small word counts only when it registered somewhere (Chrome wrote it, or the reply paused). Silence does not pass for "carried on".
- Words that arrive late from a recogniser the library has already replaced do not count for the try that is running by then. They stay in its timeline as `chrome-late-result`. Result files made before this change have them under "Chrome wrote" of that try.
- A try is left out, with the reason, when the library or Chrome reported an error, the tab was not in front, or the assistant was not audible at the cue. A try is never left out because the microphone looked quiet: the browser's echo canceller can take a real voice out of the stream, and that is a result, not a mistake of the tester's.
- Words are compared without case or punctuation, digits as words, and a few spellings count as the same word ("know" for "no"). That list is reasoned, not measured: add to it when a run shows another spelling.

Reading the scorecard:

- **A stop that came late is not a stop.** When the reply paused, carried on, and was stopped only then (Chrome wrote the word late), the try is listed as "stopped only after it had carried on for a moment" and does not count for its line. Until the evening of 21 December the page could not see a reply carrying on: the library does that by itself, and the page waited for a call that never comes. So no result file made before then has a "resume" in it, and a late stop in one was counted as a stop. One such try is known: in a second tester's rerun of 21 December the line says 5 of 12 where it should say 4 of 12, and the tester's own "no" for that try was the right answer. Scoring an old file again now gets it right, from the second pause.
- **What counts as a second sound in a quiet answer (parts 1 and 7).** After the cue, only a stretch within 12 dB of the loudest one. The sound check can measure you far under your later level, and small room sounds were then counted as you speaking again: in two runs of 23 December one word was counted as 2 to 5 sounds in 15 of 24 tries, and is now in 1. A sound before the cue still counts however soft it is, so the line below can still read high. Over the assistant (parts 3 to 6) nothing is left out: there a soft first saying must count, or the louder second one would earn a hit. Result files made before this change keep the old count.
- **"Tries with other sound at the microphone"** counts tries in which something sounded that cannot be the phrase: a stretch at your level that began before the cue; in a quiet answer, more stretches than the phrase has words; in part 2, any stretch at all. It says how many of those tries went wrong. Somebody talking nearby, a door, a notification. The tries still count: the line is there so that a block of misses is not read as the library's fault before the room has been looked at. Needs the loudness readings.
- **"Was this run made with headphones?"** appears under the heading when the run is saved as "loudspeakers" and the assistant was under -70 dB at the microphone in the sound check. The lowest reading over loudspeakers so far is -67 dB and the one with headphones -74 dB, so the line asks and changes no count. The page no longer has "the loudspeakers" chosen when it opens: Start waits until you have chosen. In a result file made before this change, "loudspeakers" may only mean that nobody changed it.
- **The heading names the code**: the commit the run was made on, with "+changes" when files were changed and not committed. Two runs on different commits are not one sample.
- It gives counts beside a proposed bar and marks a line that misses it. A part without a bar says "none yet" and is never marked. It gives no verdict on the run and always exits 0. On 4 to 12 tries a line near its bar changes sides from one run to the next by chance. The bars are proposals until the team has agreed them and a few runs exist.
- "Cue to the assistant going quiet" includes your reaction time, so compare it between builds on one person, not between people.
- "Chrome noticing speech to its first text" is measured only in tries where Chrome's `speechstart` fell after the cue. It is a lower bound for the conversation bench's `resultLagMs`, which counts from the start of the word.
- The loudness line gives the microphone as the library gets it with the assistant alone and with you alone. When the two are close, the echo canceller has little to work with.

Comparing two settings: run it twice on this branch with the same person, machine and sound output, once as it is and once with `--stt='{"listenAhead":"always"}'`, and compare line by line. The first is how the library behaves by default; the second is the setting in which a single stop word is taken from the recogniser.

Comparing two builds is harder. The four files (`bench/voice.html`, `voice.ts`, `voice.mjs`, `voice-check.ts`) need `bench/browser.mjs` and the player of pull request 10, so the oldest branch they can be copied onto is `feat/shared-microphone`. That branch does not have the fix for the voice's first download (pull request 12, on `main`), and this test starts Chrome with a profile of its own, so the voice may fail to load there with "No graph was found in the protobuf". This branch has `main` merged in for that reason.

**With the stop-word model** (`stopWordModel`, an experiment; see the main README). Give it the addresses of the model and its engine, and say the stop words as in any other run:

```bash
npm run bench:voice -- --yes --label=asha-model --only=3,7 --sts='{"stopWordModel":{"modelUrl":"https://huggingface.co/TelegramMessenger/TinyASR/resolve/cff162d1ec1a8cd3bd18ad1ac893c5718f9a4f98/models/en.tzf.gz","engineUrl":"https://raw.githubusercontent.com/dkaraush/tinyasr/8fe38ebb62eb4a3e20956a19eebe41331d333bcf/web/tinyasr-relaxed.wasm"}}'
```

Those are TinyASR's own copies at fixed versions (35 MB and 1 MB, downloaded once by the test's Chrome); any other copy the page may fetch will do. Each try waits until the model is ready (the first one for the download, at most two minutes). Add `"act":false` next to `modelUrl` for a run in which the model only listens. The scorecard then has two more lines for parts 3 and 6: in how many tries the model heard the word that was said, and in how many it stopped the reply for it. The try's timeline has a `[Stop-word model]` line for every short sound it checked. Run the same parts without `--sts` as well: the pair is the comparison.

Checked with the Vosk model that this option ran until 2 January 2027, as a dry run (`--fakeMic` with a computer voice's "stop", headless Chrome 159, 22 December 2026): with the model the reply stopped in 3 of 3 tries, about 0.6 s after the detector paused it; without it, the same file paused the reply and it carried on in 3 of 3. A file for a microphone has no echo and no room, so this shows that the path works, not how well.

With `"quietMoment":true` inside `stopWordModel`, part 7 (`--only=7`) is the part to run: the scorecard then says in how many tries the model heard the word said in a quiet moment, took it for the turn, and it reached the app. Two more lines count what it costs: tries in which it took a stop word that was not the one said (a turn nobody meant), and words it left alone because other sound had ended less than 0.7 s before them. Both are there, also at 0, once the model has taken or left alone a word in the run; without `quietMoment` they never are.

Other switches: `--lang=hi-IN` asks for Hindi words (रुको, बस, नहीं; the assistant still speaks English; not yet run by anyone); `--voice=` another Piper voice; `--meters=0` opens no extra microphone stream for the loudness readings; `--timeout=40` (minutes). `--fakeMic=<wav>` starts Chrome with that file in place of the microphone, no sound out and nobody at the keys: it shows that the page runs and writes its files, and its numbers mean nothing.

`--mic='{"echoCancellation":false}'` asks the browser for other microphone processing than the library does (it also takes `noiseSuppression` and `autoGainControl`), for every microphone the page opens. It is a test of the browser, not a library setting: the library always asks for all three. The scorecard says what was asked for and what the browser gave. It showed, on one Windows laptop with a computer voice, that echo cancellation is what takes a word said over the assistant down by about 20 dB, and that without it the assistant pauses itself in most tries.

What it cannot tell you:

- It is one person, one machine, one room. Say which when you quote a number.
- It has been run by one person so far (20 Dec 2026, MacBook, built-in mic and speakers, twice). Until more runs exist, treat a surprising line as a possible fault of the test: the result file has the timeline of every try, and your Y and N answers are there to check it against.
- The scoring (`bench/voice-check.ts`) has unit tests (`tests/voice-check.test.ts`). The page has none; it has been run end to end with `--fakeMic` only. Give that switch a 16-bit WAV with a second or more of silence around the word; Chrome plays it round and round. If the loudness line says -120 dB, the file was not heard: on one Mac that was so in the dry runs of 22 December 2026, before the switch for it was added.
