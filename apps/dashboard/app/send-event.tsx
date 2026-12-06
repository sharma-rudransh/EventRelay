"use client";
import { useRef, useState, type FormEvent } from "react";
import { api, ApiError, message } from "./client";

export function SendEvent({
  root,
  inspect,
}: {
  root: string;
  inspect: (id: string) => void;
}) {
  const [type, setType] = useState("");
  const [text, setText] = useState("{}");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [accepted, setAccepted] = useState("");
  const sending = useRef(false);
  const pending = useRef<{
    key: string;
    body: { type: string; data: Record<string, unknown> };
  } | null>(null);
  async function send(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (sending.current || accepted) return;
    if (!pending.current) {
      let data;
      try {
        data = JSON.parse(text, (_key, value: unknown) => {
          if (
            typeof value === "number" &&
            (!Number.isFinite(value) ||
              (Number.isInteger(value) && !Number.isSafeInteger(value)))
          )
            throw Error("number");
          return value;
        });
      } catch {
        setError(
          "Enter valid JSON with numbers JavaScript can represent safely.",
        );
        return;
      }
      if (
        !data ||
        typeof data !== "object" ||
        Array.isArray(data) ||
        !type.trim()
      ) {
        setError(
          'Enter an event type and a JSON object, such as {"orderId": 123}.',
        );
        return;
      }
      pending.current = {
        key: crypto.randomUUID(),
        body: { type: type.trim(), data },
      };
    }
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      const { id } = await api<{ id: string }>(
        `${root}/events`,
        "POST",
        pending.current.body,
        undefined,
        pending.current.key,
      );
      setAccepted(id);
    } catch (err) {
      if (err instanceof ApiError && err.status < 500 && err.status !== 429) {
        pending.current = null;
        setError(`Event not accepted: ${message(err)}.`);
      } else if (err instanceof ApiError && err.status === 429) {
        setError(`Please wait before retrying: ${message(err)}.`);
      } else {
        setError(
          "No confirmation received. Retry this submission to check or finish it without sending a second event.",
        );
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  function reset() {
    pending.current = null;
    setAccepted("");
    setError("");
  }
  return (
    <details className="panel send-event">
      <summary>Send event</summary>
      {accepted ? (
        <div className="event-compose">
          <p role="status">
            Event accepted: <code>{accepted}</code>
          </p>
          <div className="compose-actions">
            <button className="primary" onClick={() => inspect(accepted)}>
              Inspect event
            </button>
            <button onClick={reset}>Send another</button>
          </div>
        </div>
      ) : (
        <form className="event-compose" onSubmit={send}>
          <label>
            Event type
            <input
              placeholder="order.created"
              value={type}
              onChange={(e) => setType(e.target.value)}
              maxLength={128}
              required
              readOnly={!!pending.current}
            />
          </label>
          <label>
            Event data (JSON)
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={4}
              spellCheck={false}
              required
              readOnly={!!pending.current}
            />
          </label>
          <p>
            Each enabled subscription matching this event type gets a delivery.
            Without a match, only the event is saved.
          </p>
          {error && <p role="alert">{error}</p>}
          <div className="compose-actions">
            <button className="primary" disabled={busy}>
              {busy
                ? "Publishing…"
                : pending.current
                  ? "Retry submission"
                  : "Publish event"}
            </button>
          </div>
        </form>
      )}
    </details>
  );
}
