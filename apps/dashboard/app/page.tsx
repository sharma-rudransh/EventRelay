"use client";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { Activity, ArrowRight, Waypoints, Webhook, Radio } from "lucide-react";
import { Workspace } from "./workspace";
import { AccountId } from "./account-id";
import { api, ApiError, inventory, message, type Org } from "./client";
import type { Submission, SubmissionRecovery } from "./send-event";
function Brand() {
  return (
    <span className="brand">
      <span className="brand-symbol">
        <Waypoints size={22} />
      </span>
      EventRelay
    </span>
  );
}
export default function Page() {
  const [compact, setCompact] = useState(false);
  const [userId, setUserId] = useState<string | null>(null);
  const [submissions, setSubmissions] = useState(
    () => new Map<string, Submission>(),
  );
  const [orgs, setOrgs] = useState<Org[] | null>(null),
    [org, setOrg] = useState(""),
    [screen, setScreen] = useState<
      "loading" | "auth" | "org" | "console" | "error"
    >("loading"),
    [signup, setSignup] = useState(false),
    [registration, setRegistration] = useState<
      "loading" | "open" | "closed" | "unknown"
    >("loading"),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const scope = JSON.stringify([userId, org]);
  const updateSubmission = useCallback<SubmissionRecovery["update"]>(
    (action) => {
      setSubmissions((previous) => {
        const current = previous.get(scope);
        const next = typeof action === "function" ? action(current) : action;
        if (next === current) return previous;
        const entries = new Map(previous);
        if (next) entries.set(scope, next);
        else entries.delete(scope);
        return entries;
      });
    },
    [scope],
  );
  const channel = useRef<BroadcastChannel | null>(null);
  const generation = useRef(0);
  const [checking, setChecking] = useState(false);
  const position = useRef({ after: "", user: null as string | null });
  const [next, setNext] = useState<string | null>(null);
  const load = useCallback(
    async (
      preferred?: string,
      resume = false,
      after = resume ? position.current.after : "",
    ) => {
      const request = ++generation.current;
      if (!resume) setScreen("loading");
      setError("");
      try {
        let result = await inventory<Org>("/v1/organizations", after);
        if (
          after &&
          (!result.list.length || result.userId !== position.current.user)
        ) {
          after = "";
          result = await inventory<Org>("/v1/organizations");
        }
        if (request !== generation.current) return;
        const { list, userId } = result;
        if (position.current.user !== userId) setSubmissions(new Map());
        position.current = { after, user: userId };
        setNext(result.next);
        setUserId(userId);
        setOrgs(list);
        setOrg(
          (current) =>
            list.find((o) => o.id === (preferred ?? (resume ? current : "")))
              ?.id ??
            list[0]?.id ??
            "",
        );
        setScreen(list.length ? "console" : "org");
      } catch (e) {
        if (request !== generation.current) return;
        if (e instanceof ApiError && e.status === 401) {
          setUserId(null);
          setOrgs(null);
          setSignup(false);
          setScreen("auth");
        } else {
          setError(message(e));
          setScreen("error");
        }
      } finally {
        if (request === generation.current) setChecking(document.hidden);
      }
    },
    [],
  );
  useEffect(() => {
    void load();
    const updates =
      typeof BroadcastChannel === "function"
        ? new BroadcastChannel("eventrelay-session")
        : null;
    channel.current = updates;
    if (updates)
      updates.onmessage = () => {
        setSubmissions(new Map());
        void load();
      };
    function visibility() {
      setChecking(true);
      if (!document.hidden) void load(undefined, true);
    }
    document.addEventListener("visibilitychange", visibility);
    return () => {
      updates?.close();
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [load]);
  useEffect(() => {
    if (screen !== "auth") return;
    setRegistration("loading");
    let current = true;
    api<{ open: boolean }>("/api/registration")
      .then(({ open }) => {
        if (current)
          setRegistration(
            open === true ? "open" : open === false ? "closed" : "unknown",
          );
      })
      .catch(() => {
        if (current) setRegistration("unknown");
      });
    return () => {
      current = false;
    };
  }, [screen]);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError("");
    try {
      if (screen === "org") {
        if (!userId) throw new Error("Reload to confirm your account.");
        const result = await api<{ id: string }>(
          "/v1/organizations",
          "POST",
          {
            name: form.get("name"),
          },
          undefined,
          { expectedUser: userId },
        );
        await load(result.id);
      } else {
        await api(
          signup ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email",
          "POST",
          {
            email: form.get("email"),
            password: form.get("password"),
            ...(signup ? { name: form.get("name") } : {}),
          },
        );
        channel.current?.postMessage("changed");
        await load();
      }
    } catch (e) {
      if (
        signup &&
        e instanceof ApiError &&
        e.code === "EMAIL_PASSWORD_SIGN_UP_DISABLED"
      ) {
        setSignup(false);
        setRegistration("closed");
      } else setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const signout = async () => {
    await api("/api/auth/sign-out", "POST", {});
    channel.current?.postMessage("changed");
    setSubmissions(new Map());
    await load();
  };
  const exit = (
    <button
      className="link"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await signout();
        } catch {
          setError("Could not confirm sign-out. Please try again.");
        } finally {
          setBusy(false);
        }
      }}
    >
      Sign out
    </button>
  );
  if (screen === "loading")
    return (
      <main className="session-loading">
        <p role="status">Connecting to EventRelay…</p>
      </main>
    );
  if (screen === "console" && orgs?.length)
    return (
      <div hidden={checking}>
        <Workspace
          compact={compact}
          toggleCompact={() => setCompact((value) => !value)}
          key={scope + orgs.find((o) => o.id === org)?.role}
          recovery={
            userId
              ? {
                  userId,
                  current: submissions.get(scope),
                  update: updateSubmission,
                }
              : undefined
          }
          accountId={userId}
          org={orgs.find((o) => o.id === org)!}
          orgs={orgs}
          firstPage={!!position.current.after}
          morePages={!!next}
          selectOrg={(id) => {
            if (id === "first" || id === "next")
              void load(undefined, false, id === "next" && next ? next : "");
            else setOrg(id);
          }}
          signout={signout}
          resetSession={load}
        />
      </div>
    );
  return (
    <main className="entry">
      <section className="entry-art">
        <Brand />
        <div className="route-art" aria-hidden="true">
          <Radio />
          <i />
          <Activity />
          <i />
          <Webhook />
        </div>
        <div>
          <small>DEVELOPER CONSOLE</small>
          <h1>
            Webhook
            <br />
            operations.
          </h1>
        </div>
      </section>
      <section className="entry-form">
        {screen === "error" ? (
          <>
            <h2>Connection unavailable</h2>
            <p role="alert">{error}</p>
            <button onClick={() => void load()}>Try again</button>
            {exit}
          </>
        ) : (
          <>
            <h2>
              {screen === "org"
                ? "Name your organization"
                : signup
                  ? "Create an account"
                  : "Sign in"}
            </h2>
            {screen === "auth" && registration === "closed" ? (
              <p className="notice registration-notice" role="status">
                <strong>New account registration is closed.</strong>
                Already have an account? Sign in below.
              </p>
            ) : (
              <p className="muted">
                {screen === "org"
                  ? "You’re signed in. Create a workspace for your team or project. You’ll be its owner."
                  : registration === "unknown"
                    ? "Sign in below. Refresh the page to check signup availability."
                    : signup
                      ? "Start with your personal account. Next, you’ll name your organization."
                      : "Access your delivery console."}
              </p>
            )}
            <form key={screen} onSubmit={submit}>
              {(signup || screen === "org") && (
                <label>
                  {screen === "org" ? "Organization name" : "Your name"}
                  <input
                    name="name"
                    required
                    maxLength={128}
                    autoComplete={screen === "org" ? "organization" : "name"}
                    placeholder={
                      screen === "org" ? "e.g. Acme Studio" : undefined
                    }
                  />
                </label>
              )}
              {screen === "auth" && (
                <>
                  <label>
                    Email
                    <input
                      required
                      name="email"
                      type="email"
                      autoComplete="email"
                    />
                  </label>
                  <label>
                    Password
                    <input
                      required
                      name="password"
                      type="password"
                      minLength={signup ? 8 : 1}
                      autoComplete={
                        signup ? "new-password" : "current-password"
                      }
                    />
                  </label>
                </>
              )}
              {error && <p role="alert">{error}</p>}
              <button className="primary" disabled={busy}>
                {screen === "org"
                  ? "Create organization"
                  : signup
                    ? "Create account"
                    : "Sign in"}
                <ArrowRight size={16} />
              </button>
            </form>
            {screen === "org" && userId && (
              <section className="join-team">
                <h3>Joining an existing team?</h3>
                <p>
                  Share your account ID with an owner. Once they add you, check
                  for access here.
                </p>
                <AccountId id={userId} />
                <button className="link" onClick={() => void load()}>
                  Check for workspace access
                </button>
                {exit}
              </section>
            )}
            {screen === "auth" && registration === "open" && (
              <button
                className="link"
                onClick={() => {
                  setSignup(!signup);
                  setError("");
                }}
              >
                {signup ? "Back to sign in" : "Create an account"}
              </button>
            )}
          </>
        )}
      </section>
    </main>
  );
}
