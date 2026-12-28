/**
 * Text to the symbols a Piper voice reads, with espeak-ng compiled to
 * WebAssembly. The output is what the voices were trained on: IPA, split into
 * single code points after NFD, clause punctuation kept as its own symbol.
 */

import type { EspeakModule } from "./espeak/espeak.js";

export class Phonemizer {
  private voice = "";

  private constructor(private readonly espeak: EspeakModule) {}

  /** @param data the voice's espeak-ng files: a length, a JSON index, then the files. */
  static async create(data: ArrayBuffer): Promise<Phonemizer> {
    const { default: createEspeak } = await import("./espeak/espeak.js");
    const espeak = await createEspeak();
    const headerLength = new DataView(data).getUint32(0, true);
    const index = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 4, headerLength))) as {
      files: { path: string; offset: number; size: number }[];
    };
    for (const file of index.files) {
      const path = `/espeak-ng-data/${file.path}`;
      espeak.FS.mkdirTree(path.slice(0, path.lastIndexOf("/")));
      espeak.FS.writeFile(path, new Uint8Array(data, 4 + headerLength + file.offset, file.size));
    }
    const rate = espeak.ccall("bc_init", "number", ["string"], ["/espeak-ng-data"]) as number;
    if (!(rate > 0)) throw new Error("espeak-ng did not start");
    return new Phonemizer(espeak);
  }

  /** One list of symbols per sentence. `voice` is an espeak-ng voice name, such as "hi". */
  phonemize(text: string, voice: string): string[][] {
    if (voice !== this.voice) {
      if (this.espeak.ccall("bc_set_voice", "number", ["string"], [voice]) !== 0) {
        throw new Error(`The voice's data has no espeak-ng voice "${voice}"`);
      }
      this.voice = voice;
    }
    const raw = this.espeak.ccall("bc_phonemize", "string", ["string"], [text]) as string;
    const sentences: string[][] = [];
    let current: string[] = [];
    const close = () => {
      if (current.some((symbol) => symbol.trim() && !".,?!;:".includes(symbol))) sentences.push(current);
      current = [];
    };
    for (const line of raw.split("\n")) {
      if (!line) continue;
      const [sounds = "", mark = "", endsSentence] = line.split("\t");
      // "(en)" and "(hi)" mark a change of language. The voice has no symbol for them.
      let clause = sounds.replace(/\([^)]+\)/g, "") + mark;
      if (endsSentence !== "1") clause += " ";
      current.push(...clause.normalize("NFD"));
      if (endsSentence === "1") close();
    }
    close();
    return sentences;
  }
}
