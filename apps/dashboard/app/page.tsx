"use client";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Activity, ArrowRight, Waypoints, Webhook, Radio } from "lucide-react";
import { Workspace } from "./workspace";
import { AccountId } from "./account-id";
import { api, ApiError, memberships, message, type Org } from "./client";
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
  const load = useCallback(async (preferred?: string) => {
    setError("");
    try {
      const { list, userId } = await memberships();
      setUserId(userId);
      setOrgs(list);
      setOrg(preferred ?? list[0]?.id ?? "");
      setScreen(list.length ? "console" : "org");
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setOrgs(null);
        setSignup(false);
        setScreen("auth");
      } else {
        setError(message(e));
        setScreen("error");
      }
    }
  }, []);
  useEffect(() => {
    void load();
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
        const result = await api<{ id: string }>("/v1/organizations", "POST", {
          name: form.get("name"),
        });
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
    setSubmissions(new Map());
    await load();
  };
  if (screen === "loading")
    return (
      <main className="session-loading">
        <p role="status">Connecting to EventRelay…</p>
      </main>
    );
  if (screen === "console" && orgs?.length)
    return (
      <Workspace
        compact={compact}
        toggleCompact={() => setCompact((value) => !value)}
        key={scope}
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
        selectOrg={setOrg}
        signout={signout}
        resetSession={load}
      />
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
