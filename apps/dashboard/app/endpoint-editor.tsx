import { useEffect, useRef, useState } from "react";
import { ArrowRight, Check, Pencil, Webhook, X } from "lucide-react";
import { CopyId } from "./copy-id";
import { eventName } from "./display";
import { EventTypeField } from "./event-type-field";
import { topics, type Endpoint } from "./endpoint-names";

export function EndpointEditor({
  ep,
  organizationId,
  reviewedRevision,
  name,
  nickname,
  rename,
  owner,
  available,
  blocked,
  busy,
  error,
  subscribe,
  deliveries,
  retire,
  close,
}: {
  ep: Endpoint;
  organizationId: string;
  reviewedRevision?: number;
  name: string;
  nickname?: string;
  rename?: (value: string) => string;
  owner: boolean;
  available: string[];
  blocked: boolean;
  busy: boolean;
  error: string;
  subscribe: (type: string, done: () => void) => void;
  deliveries: () => void;
  retire: () => void;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState("");
  const [problem, setProblem] = useState("");
  const types = topics(ep);
  const changed = ep.revision !== reviewedRevision;
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="endpoint-editor"
      aria-labelledby="endpoint-name"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <header>
        <Webhook size={22} />
        <div>
          <h2 id="endpoint-name">{name}</h2>
          <small>
            {ep.awaitingActivation
              ? "HTTPS setup"
              : ep.verifiedDestination
                ? "Verified HTTPS"
                : "Controlled receiver"}{" "}
            · {ep.enabled ? "Enabled" : "Paused"}
          </small>
        </div>
        {rename && !editing && (
          <button
            className="link"
            aria-label="Rename endpoint"
            title="Rename endpoint"
            onClick={() => {
              setEditing(true);
              setProblem("");
            }}
          >
            <Pencil size={17} />
          </button>
        )}
        <button aria-label="Close endpoint" disabled={busy} onClick={close}>
          <X size={18} />
        </button>
      </header>
      {editing && rename && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const issue = rename(
              String(new FormData(e.currentTarget).get("nickname")).trim(),
            );
            setProblem(issue);
            if (!issue) {
              setEditing(false);
              setNotice("Name saved for this tab.");
            }
          }}
        >
          <label>
            Personal name
            <input
              name="nickname"
              maxLength={48}
              defaultValue={nickname ?? ""}
              placeholder="e.g. Warehouse"
              autoFocus
            />
          </label>
          <small>
            Only for your account in this tab. Leave blank to use the automatic
            name.
          </small>
          <div className="compose-actions">
            <button className="primary">Save name</button>
            <button
              type="button"
              onClick={() => {
                setEditing(false);
                setProblem("");
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      <section>
        <div className="flexrow">
          <h3>Subscribed events</h3>
          <button className="link" onClick={deliveries} disabled={busy}>
            View deliveries <ArrowRight size={15} />
          </button>
        </div>
        <ul>
          {types.map((type) => (
            <li key={type}>
              <Check size={16} />
              {eventName(type)}
            </li>
          ))}
        </ul>
        {owner && ep.revision && (
          <p>
            {ep.verifiedDestination && `${ep.recipient} · `}Revision{" "}
            {ep.revision}
          </p>
        )}
        {ep.awaitingActivation ? (
          <p>Verify and activate this HTTPS receiver before resuming.</p>
        ) : (
          !ep.enabled && (
            <p>Paused. Resume this endpoint to receive new events.</p>
          )
        )}
      </section>
      {owner && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (blocked || !reviewedRevision || changed) return;
            const form = e.currentTarget;
            const type = String(new FormData(form).get("type")).trim();
            setNotice("");
            if (!type || types.includes(type)) {
              setProblem(
                type
                  ? "Already subscribed to this event."
                  : "Choose or enter an event type.",
              );
              return;
            }
            setProblem("");
            subscribe(type, () => {
              form.reset();
              setNotice(`Subscribed to ${eventName(type)}.`);
            });
          }}
        >
          <EventTypeField
            label="Additional event type"
            types={available.filter((t) => !types.includes(t))}
          />
          {changed && (
            <p role="alert">
              Destination changed. Close this panel and review the new revision
              before subscribing.
            </p>
          )}
          <button
            disabled={blocked || !reviewedRevision || changed}
            className="primary"
          >
            Subscribe
          </button>
        </form>
      )}
      {notice && !problem && !error && <p role="status">{notice}</p>}
      {(problem || error) && <p role="alert">{problem || error}</p>}
      <details>
        <summary>Technical details</summary>
        <p>
          Endpoint ID <CopyId label="endpoint" id={ep.id} />
        </p>
        <code>{ep.id}</code>
        <p>
          Organization ID <CopyId label="organization" id={organizationId} />
        </p>
        <code>{organizationId}</code>
        <p>Exact event types</p>
        <code>{types.join(", ")}</code>
      </details>
      {owner && (
        <footer>
          {confirm ? (
            <>
              <h3>Retire {name}?</h3>
              <p>
                This can’t be undone. Waiting deliveries will be canceled.
                Requests already in flight may still arrive. Pause instead to
                finish queued work.
              </p>
              <div className="compose-actions">
                <button onClick={() => setConfirm(false)} disabled={busy}>
                  Cancel
                </button>
                <button className="primary" disabled={blocked} onClick={retire}>
                  Retire endpoint permanently
                </button>
              </div>
            </>
          ) : (
            <button
              className="link"
              disabled={blocked}
              onClick={() => setConfirm(true)}
            >
              Retire this endpoint
            </button>
          )}
        </footer>
      )}
    </dialog>
  );
}
