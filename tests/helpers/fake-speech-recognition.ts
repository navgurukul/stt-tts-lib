/**
 * Stand-in for the browser's SpeechRecognition, modelled on Chrome:
 * `start()` throws while a session is still open, and a session stays open
 * after `stop()` until the test emits `end`.
 */

type Listener = (event: Event) => void;

export interface FakeResult {
  text: string;
  final: boolean;
}

export class FakeSpeechRecognition {
  static instances: FakeSpeechRecognition[] = [];

  static get last(): FakeSpeechRecognition {
    const instance = FakeSpeechRecognition.instances.at(-1);
    if (!instance) throw new Error("No SpeechRecognition was created");
    return instance;
  }

  lang = "";
  interimResults = false;
  continuous = false;
  maxAlternatives = 1;

  open = false;
  /** `stop()` or `abort()` was called and the session has not ended yet. */
  stopping = false;
  startCalls = 0;
  stopCalls = 0;
  abortCalls = 0;

  private listeners = new Map<string, Set<Listener>>();

  constructor() {
    FakeSpeechRecognition.instances.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  start(): void {
    this.startCalls++;
    if (this.open) {
      throw new DOMException("recognition has already started", "InvalidStateError");
    }
    this.open = true;
  }

  stop(): void {
    this.stopCalls++;
    if (this.open) this.stopping = true;
  }

  abort(): void {
    this.abortCalls++;
    if (this.open) this.stopping = true;
  }

  /** The browser finishes closing every session it was asked to close. */
  static settle(): void {
    for (const instance of FakeSpeechRecognition.instances) {
      if (instance.open && instance.stopping) instance.emitEnd();
    }
  }

  private dispatch(type: string, props: Record<string, unknown> = {}): void {
    const event = Object.assign(new Event(type), props);
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }

  /** The browser reports that audio capture began. */
  emitStart(): void {
    this.dispatch("start");
  }

  /** Deliver the full result list of the current session. */
  emitResults(results: FakeResult[]): void {
    const list = results.map((result) => ({
      isFinal: result.final,
      0: { transcript: result.text },
      length: 1,
    }));
    this.dispatch("result", { results: list, resultIndex: 0 });
  }

  emitError(error: string): void {
    this.dispatch("error", { error });
  }

  /** The browser closed the session. */
  emitEnd(): void {
    this.open = false;
    this.stopping = false;
    this.dispatch("end");
  }
}

export function installFakeSpeechRecognition(): void {
  FakeSpeechRecognition.instances = [];
  (window as unknown as Record<string, unknown>).SpeechRecognition =
    FakeSpeechRecognition;
}
