import { useRef } from "react";

/** Keep handler props fresh without re-subscribing SDK wiring every render. */
export function useLatestRef<T>(value: T) {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}
