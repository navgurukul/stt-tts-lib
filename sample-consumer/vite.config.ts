import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type PluginOption } from "vite";
import { speechAssetsPlugin } from "speech-to-speech/vite";

const sampleRoot = path.dirname(fileURLToPath(import.meta.url));

/**
 * Piper TTS + neural VAD (STS) need /ort/ and /vad/ at dev, preview, and build time.
 */
export default defineConfig({
  root: sampleRoot,

  plugins: [
    react(),
    speechAssetsPlugin({ copyForProduction: true }) as PluginOption,
  ],

  server: {
    port: 5173,
    open: true,
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
    fs: {
      allow: [sampleRoot, path.join(sampleRoot, "..")],
    },
    /** Same-origin LLM calls (COEP pages block or fail cross-origin fetch to :8787). */
    proxy: {
      "/llm": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/llm/, ""),
      },
    },
  },

  preview: {
    port: 3000,
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
    proxy: {
      "/llm": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/llm/, ""),
      },
    },
  },

  optimizeDeps: {
    include: ["onnxruntime-web", "@realtimex/piper-tts-web"],
    esbuildOptions: {
      target: "esnext",
    },
  },

  worker: {
    format: "es",
  },

  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "esnext",
    rollupOptions: {
      input: {
        main: path.join(sampleRoot, "index.html"),
        "sts-only": path.join(sampleRoot, "sts-only.html"),
      },
    },
  },

  assetsInclude: ["**/*.wasm", "**/*.onnx"],
});
