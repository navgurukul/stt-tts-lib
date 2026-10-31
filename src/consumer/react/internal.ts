import { useRef } from "react";

/** Keeps the latest value for stable callbacks wired into the SDK once. */
export function useLatestRef<T>(value: T) {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}
