import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    'index': 'src/index.ts',
    'core/index': 'src/core.ts',
    'stt/index': 'src/stt/index.ts',
    'tts/index': 'src/tts/index.ts',
    // The speech worker's script (the `synthesisWorker` option).
    'tts/worker': 'src/tts/synthesis-worker.ts',
    'vite/index': 'src/vite/index.ts',
    'react/index': 'src/consumer/react/index.ts',
  },
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  target: 'es2020',
  outDir: 'dist',
  treeshake: true,
  bundle: true,
  // Share code between the ESM entry points instead of copying it into each.
  // (CJS output is not split; shared state is page-wide either way, see
  // src/internal/global-singleton.ts.)
  splitting: true,
  external: [
    'react',
    'onnxruntime-web',
    'onnxruntime-web/wasm',
    '@ricky0123/vad-web',
    '@realtimex/piper-tts-web',
  ],
  // Keep ORT/VAD as runtime imports so Vite consumers are not served a megabundle
  // with un-analyzable `import(url)` calls from onnxruntime-web.
  esbuildOptions(options) {
    options.sourcesContent = true;
    return options;
  },
  outExtension({ format }) {
    return {
      js: format === 'esm' ? '.mjs' : '.cjs',
    };
  },
});
