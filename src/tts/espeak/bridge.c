// Minimal espeak-ng bridge for the browser: text -> IPA phonemes, clause by clause.
// The output format matches what Piper voices are trained on (see piper1-gpl espeakbridge.c).
#include <espeak-ng/speak_lib.h>
#include <emscripten.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

#define CLAUSE_INTONATION_FULL_STOP 0x00000000
#define CLAUSE_INTONATION_COMMA 0x00001000
#define CLAUSE_INTONATION_QUESTION 0x00002000
#define CLAUSE_INTONATION_EXCLAMATION 0x00003000
#define CLAUSE_TYPE_CLAUSE 0x00040000
#define CLAUSE_TYPE_SENTENCE 0x00080000
#define CLAUSE_PERIOD (40 | CLAUSE_INTONATION_FULL_STOP | CLAUSE_TYPE_SENTENCE)
#define CLAUSE_COMMA (20 | CLAUSE_INTONATION_COMMA | CLAUSE_TYPE_CLAUSE)
#define CLAUSE_QUESTION (40 | CLAUSE_INTONATION_QUESTION | CLAUSE_TYPE_SENTENCE)
#define CLAUSE_EXCLAMATION (45 | CLAUSE_INTONATION_EXCLAMATION | CLAUSE_TYPE_SENTENCE)
#define CLAUSE_COLON (30 | CLAUSE_INTONATION_FULL_STOP | CLAUSE_TYPE_CLAUSE)
#define CLAUSE_SEMICOLON (30 | CLAUSE_INTONATION_COMMA | CLAUSE_TYPE_CLAUSE)

static char *out = NULL;
static size_t out_cap = 0;
static int ready = 0;

EMSCRIPTEN_KEEPALIVE int bc_init(const char *data_dir) {
  if (ready) return 22050;
  int rate = espeak_Initialize(AUDIO_OUTPUT_SYNCHRONOUS, 0, data_dir, 0);
  if (rate > 0) ready = 1;
  return rate;
}

EMSCRIPTEN_KEEPALIVE int bc_set_voice(const char *name) {
  return espeak_SetVoiceByName(name) == EE_OK ? 0 : -1;
}

static void append(const char *s, size_t *len) {
  size_t n = strlen(s);
  if (*len + n + 1 > out_cap) {
    out_cap = (*len + n + 1) * 2 + 256;
    out = (char *)realloc(out, out_cap);
  }
  memcpy(out + *len, s, n);
  *len += n;
  out[*len] = 0;
}

// Returns clauses separated by '\n'; each clause is "<phonemes>\t<terminator>\t<0|1 end of sentence>".
EMSCRIPTEN_KEEPALIVE const char *bc_phonemize(const char *text) {
  size_t len = 0;
  if (!out) { out_cap = 1024; out = (char *)malloc(out_cap); }
  out[0] = 0;
  const void *ptr = text;
  while (ptr != NULL) {
    int terminator = 0;
    const char *ph = espeak_TextToPhonemesWithTerminator(&ptr, espeakCHARS_UTF8, espeakPHONEMES_IPA, &terminator);
    terminator &= 0x000FFFFF;
    const char *t = "";
    if (terminator == CLAUSE_PERIOD) t = ".";
    else if (terminator == CLAUSE_QUESTION) t = "?";
    else if (terminator == CLAUSE_EXCLAMATION) t = "!";
    else if (terminator == CLAUSE_COMMA) t = ",";
    else if (terminator == CLAUSE_COLON) t = ":";
    else if (terminator == CLAUSE_SEMICOLON) t = ";";
    if (ph) append(ph, &len);
    append("\t", &len);
    append(t, &len);
    append((terminator & CLAUSE_TYPE_SENTENCE) == CLAUSE_TYPE_SENTENCE ? "\t1\n" : "\t0\n", &len);
  }
  return out;
}
