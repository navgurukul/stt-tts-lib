// Vite bundles this entry of the library as a worker of its own. It is kept
// in a file of its own so that the form's code can be loaded without Vite.
import SpeechWorker from "speech-to-speech/tts-worker?worker";

/** For the library's `synthesisWorker` option: the voice is made in this worker. */
export const makeSpeechWorker = (): Worker => new SpeechWorker();
