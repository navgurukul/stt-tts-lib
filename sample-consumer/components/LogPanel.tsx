import { useLog } from "../context/LogContext";

export function LogPanel() {
  const { entries, clear } = useLog();

  return (
    <div className="card">
      <h2>📊 Logs</h2>
      <div className="log">
        {entries.length === 0 ? (
          <div className="log-entry info">No logs yet.</div>
        ) : (
          entries.map((e) => (
            <div key={e.id} className={`log-entry ${e.level}`}>
              [{e.time}] {e.message}
            </div>
          ))
        )}
      </div>
      <div className="button-group">
        <button type="button" className="btn-secondary" onClick={clear}>
          Clear Log
        </button>
      </div>
    </div>
  );
}
