"use client";
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type Dispatch,
  type SetStateAction,
} from "react";
import { api, ApiError, message } from "./client";

export type Submission = {
  key: string;
  body: { type: string; data: Record<string, unknown> };
  rejection?: string;
  proxyRefusal?: boolean;
};
export type SubmissionRecovery = {
  userId: string;
  current?: Submission;
  update: Dispatch<SetStateAction<Submission | undefined>>;
};

export function SendEvent({
  root,
  inspect,
  recovery,
  refreshAccount,
}: {
  root: string;
  inspect: (id: string) => void;
  recovery: SubmissionRecovery;
  refreshAccount: () => Promise<void>;
}) {
  const { current: draft, update } = recovery;
  const pending = draft?.rejection ? undefined : draft;
  const [type, setType] = useState(draft?.body.type ?? "");
  const [text, setText] = useState(() =>
    JSON.stringify(draft?.body.data ?? {}),
  );
  const [error, setError] = useState(
    pending
      ? "The previous submission is unconfirmed. Retry to check its outcome."
      : "",
  );
  const [busy, setBusy] = useState(false);
  const [accepted, setAccepted] = useState("");
  const sending = useRef(false);
  const uncertain = useRef(!!pending);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!draft?.rejection) return;
    setError(draft.rejection);
    uncertain.current = false;
    update((current) => (current === draft ? undefined : current));
  }, [draft, update]);
  async function send(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (sending.current || accepted) return;
    let submission = pending;
    if (!submission) {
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
      submission = {
        key: crypto.randomUUID(),
        body: { type: type.trim(), data },
      };
      if (
        new TextEncoder().encode(JSON.stringify(submission.body)).byteLength >
        64 * 1024
      ) {
        setError("Event not sent: reduce the request to 64 KiB or less.");
        return;
      }
      update(submission);
    }
    const attempt = submission;
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      const { id } = await api<{ id: string }>(
        `${root}/events`,
        "POST",
        submission.body,
        undefined,
        { key: submission.key, expectedUser: recovery.userId },
      );
      if (!mounted.current) return;
      update((current) => (current === attempt ? undefined : current));
      setAccepted(id);
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.status === 412 &&
        err.code === "session_account_mismatch"
      ) {
        // Keep the original owner's key: this refusal says nothing about an earlier attempt.
        if (mounted.current) {
          setError("The signed-in account changed. Refreshing the workspace.");
          await refreshAccount();
        }
        return;
      }
      if (
        err instanceof ApiError &&
        err.status === 413 &&
        err.code !== "invalid_request"
      ) {
        // An intermediary's current limit says nothing about an earlier send.
        update((current) =>
          current !== attempt
            ? current
            : uncertain.current
              ? { ...attempt, proxyRefusal: true }
              : {
                  ...attempt,
                  rejection:
                    "Request too large for the proxy. Reduce the event size and try again.",
                },
        );
        return;
      }
      // These API responses reject this exact payload before it can be accepted.
      // Update its scoped draft even if another workspace is now on screen.
      if (
        err instanceof ApiError &&
        ((err.status === 400 &&
          ["invalid_event_request", "invalid_request"].includes(
            err.code ?? "",
          )) ||
          (err.status === 413 && err.code === "invalid_request"))
      ) {
        const rejection =
          err.status === 413
            ? "Event not accepted: reduce the request to 64 KiB or less."
            : `Event not accepted: ${message(err)}. Edit the payload and try again.`;
        update((current) =>
          current === attempt ? { ...attempt, rejection } : current,
        );
        return;
      }
      if (!mounted.current) return;
      if (err instanceof ApiError && err.status < 500 && err.status !== 429) {
        if (uncertain.current) {
          setError(
            `Retry refused: ${message(err)}. The original submission is still unconfirmed. Retry with the same account once access is restored.`,
          );
        } else {
          update((current) => (current === attempt ? undefined : current));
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
              readOnly={!!pending}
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
              readOnly={!!pending}
            />
          </label>
          <p>
            Each enabled subscription matching this event type gets a delivery.
            Without a match, only the event is saved.
          </p>
          {error && <p role="alert">{error}</p>}
          {pending?.proxyRefusal && (
            <>
              <p role="alert">
                The proxy refused the request size. The original submission is
                still unconfirmed. Check the event and receiver history before
                starting over.
              </p>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (
                    !window.confirm(
                      "Discard this retry? Sending again with a new key may duplicate an accepted event.",
                    )
                  )
                    return;
                  update((current) =>
                    current === pending ? undefined : current,
                  );
                  reset();
                }}
              >
                Discard retry and edit
              </button>
            </>
          )}
          <div className="compose-actions">
            <button className="primary" disabled={busy}>
              {busy
                ? "Publishing…"
                : pending
                  ? "Retry submission"
                  : "Publish event"}
            </button>
          </div>
        </form>
      )}
    </details>
  );
}
