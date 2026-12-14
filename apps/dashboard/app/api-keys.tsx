"use client";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { KeyRound } from "lucide-react";
import { api, ApiError, inventory, message, ownerAction } from "./client";

type Scope = "events:read" | "events:publish";
type KeyMetadata = {
  id: string;
  name: string;
  scope: Scope;
  createdAt: string;
  revokedAt: string | null;
};

type KeyRequest = { requestId: string; name: string; scope: Scope };
type Issuance = { id: string; token?: string };

export function ApiKeys({
  root,
  accountId,
  offline,
  signingOut,
  resetSession,
}: {
  root: string;
  accountId: string | null;
  offline: boolean;
  signingOut: boolean;
  resetSession: () => Promise<void>;
}) {
  const path = `${root}/keys`;
  // Only the request is kept across navigation/reload in this tab, never its response.
  const storageKey = `key-request:${accountId}:${root}`;
  const [pending, setPending] = useState<KeyRequest | null>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(storageKey) ?? "null");
    } catch {
      return null;
    }
  });
  const [rows, setRows] = useState<KeyMetadata[] | null>(null);
  const listing = useRef<AbortController | null>(null);
  const [after, setAfter] = useState("");
  const [next, setNext] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  // Kept only while this tab of this workspace is mounted.
  const [issued, setIssued] = useState<Issuance | null>(null);
  const concealed = offline || signingOut;
  // An unavailable overview must not prevent recovering an ID for revocation.
  const blocked = busy || signingOut || (offline && !pending);
  const mounted = useRef(false);
  const reveal = useRef(0);
  const conceal = useCallback(() => {
    reveal.current++;
    setIssued((value) => (value?.token ? { id: value.id } : value));
  }, []);
  useLayoutEffect(() => {
    if (concealed) conceal();
  }, [concealed, conceal]);
  useEffect(() => {
    if (!issued?.token) return;
    const timer = setTimeout(conceal, 60_000);
    return () => clearTimeout(timer);
  }, [issued, conceal]);
  useEffect(() => {
    mounted.current = true;
    function visibility() {
      if (document.hidden) conceal();
    }
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("offline", conceal);
    return () => {
      mounted.current = false;
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("offline", conceal);
    };
  }, [conceal]);
  function dismiss() {
    // A late rejection or revocation from a previous visit must not clear a newer request.
    if (!mounted.current) return;
    sessionStorage.removeItem(storageKey);
    setIssued(null);
    setPending(null);
  }
  const loadPage = useCallback(
    (cursor: string) => {
      if (!mounted.current) return;
      listing.current?.abort();
      const ctrl = new AbortController();
      listing.current = ctrl;
      setAfter(cursor);
      setRows(null);
      setLoadError(false);
      setNext(null);
      inventory<KeyMetadata>(
        path,
        cursor,
        AbortSignal.any([ctrl.signal, AbortSignal.timeout(8000)]),
      )
        .then(({ list, next }) => {
          if (!ctrl.signal.aborted) {
            setRows(list);
            setNext(next);
          }
        })
        .catch((error) => {
          if (ctrl.signal.aborted) return;
          conceal();
          if (error instanceof ApiError && [401, 404].includes(error.status))
            void resetSession();
          else setLoadError(true);
        });
    },
    [path, conceal, resetSession],
  );
  useEffect(() => {
    loadPage("");
    return () => listing.current?.abort();
  }, [loadPage]);
  const refresh = () => loadPage(after);
  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (blocked || issued || !accountId) return;
    const form = e.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setActionError("");
    try {
      const attempt = pending ?? {
        requestId: crypto.randomUUID(),
        name: String(data.get("name")).trim(),
        scope: data.get("scope") as Scope,
      };
      if (!attempt.name) {
        setActionError("Enter a key name.");
        return;
      }
      try {
        sessionStorage.setItem(storageKey, JSON.stringify(attempt));
      } catch {
        setActionError(
          "Enable session storage in this tab to create a recoverable key.",
        );
        return;
      }
      setPending(attempt);
      // A retry begun during an outage is ID-only, even if polling recovers
      // before the issuance response and the first request never committed.
      const generation = concealed ? null : reveal.current;
      const result = await api<Issuance>(
        `${root}/key-requests/${attempt.requestId}`,
        "PUT",
        { name: attempt.name, scope: attempt.scope },
        undefined,
        { expectedUser: accountId },
      );
      // A delayed issuance can arrive before the next dashboard poll. Check
      // that the same account still owns this workspace before revealing it.
      let verified = false;
      if (
        result.token &&
        mounted.current &&
        generation === reveal.current &&
        !document.hidden
      ) {
        try {
          const page = await inventory<KeyMetadata>(
            path,
            "",
            undefined,
            accountId,
          );
          if (!mounted.current) return;
          // This authorized read is also the freshest first page. Discard any
          // pre-issuance page still in flight before replacing the list.
          listing.current?.abort();
          setAfter("");
          setRows(page.list);
          setNext(page.next);
          setLoadError(false);
          verified = true;
        } catch (error) {
          if (!mounted.current) return;
          if (
            error instanceof ApiError &&
            [401, 404, 412].includes(error.status)
          ) {
            await resetSession();
            return;
          }
          conceal();
          setActionError(
            "Key created. Account verification failed, so the token was hidden.",
          );
        }
      }
      if (mounted.current)
        setIssued(
          generation === reveal.current && !document.hidden
            ? result
            : { id: result.id },
        );
      if (!verified) loadPage("");
    } catch (error) {
      if (
        error instanceof ApiError &&
        (error.code === "active_key_limit" || error.code === "key_rate_limited")
      ) {
        dismiss();
        setActionError(
          error.status === 429
            ? "Key creation is rate limited. Try again in a minute."
            : "Active key limit reached. Revoke an unused key first.",
        );
        return;
      }
      if (
        error instanceof ApiError &&
        error.status === 400 &&
        ["invalid_key_request", "invalid_request"].includes(error.code ?? "")
      ) {
        dismiss();
        setActionError(
          "Key request rejected. Check the key name and permission, then try again.",
        );
        return;
      }
      if (
        error instanceof ApiError &&
        (error.code === "session_account_mismatch" ||
          error.status === 401 ||
          error.status === 404)
      ) {
        if (mounted.current) await resetSession();
        return;
      }
      setActionError(
        `Could not confirm key creation: ${message(error)}. Retry this request to check or finish it.`,
      );
      refresh();
    } finally {
      setBusy(false);
    }
  }
  async function revoke(id: string) {
    if (busy) return;
    setBusy(true);
    setActionError("");
    try {
      await ownerAction(accountId)(`${path}/${id}`, "DELETE");
      if (issued?.id === id) dismiss();
    } catch (error) {
      if (
        mounted.current &&
        error instanceof ApiError &&
        error.code === "session_account_mismatch"
      ) {
        await resetSession();
        return;
      }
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
          <h2>
            <KeyRound size={18} />
            Create a key
          </h2>
        </div>
        {!issued && (
          <p className="panel-note">
            Give an application one permission. Save the token when it appears.
          </p>
        )}
        {!issued && (
          <form className="inline-form key-form" onSubmit={create}>
            <label>
              Key name
              <input
                name="name"
                required
                maxLength={128}
                defaultValue={pending?.name}
                disabled={busy || !!pending}
                placeholder="e.g. Order publisher"
              />
            </label>
            <label>
              Permission
              <select
                name="scope"
                defaultValue={pending?.scope ?? "events:read"}
                disabled={busy || !!pending}
              >
                <option value="events:read">Read events</option>
                <option value="events:publish">Publish events</option>
              </select>
            </label>
            <button className="primary" disabled={blocked || !accountId}>
              {pending ? "Retry key request" : "Create key"}
            </button>
          </form>
        )}
        {pending && !issued && offline && (
          <p>
            Retrying now shows only the key ID. If the first request never
            arrived, retrying can create a key whose token you cannot save. Wait
            for reconnection or revoke the identified key.
          </p>
        )}
        {!accountId && (
          <p role="alert">
            Reload the workspace to confirm your account before creating a key.
          </p>
        )}
        {issued?.token && !concealed && (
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
            <p>
              Save this token now. It disappears after one minute or when you
              leave this tab.
            </p>
            <button onClick={dismiss} disabled={busy}>
              Dismiss token
            </button>
          </div>
        )}
        {issued && !issued.token && (
          <div className="key-secret">
            <p role="status">
              Key identified: <code>{issued.id}</code>. Its token was returned
              only at creation. If you didn’t save it, revoke this key before
              creating a replacement.
            </p>
            <button onClick={dismiss} disabled={busy}>
              Dismiss result
            </button>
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
          <button onClick={refresh} disabled={busy}>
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
                {issued?.id === k.id && !issued.token && (
                  <small>Recovered key</small>
                )}
                <small>
                  {k.scope === "events:publish"
                    ? "Publish events"
                    : "Read events"}{" "}
                  · <code>{k.id}</code>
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
                  disabled={busy}
                  aria-label={`Revoke ${k.name}, ${k.id}`}
                  onClick={() => void revoke(k.id)}
                >
                  Revoke
                </button>
              )}
            </div>
          ))
        )}
        {after && (
          <button disabled={busy} onClick={() => loadPage("")}>
            Newest keys
          </button>
        )}
        {next && (
          <button disabled={busy} onClick={() => loadPage(next)}>
            Older keys
          </button>
        )}
      </section>
    </div>
  );
}
