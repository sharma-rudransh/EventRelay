import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "./client";

export function EventPayload({
  root,
  eventId,
  accountId,
  resetSession,
}: {
  root: string;
  eventId: string;
  accountId: string;
  resetSession: () => Promise<void>;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [text, setText] = useState("");
  const [failed, setFailed] = useState(false);

  function clear() {
    pending.current?.abort();
    setText("");
    setFailed(false);
  }
  useEffect(() => {
    function hide() {
      if (document.hidden && details.current) {
        details.current.open = false;
        clear();
      }
    }
    document.addEventListener("visibilitychange", hide);
    return () => {
      pending.current?.abort();
      document.removeEventListener("visibilitychange", hide);
    };
  }, []);

  async function load() {
    clear();
    if (!details.current?.open || document.hidden) return;
    const ctrl = new AbortController();
    pending.current = ctrl;
    try {
      const result = await api<{ id: string; data: unknown }>(
        `${root}/events/${eventId}/payload`,
        "GET",
        undefined,
        AbortSignal.any([ctrl.signal, AbortSignal.timeout(10000)]),
        { expectedUser: accountId },
      );
      if (ctrl.signal.aborted || !details.current?.open || document.hidden)
        return;
      if (result.id !== eventId || result.data === undefined) {
        setFailed(true);
        return;
      }
      setText(JSON.stringify(result.data, null, 2));
    } catch (error) {
      if (ctrl.signal.aborted) return;
      if (error instanceof ApiError && [401, 412].includes(error.status)) {
        void resetSession();
        return;
      }
      setFailed(true);
    }
  }
  return (
    <details ref={details} onToggle={() => void load()}>
      <summary>Event payload</summary>
      {text ? (
        <pre>{text}</pre>
      ) : failed ? (
        <p role="alert">
          Payload unavailable.{" "}
          <button onClick={() => void load()}>Retry</button>
        </p>
      ) : (
        <p role="status">Loading payload…</p>
      )}
    </details>
  );
}
