import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

export type LogLevel = "info" | "success" | "error" | "warning";

export type LogEntry = {
  id: number;
  time: string;
  message: string;
  level: LogLevel;
};

type LogContextValue = {
  entries: LogEntry[];
  log: (message: string, level?: LogLevel) => void;
  clear: () => void;
};

const LogContext = createContext<LogContextValue | null>(null);

export function LogProvider({ children }: { children: ReactNode }) {
  const [entries, setEntries] = useState<LogEntry[]>([]);

  const log = useCallback((message: string, level: LogLevel = "info") => {
    const time = new Date().toLocaleTimeString();
    console.log(`[${level}] ${message}`);
    setEntries((prev) => [
      ...prev,
      { id: Date.now() + Math.random(), time, message, level },
    ]);
  }, []);

  const clear = useCallback(() => setEntries([]), []);

  const value = useMemo(
    () => ({ entries, log, clear }),
    [entries, log, clear],
  );

  return <LogContext.Provider value={value}>{children}</LogContext.Provider>;
}

export function useLog() {
  const ctx = useContext(LogContext);
  if (!ctx) throw new Error("useLog must be used within LogProvider");
  return ctx;
}
