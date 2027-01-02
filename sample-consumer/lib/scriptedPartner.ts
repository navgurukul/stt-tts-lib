/**
 * The demo's built-in reply partner, for when no LLM key is set.
 *
 * It is not a language model. It repeats what it heard, so a tester can see
 * what the recogniser wrote, and on request it reads a text of about a
 * minute and a half, so a tester has a long reply to interrupt. Everything here is a
 * fixed text chosen by simple rules: nothing is sent anywhere.
 *
 * A reply from it comes at once, so a reply time measured with it is not
 * the reply time of an LLM.
 */

/**
 * About a minute and a half of speech with the default voice (about 90 s in
 * one timed run): enough to try stopping it several times.
 */
export const LONG_READING_EN = [
  "Here is a short story, so that you can try to interrupt me.",
  "In a small town near the hills there was a library with only one room.",
  "Every morning a girl called Meera opened its blue door and dusted the shelves.",
  "The library had three hundred books, and Meera knew where each one lived.",
  "One monsoon the roof began to leak, and water dripped onto the lowest shelf.",
  "Meera moved the books to the tables, but the rain did not stop for four days.",
  "So she wrote a note and pinned it to the door.",
  "The note said that every family could take five books home and keep them dry.",
  "By evening the shelves were empty, and the library looked very lonely.",
  "When the sun came back, a carpenter mended the roof, and a painter painted the walls.",
  "Then the families returned, one after another, with the books wrapped in cloth and newspaper.",
  "Not one book was missing.",
  "In fact there were twelve more than before, because some people had added books of their own.",
  "An old farmer brought a book of songs, and a shopkeeper brought a book of maps.",
  "Meera made a new shelf near the window and called it the shelf of gifts.",
  "From that year on, the town kept a habit.",
  "Whenever the first rain fell, people walked to the library, took five books home, and looked after them.",
  "And every year, when the books came back, the shelf of gifts grew a little longer.",
  "That is the end of the story. Thank you for listening.",
].join(" ");

/** The same kind of text in Hindi, for a tester who speaks Hindi. */
export const LONG_READING_HI = [
  "यह एक छोटी कहानी है, ताकि आप मुझे बीच में रोककर देख सकें।",
  "पहाड़ों के पास एक छोटे कस्बे में एक पुस्तकालय था, जिसमें बस एक कमरा था।",
  "हर सुबह मीरा नाम की एक लड़की उसका नीला दरवाज़ा खोलती और अलमारियाँ साफ़ करती।",
  "पुस्तकालय में तीन सौ किताबें थीं, और मीरा को पता था कि कौन सी किताब कहाँ रखी है।",
  "एक बार बरसात में छत टपकने लगी, और पानी सबसे नीचे वाली अलमारी पर गिरने लगा।",
  "मीरा ने किताबें मेज़ों पर रख दीं, पर बारिश चार दिन तक नहीं रुकी।",
  "तब उसने एक पर्ची लिखी और दरवाज़े पर लगा दी।",
  "पर्ची में लिखा था कि हर परिवार पाँच किताबें घर ले जाए और उन्हें सूखा रखे।",
  "शाम तक अलमारियाँ ख़ाली हो गईं, और पुस्तकालय बहुत सूना लगने लगा।",
  "जब धूप निकली, तो एक बढ़ई ने छत ठीक की, और एक रंग वाले ने दीवारें रंग दीं।",
  "फिर परिवार एक एक करके लौटे, किताबें कपड़े और अख़बार में लपेटकर।",
  "एक भी किताब कम नहीं थी।",
  "बल्कि बारह किताबें ज़्यादा थीं, क्योंकि कुछ लोगों ने अपनी किताबें भी साथ रख दी थीं।",
  "एक बूढ़े किसान ने गीतों की किताब दी, और एक दुकानदार ने नक़्शों की किताब दी।",
  "मीरा ने खिड़की के पास एक नई अलमारी बनाई और उसका नाम रखा, तोहफ़ों की अलमारी।",
  "उस साल से कस्बे में एक आदत बन गई।",
  "जब भी पहली बारिश होती, लोग पुस्तकालय आते, पाँच किताबें घर ले जाते, और उनका ध्यान रखते।",
  "और हर साल, जब किताबें लौटतीं, तो तोहफ़ों की अलमारी थोड़ी और लंबी हो जाती।",
  "कहानी यहाँ ख़त्म होती है। सुनने के लिए धन्यवाद।",
].join(" ");

