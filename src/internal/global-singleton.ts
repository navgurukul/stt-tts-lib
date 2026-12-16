/**
 * Page-wide singleton registry.
 *
 * The package ships several entry points (`speech-to-speech`, `/core`, `/react`,
 * `/stt`, `/tts`) in both ESM and CJS. A bundler can load more than one of
 * those files on the same page, and a plain module-level `const` would then
 * exist once per file: two audio queues, two runtimes, two speech states.
 *
 * Keeping shared state on `globalThis` under a `Symbol.for` key gives every
 * copy of the library the same objects, whichever entry point created them.
 *
 * The key carries a version (`v1`). Bump it whenever the shape of a stored
 * object changes incompatibly, so two different releases loaded on one page
 * do not share objects they disagree about.
 */

const REGISTRY_KEY = Symbol.for("speech-to-speech.singletons.v1");

type Registry = Map<string, unknown>;

function getRegistry(): Registry {
  const scope = globalThis as unknown as Record<symbol, Registry | undefined>;
  let registry = scope[REGISTRY_KEY];
  if (!registry) {
    registry = new Map<string, unknown>();
    scope[REGISTRY_KEY] = registry;
  }
  return registry;
}

/** Return the shared value for `name`, creating it on first use. */
export function globalSingleton<T>(name: string, create: () => T): T {
  const registry = getRegistry();
  if (!registry.has(name)) {
    registry.set(name, create());
  }
  return registry.get(name) as T;
}
