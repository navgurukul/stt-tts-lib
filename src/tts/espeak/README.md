# espeak.js

espeak-ng (commit `724808c5a83f9ef95fdd0db886ba7ba537ff224a`, the one Piper voices are trained with) compiled to
WebAssembly, with the WebAssembly inside the file. It turns text into the sounds a voice model reads. Licence:
GPL-3.0-or-later, © the espeak-ng authors, https://github.com/espeak-ng/espeak-ng.

It holds no language data. Each voice brings its own (`soundsUrl` in `../navgurukul-voices.ts`), because a voice only
sounds right with the pronunciation data it was trained on.

`bridge.c` is the small C file that connects it. To build again, compile espeak-ng with Emscripten as a static library
(no async, mbrola, sonic, pcaudio, klatt or speechplayer), then:

    emcc -Oz bridge.c -I<espeak-ng>/src/include libespeak-ng.a libucd.a -sMODULARIZE=1 -sEXPORT_ES6=1 \
      -sENVIRONMENT=web,worker -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=16MB -sEXPORTED_RUNTIME_METHODS=FS,ccall \
      -sEXPORTED_FUNCTIONS=_bc_init,_bc_set_voice,_bc_phonemize,_malloc,_free \
      -sFILESYSTEM=1 -sSINGLE_FILE=1 -sSINGLE_FILE_BINARY_ENCODE=0 -o espeak.js

and replace `import.meta.url` in the result with `""`, so that it also works in the CommonJS build.
