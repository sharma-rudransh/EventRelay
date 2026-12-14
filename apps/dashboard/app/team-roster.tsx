import { useEffect, useState } from "react";
import { api, ApiError } from "./client";

type Member = { userId: string; name: string; role: string };
type Roster = { items: Member[]; nextAfter: string | null; version: string };
type Cursor = { after?: string; version?: string };

export function TeamRoster({
  root,
  accountId,
  offline,
  resetSession,
  reviewKeys,
}: {
  root: string;
  accountId: string;
  offline: boolean;
  resetSession: () => Promise<void>;
  reviewKeys: () => void;
}) {
  const path = root + "/members";
  const [cursor, setCursor] = useState<Cursor>({});
  const [page, setPage] = useState<Roster | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [notice, setNotice] = useState<React.ReactNode>("");
  const [target, setTarget] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);
  const [retryAt, setRetryAt] = useState(0);
  useEffect(() => {
    if (!retryAt) return;
    const timer = setTimeout(
      () => setRetryAt(0),
      Math.max(0, retryAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [retryAt]);

  function browse(next: Cursor) {
    setPage(null);
    setLoadError(false);
    setConfirm("");
    setCursor(next);
  }
  useEffect(() => {
    const ctrl = new AbortController();
    api<Roster>(
      path + (cursor.after ? "?after=" + encodeURIComponent(cursor.after) : ""),
      "GET",
      undefined,
      AbortSignal.any([ctrl.signal, AbortSignal.timeout(10000)]),
    )
      .then((result) => {
        if (ctrl.signal.aborted) return;
        if (cursor.version && result.version !== cursor.version) {
          setNotice(
            "Membership changed between pages. Review the roster from the beginning.",
          );
          browse({});
        } else setPage(result);
      })
      .catch((error) => {
        if (ctrl.signal.aborted) return;
        if (error instanceof ApiError && [401, 404].includes(error.status))
          void resetSession();
        else setLoadError(true);
      });
    return () => ctrl.abort();
  }, [path, cursor, resetSession]);

  const disabled = !page || saving || offline || retryAt !== 0;
  async function change(action: "add" | "remove", id: string) {
    if (!id || disabled || !page) return;
    setSaving(true);
    setNotice("");
    try {
      const add = action === "add";
      await api(
        add ? path : `${path}/${encodeURIComponent(id)}`,
        add ? "POST" : "DELETE",
        add ? { userId: id } : undefined,
        undefined,
        { rosterVersion: page.version, expectedUser: accountId },
      );
      setTarget("");
      setNotice(
        add ? (
          "Member added."
        ) : (
          <>
            Member removed. Shared API keys remain active until revoked.{" "}
            <button className="link" onClick={reviewKeys}>
              Review API keys
            </button>
          </>
        ),
      );
      browse({});
    } catch (e) {
      if (e instanceof ApiError && e.code === "session_account_mismatch") {
        setPage(null);
        setTarget("");
        setConfirm("");
        setNotice("The signed-in account changed. Review the team again.");
        await resetSession();
        browse({});
      } else if (e instanceof ApiError && e.status === 412) {
        setTarget("");
        setNotice(
          "The roster changed. Review it before making a new decision.",
        );
        browse({});
      } else if (e instanceof ApiError && e.status === 409) {
        setConfirm("");
        setNotice("The last owner cannot be removed.");
      } else if (e instanceof ApiError && e.status === 429) {
        const wait = e.retryAfterSeconds ?? 1;
        setRetryAt(Date.now() + wait * 1000);
        setNotice(
          `Workspace busy. No change was made. Try again after ${wait} ${wait === 1 ? "second" : "seconds"}.`,
        );
      } else if (e instanceof ApiError && e.status === 404) {
        setNotice(
          "Member unavailable. Check the account ID and current roster.",
        );
        browse({});
      } else if (e instanceof ApiError && e.status === 401) {
        void resetSession();
      } else {
        setNotice(
          "Could not confirm the change. Try again here, or refresh the roster to check access.",
        );
      }
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="panel team-roster" aria-label="Team roster">
      <div className="panel-head">
        <h2>Members</h2>
        <button
          disabled={saving}
          onClick={() => {
            setNotice("");
            browse({});
          }}
        >
          Refresh roster
        </button>
      </div>
      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          void change("add", target.trim());
        }}
      >
        <label>
          Teammate’s account ID
          <input
            value={target}
            maxLength={128}
            required
            disabled={saving}
            onChange={(e) => setTarget(e.target.value)}
          />
        </label>
        <button className="primary" disabled={disabled || !target.trim()}>
          Add member
        </button>
      </form>
      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}
      {loadError ? (
        <p role="alert">
          Could not load members. Refresh the roster to try again.
        </p>
      ) : !page ? (
        <p role="status">Loading members…</p>
      ) : (
        <>
          <ul className="team-list">
            {page.items.map((m) => (
              <li key={m.userId}>
                <div
                  className="team-person"
                  data-initial={Array.from(m.name.trim())[0]}
                >
                  <strong>{m.name}</strong>
                  <small>{m.role === "owner" ? "Owner" : "Member"}</small>
                  <code>{m.userId}</code>
                </div>
                {confirm === m.userId ? (
                  <div className="team-confirm">
                    <span>Remove access to this workspace?</span>
                    <button
                      disabled={disabled}
                      onClick={() => void change("remove", m.userId)}
                    >
                      Confirm removal
                    </button>
                    <button disabled={saving} onClick={() => setConfirm("")}>
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    disabled={disabled}
                    aria-label={`Remove ${m.name}`}
                    onClick={() => setConfirm(m.userId)}
                  >
                    Remove
                  </button>
                )}
              </li>
            ))}
          </ul>
          {(cursor.after || page.nextAfter) && (
            <div className="team-pager">
              {cursor.after && (
                <button disabled={saving} onClick={() => browse({})}>
                  First page
                </button>
              )}
              {page.nextAfter && (
                <button
                  disabled={saving}
                  onClick={() =>
                    browse({ after: page.nextAfter!, version: page.version })
                  }
                >
                  Next page
                </button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
