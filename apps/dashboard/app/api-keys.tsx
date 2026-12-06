"use client";
import { useEffect, useState, type FormEvent } from "react";
import { KeyRound } from "lucide-react";
import { api, message } from "./client";

type Scope = "events:read" | "events:publish";
type KeyMetadata = {
  id: string;
  name: string;
  scope: Scope;
  createdAt: string;
  revokedAt: string | null;
};

export function ApiKeys({ root, offline }: { root: string; offline: boolean }) {
  const path = `${root}/keys`;
  const [rows, setRows] = useState<KeyMetadata[] | null>(null);
  const [revision, setRevision] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  // Kept only while this tab of this workspace is mounted.
  const [issued, setIssued] = useState<{ id: string; token: string } | null>(
    null,
  );
  useEffect(() => {
    const ctrl = new AbortController();
    setRows(null);
    setLoadError(false);
    api<KeyMetadata[]>(
      path,
      "GET",
      undefined,
      AbortSignal.any([ctrl.signal, AbortSignal.timeout(8000)]),
    )
      .then((keys) => {
        if (!ctrl.signal.aborted) setRows(keys);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setLoadError(true);
      });
    return () => ctrl.abort();
  }, [path, revision]);
  const refresh = () => setRevision((value) => value + 1);
  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || issued || offline) return;
    const form = e.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setActionError("");
    try {
      const { id, token } = await api<{ id: string; token: string }>(
        path,
        "POST",
        { name: data.get("name"), scope: data.get("scope") },
      );
      setIssued({ id, token });
      form.reset();
      refresh();
    } catch (error) {
      setActionError(
        `Could not confirm key creation: ${message(error)}. Check the list before trying again.`,
      );
      refresh();
    } finally {
      setBusy(false);
    }
  }
  async function revoke(id: string) {
    if (busy || offline) return;
    setBusy(true);
    setActionError("");
    try {
      await api(`${path}/${id}`, "DELETE");
      if (issued?.id === id) setIssued(null);
    } catch (error) {
      setActionError(`Could not confirm revocation: ${message(error)}.`);
    } finally {
      refresh();
      setBusy(false);
    }
  }
  return (
    <div className="key-management">
      <section className="panel">
        <div className="panel-head">
          <h2>Create a key</h2>
        </div>
        <form className="inline-form key-form" onSubmit={create}>
          <label>
            Key name
            <input
              name="name"
              required
              maxLength={128}
              placeholder="e.g. Order publisher"
            />
          </label>
          <label>
            Permission
            <select name="scope" defaultValue="events:read">
              <option value="events:read">Read events</option>
              <option value="events:publish">Publish events</option>
            </select>
          </label>
          <button className="primary" disabled={busy || offline || !!issued}>
            Create key
          </button>
        </form>
        {issued && (
          <div className="key-secret">
            <label>
              New API key
              <input
                readOnly
                autoComplete="off"
                value={issued.token}
                onFocus={(e) => e.currentTarget.select()}
              />
            </label>
            <p>Save this token now. You won’t be able to view it again.</p>
            <button onClick={() => setIssued(null)}>Dismiss token</button>
          </div>
        )}
      </section>
      {actionError && (
        <p className="notice" role="alert">
          {actionError}
        </p>
      )}
      <section className="panel" aria-label="Organization keys">
        <div className="panel-head">
          <h2>Organization keys</h2>
          <button onClick={refresh} disabled={busy || offline}>
            Refresh list
          </button>
        </div>
        {loadError ? (
          <p className="empty" role="alert">
            Couldn’t load keys. Refresh the list to try again.
          </p>
        ) : !rows ? (
          <p className="empty" role="status">
            Loading keys…
          </p>
        ) : !rows.length ? (
          <p className="empty">No API keys yet.</p>
        ) : (
          rows.map((k) => (
            <div className="endpoint" key={k.id}>
              <KeyRound size={18} aria-hidden="true" />
              <span>
                <strong>{k.name}</strong>
                <small>
                  {k.scope} · <code>{k.id}</code>
                </small>
                <small>
                  Created {new Date(k.createdAt).toLocaleString()}
                  {k.revokedAt
                    ? ` · Revoked ${new Date(k.revokedAt).toLocaleString()}`
                    : " · Active"}
                </small>
              </span>
              {!k.revokedAt && (
                <button
                  disabled={busy || offline}
                  aria-label={`Revoke ${k.name}`}
                  onClick={() => void revoke(k.id)}
                >
                  Revoke
                </button>
              )}
            </div>
          ))
        )}
      </section>
    </div>
  );
}
