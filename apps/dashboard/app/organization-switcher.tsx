import { useRef, useState, type FormEvent } from "react";
import { ChevronsUpDown, Users, X } from "lucide-react";
import { AccountId } from "./account-id";
import {
  ApiError,
  createResource,
  inventory,
  shortId,
  type Org,
} from "./client";

type Props = {
  org: Org;
  orgs: Org[];
  compact: boolean;
  accountId: string | null;
  firstPage: boolean;
  morePages: boolean;
  selectOrg: (id: string) => void;
  refreshOrganizations: (preferred?: string) => Promise<void>;
};

export function OrganizationSwitcher({
  org,
  orgs,
  compact,
  accountId,
  selectOrg,
  firstPage,
  morePages,
  refreshOrganizations,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [joining, setJoining] = useState(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const mark = org.name
    .trim()
    .split(/\s+/u)
    .slice(0, 2)
    .map((word) => Array.from(word)[0])
    .join("")
    .toUpperCase();
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const item of orgs) {
    if (names.has(item.name)) duplicates.add(item.name);
    names.add(item.name);
  }
  function chooseMode(join: boolean) {
    setJoining(join);
    setNotice("");
    setError("");
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !accountId) return;
    setNotice("");
    setError("");
    setPending(true);
    try {
      if (!joining) {
        const name = String(
          new FormData(event.currentTarget).get("name"),
        ).trim();
        if (!name) {
          setError("Enter an organization name.");
          return;
        }
        const created = await createResource("/v1/organizations", accountId, {
          name,
        });
        if (created && dialog.current?.open)
          await refreshOrganizations(created.id);
        return;
      }
      const { userId, list, next } = await inventory<Org>(
        "/v1/organizations",
        "",
        undefined,
        accountId,
      );
      if (!dialog.current?.open) return;
      if (
        userId !== accountId ||
        firstPage ||
        morePages ||
        next ||
        !list.some((o) => o.id === org.id && o.role === org.role)
      ) {
        await refreshOrganizations();
        return;
      }
      const known = new Set(orgs.map((o) => o.id));
      const added = list.filter((o) => !known.has(o.id));
      if (added.length || list.length !== orgs.length)
        await refreshOrganizations(added.length === 1 ? added[0].id : org.id);
      else
        setNotice(
          "No new access yet. Ask the owner to add your account, then check again.",
        );
    } catch (e) {
      if (e instanceof ApiError && [401, 412].includes(e.status))
        await refreshOrganizations();
      else
        setError(
          joining
            ? "Could not check your access. Try again."
            : e instanceof ApiError && e.status === 400
              ? "Use a valid organization name of up to 128 characters."
              : e instanceof ApiError && e.code === "organization_limit"
                ? "Organization limit reached."
                : "Could not confirm creation. Retry with the same name in this tab.",
        );
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <div className="org-card" data-hint={compact ? org.name : undefined}>
        <span className="org-mark" aria-hidden="true">
          {mark}
        </span>
        <span className="org-identity sidebar-text">
          <span className="org-name">{org.name}</span>
          <small>{org.role === "owner" ? "Owner" : "Member"}</small>
        </span>
        <ChevronsUpDown
          className="org-arrows sidebar-text"
          size={16}
          aria-hidden="true"
        />
        <select
          aria-label="Organization"
          value={org.id}
          onChange={(event) => {
            if (event.target.value === "add") {
              chooseMode(false);
              setOpen(true);
              dialog.current?.showModal();
            } else selectOrg(event.target.value);
          }}
        >
          {orgs.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
              {duplicates.has(item.name) ? ` · ${shortId(item.id)}` : ""}
            </option>
          ))}
          {firstPage && <option value="first">First organizations</option>}
          {morePages && <option value="next">Next organizations</option>}
          <option value="add">+ Create or join organization</option>
        </select>
      </div>
      <dialog
        ref={dialog}
        className="account-dialog org-dialog"
        aria-labelledby="org-heading"
        onKeyDown={(e) => e.stopPropagation()}
        onClose={() => setOpen(false)}
        onCancel={(e) => {
          if (pending) e.preventDefault();
        }}
      >
        {open && (
          <div className="entry-form">
            <Users size={28} aria-hidden="true" />
            <h2 id="org-heading">
              {joining ? "Join an organization" : "Create an organization"}
            </h2>
            <div className="org-modes">
              <button
                aria-pressed={!joining}
                disabled={pending}
                onClick={() => chooseMode(false)}
              >
                Create
              </button>
              <button
                aria-pressed={joining}
                disabled={pending}
                onClick={() => chooseMode(true)}
              >
                Join
              </button>
            </div>
            <form onSubmit={submit}>
              {joining ? (
                <>
                  <p>
                    Share your account ID with an organization owner. They can
                    add you on the Team page. Then check for access here.
                  </p>
                  {accountId && <AccountId id={accountId} />}
                </>
              ) : (
                <>
                  <p>
                    You’ll own this organization. Its team, endpoints and
                    delivery history are separate from {org.name}.
                  </p>
                  <label>
                    Organization name
                    <input
                      autoFocus
                      required
                      name="name"
                      maxLength={128}
                      autoComplete="off"
                      placeholder="e.g. Northwind Studio"
                    />
                  </label>
                </>
              )}
              {!accountId && (
                <p role="alert">Refresh the page to confirm your account.</p>
              )}
              {error && <p role="alert">{error}</p>}
              {notice && <p role="status">{notice}</p>}
              <button className="primary" disabled={!accountId || pending}>
                {joining
                  ? pending
                    ? "Checking…"
                    : "Check for access"
                  : pending
                    ? "Creating…"
                    : "Create organization"}
              </button>
            </form>
            <button
              aria-label="Close organization settings"
              disabled={pending}
              className="close-account"
              onClick={() => dialog.current?.close()}
            >
              <X size={20} />
            </button>
          </div>
        )}
      </dialog>
    </>
  );
}
