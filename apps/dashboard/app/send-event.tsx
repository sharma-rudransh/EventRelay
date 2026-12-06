"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError, message } from "./client";

export type Submission = {
  key: string;
  body: { type: string; data: Record<string, unknown> };
};
export type SubmissionRecovery = {
  submissions: Map<string, Submission>;
  scope: string;
};

export function SendEvent({
  root,
  inspect,
  recovery,
}: {
  root: string;
  inspect: (id: string) => void;
  recovery?: SubmissionRecovery;
}) {
  const [restored] = useState(() => recovery?.submissions.get(recovery.scope));
  const [type, setType] = useState(restored?.body.type ?? "");
  const [text, setText] = useState(() =>
    JSON.stringify(restored?.body.data ?? {}),
  );
  const [error, setError] = useState(
    restored
      ? "The previous submission is unconfirmed. Retry to check its outcome."
      : "",
  );
  const [busy, setBusy] = useState(false);
  const [accepted, setAccepted] = useState("");
  const sending = useRef(false);
  const pending = useRef<Submission | null>(restored ?? null);
  const uncertain = useRef(!!restored);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  function forget(submission: Submission) {
    if (recovery && recovery.submissions.get(recovery.scope) === submission)
      recovery.submissions.delete(recovery.scope);
  }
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
      recovery?.submissions.set(recovery.scope, pending.current);
    }
    const submission = pending.current;
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      const { id } = await api<{ id: string }>(
        `${root}/events`,
        "POST",
        submission.body,
        undefined,
        submission.key,
      );
      if (!mounted.current) return;
      forget(submission);
      setAccepted(id);
    } catch (err) {
      if (!mounted.current) return;
      if (err instanceof ApiError && err.status < 500 && err.status !== 429) {
        if (uncertain.current) {
          setError(
            `Retry refused: ${message(err)}. The original submission is still unconfirmed. Retry with the same account once access is restored.`,
          );
        } else {
          forget(submission);
          pending.current = null;
          setError(`Event not accepted: ${message(err)}.`);
        }
      } else if (err instanceof ApiError && err.status === 429) {
        setError(`Please wait before retrying: ${message(err)}.`);
      } else {
        uncertain.current = true;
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
    uncertain.current = false;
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