const DEVANAGARI = /[\u0900-\u097F]/;

/** Hindi words a recogniser set to English writes in English letters. */
const HINDI_IN_ENGLISH_LETTERS =
  /\b(kahani|kahaani|sunao|sunaao|padho|padhiye|batao|bataiye|lamba|lambi|mujhe|aap|kya|hai|hain|nahi|nahin|haan|ruko|bolo|boliye|karo|kijiye|namaste)\b/i;

/** Whether the person spoke Hindi, in either script. */
export function looksHindi(text: string): boolean {
  return DEVANAGARI.test(text) || HINDI_IN_ENGLISH_LETTERS.test(text);
}

const LONG_READING_ASKED_EN =
  /\b(story|stories|read|reading|keep talking|keep speaking|kahani|kahaani|sunao|sunaao|padho|padhiye)\b/i;

// "padho" is written two ways in Devanagari (one letter, or a letter and a
// dot below): both are matched.
const LONG_READING_ASKED_HI =
  /(\u0915\u0939\u093E\u0928\u0940|\u0938\u0941\u0928\u093E\u0913|\u0938\u0941\u0928\u093E\u0907\u090F|\u092A(?:\u095D|\u0922\u093C)(?:\u094B|\u093F\u090F))/;

/** Whether the person asked for the long reading. */
export function wantsLongReading(text: string): boolean {
  return LONG_READING_ASKED_EN.test(text) || LONG_READING_ASKED_HI.test(text);
}

/**
 * Words that ask the assistant to be quiet or only agree with it. Said as a
 * whole turn they get one short sentence back, not a new speech to stop.
 */
const SHORT_WORDS = new Set([
  "stop",
  "wait",
  "no",
  "okay",
  "ok",
  "yes",
  "haan",
  "han",
  "ruko",
  "bas",
  "nahi",
  "nahin",
  "रुको",
  "बस",
  "नहीं",
  "हाँ",
  "हां",
  "ठीक",
]);

function isOnlyShortWords(text: string): boolean {
  const words = text
    .toLowerCase()
    .split(/[^a-z\u0900-\u097F]+/)
    .filter(Boolean);
  return (
    words.length > 0 && words.length <= 3 && words.every((w) => SHORT_WORDS.has(w))
  );
}

/**
 * What the built-in partner says to one turn of the person.
 *
 * - Only "stop", "okay", "haan" and the like: one short sentence.
 * - A request for a story or a reading: the long reading, in the language
 *   the person spoke.
 * - Anything else: what it heard, and how to ask for the long reading.
 */
export function scriptedReply(userText: string): string {
  // The reply puts its own full stop after the words it repeats.
  const heard = userText.trim().replace(/[\s.?!\u0964]+$/, "");
  const hindi = looksHindi(heard);

  if (isOnlyShortWords(heard)) {
    return hindi
      ? "ठीक है। जब आप चाहें, आगे बोलिए।"
      : "Okay. Go on whenever you like.";
  }

  if (wantsLongReading(heard)) {
    return hindi ? LONG_READING_HI : LONG_READING_EN;
  }

  if (!heard) {
    return "I did not hear any words. Please say that again.";
  }

  return hindi
    ? `मैंने सुना: ${heard}। मैं इस डेमो का अपना साथी हूँ, कोई भाषा मॉडल नहीं। ` +
        "कहानी सुनाओ कहिए, तो मैं लगभग डेढ़ मिनट तक पढ़ूँगा, और आप मुझे बीच में रोककर देख सकते हैं।"
    : `I heard: ${heard}. I am this demo's built-in partner, not a language model. ` +
        "Say, tell me a story, and I will read for about a minute and a half, so that you can try to interrupt me.";
}
