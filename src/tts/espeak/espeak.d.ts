/** The parts of the compiled espeak-ng module that phonemizer.ts uses. */
export interface EspeakModule {
  FS: {
    mkdirTree(path: string): void;
    writeFile(path: string, data: Uint8Array): void;
  };
  ccall(name: string, returns: string | null, argTypes: string[], args: unknown[]): unknown;
}
declare const createEspeak: (options?: Record<string, unknown>) => Promise<EspeakModule>;
export default createEspeak;
