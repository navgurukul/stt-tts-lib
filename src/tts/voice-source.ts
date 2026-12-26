/**
 * Where the Piper voices are downloaded from.
 *
 * The Piper package points at the `main` branch of a Hugging Face repo, so the
 * same version of this library could be given other voice files tomorrow. The
 * address is therefore fixed to one commit of that repo.
 */

/**
 * The commit of `diffusionstudio/piper-voices` the voices come from. It was
 * the newest one, from 5 July 2024, when this was written.
 *
 * Browsers keep a voice by its file name and do not download it again when
 * this changes.
 */
export const VOICES_REVISION = "840e38a7e26d813bd6221b78cfbaefa3585b3f71";

/** The same repo the Piper package uses, at the fixed commit. */
export const VOICES_BASE = `https://huggingface.co/diffusionstudio/piper-voices/resolve/${VOICES_REVISION}`;
