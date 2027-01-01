/**
 * Render a React hook in jsdom, without a testing library: one component
 * that calls the hook and keeps what it returned.
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

// React warns about state updates outside `act` unless it is told that
// this is a test environment.
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

export { act };

export function renderHook<T>(useHook: () => T): {
  /** What the hook returned on its latest render. */
  readonly current: T;
  unmount: () => void;
} {
  let latest: T | undefined;
  function Probe(): null {
    latest = useHook();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => {
    root.render(createElement(Probe));
  });
  return {
    get current(): T {
      return latest as T;
    },
    unmount: () => {
      act(() => {
        root.unmount();
      });
    },
  };
}
