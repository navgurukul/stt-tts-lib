import type { WasmPaths } from "speech-to-speech/tts";

export type WasmFormConfig = {
  enableWasmCache: boolean;
  wasmBaseUrl: string;
  onnxWasmUrl: string;
};

export function wasmConfigFromForm(form: WasmFormConfig): {
  wasmPaths?: WasmPaths;
  enableWasmCache?: boolean;
} {
  const enableWasmCache = form.enableWasmCache;
  const baseUrl = form.wasmBaseUrl.trim();
  const onnxWasm = form.onnxWasmUrl.trim();

  if (!baseUrl) {
    return { enableWasmCache };
  }

  const wasmPaths: WasmPaths = {
    piperData: `${baseUrl}.data`,
    piperWasm: `${baseUrl}.wasm`,
  };
  if (onnxWasm) {
    wasmPaths.onnxWasm = onnxWasm;
  }

  return { enableWasmCache, wasmPaths };
}
