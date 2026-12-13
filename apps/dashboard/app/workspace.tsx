"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { labResult } from "./lab-result";
import { ApiKeys } from "./api-keys";
import { AccountId } from "./account-id";
import { TeamRoster } from "./team-roster";
import { DeliveryInbox } from "./delivery-inbox";
import { EventPayload } from "./event-payload";
import { RetirementReceipt, type Receipt } from "./retirement-receipt";
import { SendEvent, type SubmissionRecovery } from "./send-event";
import {
  Activity,
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  ChevronsUpDown,
  ChevronRight,
  CircleGauge,
  FlaskConical,
  Inbox,
  KeyRound,
  List,
  LogOut,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  Play,
  Radio,
  Users,
  Waypoints,
  Webhook,
} from "lucide-react";
import {
  BarChart,
  Bar,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  api,
  ApiError,
  createResource,
  message,
  ownerAction,
  shortId,
  time,
  type Snapshot,
  type Org,
  type EventRow,
} from "./client";
const sections = [
  ["Overview", CircleGauge],
  ["Events", List],
  ["Inbox", Inbox],
  ["Endpoints", Webhook],
  ["Failure Lab", FlaskConical],
  ["API keys", KeyRound],
  ["Team", Users],
] as const;
type Section = (typeof sections)[number][0];
function Badge({ state }: { state: string }) {
  return (
    <span className={"badge signal " + state}>
      {state.replaceAll("_", " ")}
    </span>
  );
}
function attemptState(status: number | null, outcome: string | null) {
  if (status === 429) return "retry_wait";
  if (status !== null && status >= 200 && status < 300) return "delivered";
  if (status !== null && status >= 400 && status < 600) return "failed";
  return outcome === "abandoned" ? "failed" : (outcome ?? "processing");
}
function summary(e: EventRow) {
  return e.dead
    ? "dead_letter"
    : e.active
      ? "in_progress"
      : e.canceled
        ? e.canceled === e.total
          ? "canceled"
          : "partly_canceled"
        : e.delivered
          ? "delivered"
          : "no_deliveries";
}
export function Workspace({
  accountId,
  recovery,
  compact,
  toggleCompact,
  org,
  orgs,
  firstPage,
  morePages,
  selectOrg,
  signout,
  resetSession,
}: {
  accountId: string | null;
  recovery?: SubmissionRecovery;
  compact: boolean;
  toggleCompact: () => void;
  org: Org;
  orgs: Org[];
  firstPage: boolean;
  morePages: boolean;
  selectOrg: (id: string) => void;
  signout: () => Promise<void>;
  resetSession: () => Promise<void>;
}) {
  const [view, setView] = useState<Section>("Overview"),
    [data, setData] = useState<Snapshot | null>(null),
    [event, setEvent] = useState(""),
    [loadedEvent, setLoadedEvent] = useState(""),
    [labEvent, setLabEvent] = useState(""),
    [revision, refresh] = useState(0),
    [offline, setOffline] = useState(false),
    [signingOut, setSigningOut] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [rateLimited, setRateLimited] = useState(false),
    [endpoint, setEndpoint] = useState(""),
    [scenario, setScenario] = useState("retry_once");
  const root = "/v1/organizations/" + org.id;
  const mutate = ownerAction(accountId);
  const [inboxDelivery, setInboxDelivery] = useState("");
  const inboxBack = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (inboxDelivery) inboxBack.current?.focus();
  }, [inboxDelivery]);
  const [retirement, setRetirement] = useState<{
    id: string;
    receipt: Receipt;
  } | null>(null);
  const [manage, setManage] = useState<{
    id: string;
    revision?: number;
  } | null>(null);
  const [hintDismissed, dismissHint] = useState(false);
  const [keyboardHints, setKeyboardHints] = useState(false);
  useEffect(() => {
    function hideHint(e: KeyboardEvent) {
      if (e.key === "Escape") dismissHint(true);
      else if (e.key === "Tab") setKeyboardHints(true);
    }
    window.addEventListener("keydown", hideHint);
    return () => window.removeEventListener("keydown", hideHint);
  }, []);
  const orgMark = org.name
    .trim()
    .split(/\s+/u)
    .slice(0, 2)
    .map((word) => Array.from(word)[0])
    .join("")
    .toUpperCase();
  const pendingRun = useRef<{
    endpoint: string;
    scenario: string;
    requestId: string;
  } | null>(null);
  useEffect(() => {
    let active = true,
      timer: ReturnType<typeof setTimeout>,
      running = false;
    const ctrl = new AbortController();
    async function poll() {
      if (!active || running || document.hidden) return;
      running = true;
      clearTimeout(timer);
      let interval = 2000;
      try {
        const snapshot = await api<Snapshot>(
          root +
            "/dashboard" +
            (event ? "?event=" + encodeURIComponent(event) : ""),
          "GET",
          undefined,
          AbortSignal.any([ctrl.signal, AbortSignal.timeout(8000)]),
        );
        if (active) {
          if (
            snapshot.viewerId !== accountId ||
            snapshot.viewerRole !== org.role
          ) {
            void resetSession();
            return;
          }
          setData(snapshot);
          setLoadedEvent(event);
          setOffline(false);
          // Use the database's remaining wait, independent of browser clock skew.
          for (const d of snapshot.detail?.deliveries ?? []) {
            if (d.state === "pending" || d.state === "processing") {
              interval = 250;
              break;
            }
            if (d.state === "retry_wait")
              interval = Math.min(interval, Math.max(250, d.retryInMs ?? 0));
          }
        }
      } catch (e) {
        if (active) {
          if (e instanceof ApiError && [401, 404].includes(e.status)) {
            setData(null);
            void resetSession();
          } else setOffline(true);
        }
      } finally {
        running = false;
        if (active) timer = setTimeout(poll, interval);
      }
    }
    function disconnected() {
      setOffline(true);
    }
    void poll();
    window.addEventListener("online", poll);
    document.addEventListener("visibilitychange", poll);
    window.addEventListener("offline", disconnected);
    return () => {
      active = false;
      ctrl.abort();
      clearTimeout(timer);
      window.removeEventListener("online", poll);
      document.removeEventListener("visibilitychange", poll);
      window.removeEventListener("offline", disconnected);
    };
  }, [root, event, revision, resetSession, accountId, org.role]);
  const owner = org.role === "owner";
  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
      refresh((v) => v + 1);
    } catch (e) {
      if (e instanceof ApiError && e.code === "session_account_mismatch") {
        void resetSession();
        return;
      }
      if (e instanceof ApiError && e.code === "destination_changed") {
        setManage(null);
        setError(
          "Destination changed. Review the receiver and revision before trying again.",
        );
        refresh((v) => v + 1);
        return;
      }
      setRateLimited(e instanceof ApiError && e.status === 429);
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const eps = data?.endpoints ?? [],
    events = data?.events ?? [],
    enabled = eps.filter((e) => e.enabled);
  const labEndpoints = enabled.filter((e) => !e.verifiedDestination);
  const target = labEndpoints.some((e) => e.id === endpoint)
    ? endpoint
    : (labEndpoints[0]?.id ?? "");
  async function run() {
    await act(async () => {
      if (
        pendingRun.current?.endpoint !== target ||
        pendingRun.current.scenario !== scenario
      )
        pendingRun.current = {
          endpoint: target,
          scenario,
          requestId: crypto.randomUUID(),
        };
      const r = await mutate<{ id: string }>(
        root + "/lab",
        "POST",
        pendingRun.current,
      );
      pendingRun.current = null;
      setLabEvent(r.id);
      setEvent(r.id);
    });
  }
  function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const fields = new FormData(form);
    const type = String(fields.get("type")).trim();
    const setup = fields.get("setup") === "https" ? "https" : undefined;
    void act(async () => {
      const created = await createResource(root + "/endpoints", accountId, {
        type,
        setup,
      });
      if (created) form.reset();
    });
  }
  function go(v: Section) {
    setView(v);
    setInboxDelivery("");
    if (v === "Failure Lab") setEvent(labEvent);
    setError("");
  }
  function inspectEvent(id: string) {
    setEvent(id);
    go("Events");
  }
  const totals = events.reduce(
    (a, e) => ({
      delivered: a.delivered + e.delivered,
      active: a.active + e.active,
      dead: a.dead + e.dead,
      canceled: a.canceled + (e.canceled ?? 0),
    }),
    { delivered: 0, active: 0, dead: 0, canceled: 0 },
  );
  const detail = data?.detail;
  const attention =
    events.find((e) => e.dead > 0) ?? events.find((e) => e.active > 0);
  function inspector() {
    const fromReceipt =
      retirement &&
      [...retirement.receipt.canceled, ...retirement.receipt.inFlight].some(
        (item) => item.event === event,
      );
    const deliveries =
      view === "Inbox"
        ? detail?.deliveries.filter((d) => d.id === inboxDelivery)
        : detail?.deliveries;
    return (
      <section className="panel">
        <div className="panel-head">
          <h2>
            {view === "Failure Lab" ? "Observed attempts" : "Event inspector"}
          </h2>
          <Network size={18} />
        </div>
        {view === "Failure Lab" && !labEvent ? (
          <p className="empty">
            Run a scenario to see the receiver’s actual responses here.
          </p>
        ) : event && loadedEvent === event && !detail ? (
          <div className="empty">
            <p role="status">
              Event unavailable. Its history may have expired.
            </p>
            {view === "Events" && (
              <button
                onClick={() => {
                  setEvent("");
                  if (fromReceipt) go("Endpoints");
                }}
              >
                {fromReceipt
                  ? "Back to retirement receipt"
                  : "Back to recent events"}
              </button>
            )}
          </div>
        ) : !detail || (event && detail.id !== event) ? (
          <p className="empty">
            {event || events.length
              ? "Loading event…"
              : "Select an event to inspect its delivery attempts."}
          </p>
        ) : (
          <>
            <div className="inspect-title">
              <strong>{detail.type}</strong>
              <code>{detail.id}</code>
            </div>
            {detail.deliveries.length === 0 && (
              <p className="empty">This event had no matching subscriptions.</p>
            )}
            {deliveries?.map((d) => (
              <div className="delivery" key={d.id}>
                <div className="flexrow">
                  <b>
                    Delivery{" "}
                    <code>{view === "Inbox" ? d.id : shortId(d.id)}</code>
                  </b>
                  <Badge state={d.state} />
                </div>
                <p className="muted">
                  Endpoint {view === "Inbox" ? d.endpoint : shortId(d.endpoint)}{" "}
                  · {d.count} attempts
                </p>
                {detail.lab_scenario && (
                  <p aria-live="polite">
                    <strong>
                      {detail.lab_scenario === "retry_once"
                        ? "Temporary failure"
                        : "Permanent rejection"}
                    </strong>
                    {" — "}
                    {labResult(detail.lab_scenario, d)}
                  </p>
                )}
                <ol className="attempts">
                  {[...d.attempts]
                    .sort((a, b) => a.number - b.number)
                    .map((a) => (
                      <li key={a.number}>
                        <span>Attempt {a.number}</span>
                        <b
                          className={
                            "badge signal " +
                            attemptState(a.http_status, a.outcome)
                          }
                        >
                          {a.http_status
                            ? "HTTP " + a.http_status
                            : (a.outcome ?? "Processing")}
                        </b>
                        <time>{time(a.started_at)}</time>
                      </li>
                    ))}
                </ol>
                {d.count > 6 && <small>Latest six attempts shown.</small>}
                {d.state === "canceled" && (
                  <p>Endpoint retired. No further attempts will be made.</p>
                )}
                {owner && !d.retired && d.state === "dead_letter" && (
                  <>
                    <p>
                      Replay destination: {d.recipient} · revision {d.revision}
                      {d.revision !== d.currentRevision && (
                        <strong>
                          {" "}
                          (previous destination, current revision{" "}
                          {d.currentRevision})
                        </strong>
                      )}
                    </p>
                    <button
                      disabled={
                        busy || offline || !d.recipient || !d.currentRevision
                      }
                      onClick={() =>
                        void act(async () => {
                          if (
                            d.revision !== d.currentRevision &&
                            !window.confirm(
                              `Send this payload to the previous destination ${d.recipient} (revision ${d.revision})?`,
                            )
                          )
                            return;
                          await mutate(
                            root + "/deliveries/" + d.id + "/replay",
                            "POST",
                            {
                              afterAttempt: d.count,
                              expectedCurrentRevision: d.currentRevision,
                            },
                          );
                        })
                      }
                    >
                      Replay delivery
                    </button>
                  </>
                )}
              </div>
            ))}
            {accountId && !offline && !signingOut && (
              <EventPayload
                key={detail.id}
                root={root}
                eventId={detail.id}
                accountId={accountId}
                resetSession={resetSession}
              />
            )}
          </>
        )}
      </section>
    );
  }
  function activity() {
    return (
      <section className="panel">
        <div className="panel-head">
          <h2>Recent events</h2>
          <span className="count">{events.length}</span>
        </div>
        {events.length ? (
          <div className="event-list">
            {events.map((e) => (
              <button
                key={e.id}
                aria-pressed={detail?.id === e.id}
                className={
                  "event-row " + (detail?.id === e.id ? "selected" : "")
                }
                onClick={() => setEvent(e.id)}
              >
                <Badge state={summary(e)} />
                <span className="event-identity">
                  <strong>{e.type}</strong>
                  <small>
                    {shortId(e.id)} · {time(e.created_at)}
                  </small>
                </span>
                <ChevronRight size={15} />
              </button>
            ))}
          </div>
        ) : (
          <p className="empty">
            Events will appear here when a publisher or lab run sends one.
          </p>
        )}
      </section>
    );
  }
  return (
    <div className="shell" data-compact={compact}>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <aside
        className="sidebar"
        data-hide-hint={hintDismissed || undefined}
        data-keyboard-hints={keyboardHints || undefined}
        onPointerOver={() => {
          setKeyboardHints(false);
          dismissHint(false);
        }}
        onPointerLeave={() => setKeyboardHints(false)}
        onFocus={() => dismissHint(false)}
        onPointerDown={() => {
          setKeyboardHints(false);
          dismissHint(true);
        }}
      >
        <div className="sidebar-head">
          <span className="brand" aria-label="EventRelay">
            <span className="brand-symbol">
              <Waypoints size={22} />
            </span>
            <span className="sidebar-text">EventRelay</span>
          </span>
          <button
            className="rail-toggle"
            aria-controls="workspace-nav"
            aria-expanded={!compact}
            aria-label={compact ? "Expand sidebar" : "Collapse sidebar"}
            data-hint={compact ? "Expand sidebar" : "Collapse sidebar"}
            onClick={toggleCompact}
          >
            {compact ? (
              <PanelLeftOpen size={17} />
            ) : (
              <PanelLeftClose size={17} />
            )}
          </button>
        </div>
        <div className="org-card" data-hint={compact ? org.name : undefined}>
          <span className="org-mark" aria-hidden="true">
            {orgMark}
          </span>
          <span
            className={
              compact && orgs.length === 1 ? "sr-only" : "org-name sidebar-text"
            }
          >
            {org.name}
          </span>
          {(orgs.length > 1 || firstPage || morePages) && (
            <>
              <ChevronsUpDown
                className="org-arrows sidebar-text"
                size={14}
                aria-hidden="true"
              />
              <select
                aria-label="Organization"
                value={org.id}
                onChange={(e) => selectOrg(e.target.value)}
              >
                {orgs.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
                {firstPage && (
                  <option value="first">First organizations</option>
                )}
                {morePages && <option value="next">Next organizations</option>}
              </select>
            </>
          )}
        </div>
        <nav id="workspace-nav" aria-label="Workspace">
          {sections
            .filter(([name]) => name !== "API keys" || owner)
            .map(([name, Icon]) => (
              <button
                key={name}
                aria-label={name}
                data-hint={compact ? name : undefined}
                aria-current={view === name ? "page" : undefined}
                onClick={() => go(name)}
              >
                <span className="nav-icon">
                  <Icon size={17} />
                </span>
                <span className="sidebar-text">{name}</span>
                {view === name &&
                  data &&
                  (name === "Events" || name === "Endpoints") && (
                    <span className="nav-count sidebar-text" aria-hidden="true">
                      {name === "Events" ? events.length : eps.length}
                    </span>
                  )}
              </button>
            ))}
        </nav>
        <button
          className="logout"
          aria-label="Sign out"
          data-hint={compact ? "Sign out" : undefined}
          disabled={signingOut}
          onClick={() => {
            setSigningOut(true);
            void act(signout).finally(() => setSigningOut(false));
          }}
        >
          <span className="nav-icon">
            <LogOut size={16} />
          </span>
          <span className="sidebar-text">Sign out</span>
        </button>
      </aside>
      <div className="body">
        <main id="main">
          <header className="page-title">
            <h1>
              {view === "Overview"
                ? "Delivery overview"
                : view === "Inbox"
                  ? "Delivery inbox"
                  : view}
            </h1>
            <span
              className={"connection " + (offline ? "off" : "")}
              role="status"
            >
              <i />
              {offline ? "Disconnected" : data ? "Live" : "Connecting"}
            </span>
          </header>
          {offline && (
            <p className="notice">
              {view === "API keys"
                ? "Delivery overview unavailable. Keys are loaded separately."
                : "Connection lost. Showing the last update while we reconnect."}
            </p>
          )}
          {error && (
            <p
              role="alert"
              className={
                "notice signal " + (rateLimited ? "retry_wait" : "failed")
              }
            >
              {error}
            </p>
          )}
          {view === "Overview" && (
            <>
              <div className="overview-readings">
                {!events.length ? (
                  <section className="first-event">
                    <Radio size={28} aria-hidden="true" />
                    <h2>
                      {data
                        ? "Waiting for the first event"
                        : "Waiting for delivery data"}
                    </h2>
                    <p>
                      {!data
                        ? "Connecting to this workspace…"
                        : enabled.length
                          ? "Publish a matching event to see its delivery history here."
                          : owner
                            ? "Enable an endpoint subscription so it can receive deliveries."
                            : "An owner can enable a subscription to start receiving deliveries."}
                    </p>
                    {owner && data && (
                      <button
                        className="primary"
                        onClick={() =>
                          go(labEndpoints.length ? "Failure Lab" : "Endpoints")
                        }
                      >
                        {labEndpoints.length
                          ? "Try a lab event"
                          : "Manage endpoints"}{" "}
                        <ChevronRight size={16} />
                      </button>
                    )}
                    {data && (
                      <p className="setup-count">
                        {enabled.length} enabled{" "}
                        {enabled.length === 1
                          ? "subscription"
                          : "subscriptions"}{" "}
                        · {eps.length - enabled.length} paused
                      </p>
                    )}
                  </section>
                ) : (
                  <section className="health-summary">
                    <div>
                      <h2>
                        {attention
                          ? attention.dead
                            ? "Dead letters need attention"
                            : "Deliveries in progress"
                          : totals.canceled
                            ? `${totals.canceled} ${totals.canceled === 1 ? "delivery canceled" : "deliveries canceled"}`
                            : totals.delivered
                              ? "Recent deliveries are complete"
                              : "No matching deliveries"}
                      </h2>
                      <p>
                        Based on the latest {events.length}{" "}
                        {events.length === 1 ? "event" : "events"}.
                      </p>
                    </div>
                    <button
                      onClick={() =>
                        inspectEvent(attention?.id ?? events[0].id)
                      }
                    >
                      {attention ? "Inspect event" : "View events"}{" "}
                      <ChevronRight size={16} />
                    </button>
                  </section>
                )}
                <div className="metrics">
                  {(
                    [
                      ["Delivered", totals.delivered, Check, "delivered"],
                      ["In progress", totals.active, Activity, "in_progress"],
                      [
                        "Dead letters",
                        totals.dead,
                        ArrowDownLeft,
                        "dead_letter",
                      ],
                    ] as const
                  ).map(([name, value, Icon, state]) => (
                    <div className={"metric " + state} key={name}>
                      <span>
                        <Icon size={16} />
                        {name}
                      </span>
                      <strong>{data ? value : "—"}</strong>
                    </div>
                  ))}
                </div>
              </div>
              <div className="overview-history">
                <section className="panel chart">
                  <div className="panel-head">
                    <div>
                      <h2>Delivery activity</h2>
                      <small>Deliveries per event · latest 24 events</small>
                    </div>
                    <Radio size={19} />
                  </div>
                  {events.length ? (
                    <ResponsiveContainer width="100%" height={216}>
                      <BarChart
                        data={[...events].reverse()}
                        maxBarSize={34}
                        margin={{ top: 8, right: 12, bottom: 0, left: 0 }}
                      >
                        <CartesianGrid
                          vertical={false}
                          stroke="var(--line)"
                          strokeDasharray="3 4"
                        />
                        <XAxis
                          dataKey="created_at"
                          tickFormatter={time}
                          minTickGap={20}
                          axisLine={false}
                          tickLine={false}
                          fontSize={11}
                        />
                        <YAxis
                          allowDecimals={false}
                          width={26}
                          axisLine={false}
                          tickLine={false}
                          fontSize={11}
                        />
                        <Legend
                          iconType="circle"
                          iconSize={8}
                          wrapperStyle={{ fontSize: 12 }}
                        />
                        <Tooltip
                          labelFormatter={(_, payload) =>
                            payload[0]?.payload?.type ?? ""
                          }
                        />
                        <Bar
                          dataKey="delivered"
                          name="Delivered"
                          stackId="a"
                          fill="var(--success)"
                          isAnimationActive={false}
                        />
                        <Bar
                          dataKey="active"
                          name="In progress"
                          stackId="a"
                          fill="var(--retry)"
                          isAnimationActive={false}
                        />
                        <Bar
                          dataKey="dead"
                          name="Dead letters"
                          stackId="a"
                          fill="var(--failure)"
                          isAnimationActive={false}
                        />
                      </BarChart>
                    </ResponsiveContainer>
                  ) : (
                    <div className="empty-plot">
                      <p>
                        {data
                          ? "No deliveries yet"
                          : offline
                            ? "Delivery data unavailable"
                            : "Loading delivery activity…"}
                      </p>
                    </div>
                  )}
                </section>
                <section className="panel" aria-label="Latest events">
                  <div className="panel-head">
                    <h2>Latest events</h2>
                    <List size={18} aria-hidden="true" />
                  </div>
                  {!events.length && (
                    <div className="empty-feed">
                      <p>
                        {data
                          ? "Incoming events will appear here."
                          : offline
                            ? "Event history unavailable."
                            : "Loading recent events…"}
                      </p>
                      <div className="feed-outlines" aria-hidden="true">
                        <span />
                        <span />
                        <span />
                      </div>
                    </div>
                  )}
                  {events.slice(0, 4).map((e) => (
                    <button
                      key={e.id}
                      className="recent-link"
                      onClick={() => inspectEvent(e.id)}
                    >
                      <strong>{e.type}</strong>
                      <time dateTime={e.created_at}>{time(e.created_at)}</time>
                      <Badge state={summary(e)} />
                    </button>
                  ))}
                </section>
              </div>
            </>
          )}
          {owner && recovery && (
            <div hidden={view !== "Events"}>
              <SendEvent
                root={root}
                inspect={inspectEvent}
                recovery={recovery}
                refreshAccount={resetSession}
              />
            </div>
          )}
          {view === "Events" && (
            <div className="columns">
              {activity()}
              {(event || events.length > 0 || detail) && inspector()}
            </div>
          )}
          {view === "Inbox" && (
            <>
              <DeliveryInbox
                root={root}
                inspecting={!!inboxDelivery}
                resetSession={resetSession}
                inspect={(item) => {
                  setEvent(item.eventId);
                  setInboxDelivery(item.id);
                  setError("");
                }}
              />
              {inboxDelivery && (
                <>
                  <button
                    ref={inboxBack}
                    onClick={() => {
                      setInboxDelivery("");
                      setError("");
                    }}
                  >
                    Back to results
                  </button>
                  {inspector()}
                </>
              )}
            </>
          )}
          {view === "API keys" && owner && (
            <ApiKeys
              root={root}
              offline={offline}
              signingOut={signingOut}
              accountId={accountId}
              resetSession={resetSession}
            />
          )}
          {view === "Team" && (
            <>
              {owner && accountId && (
                <TeamRoster
                  accountId={accountId}
                  root={root}
                  offline={offline}
                  resetSession={resetSession}
                />
              )}
              {accountId && (
                <section className="panel team-identity">
                  <h2>Your account</h2>
                  <p className="muted">
                    Share this ID with an owner to join another workspace.
                  </p>
                  <AccountId id={accountId} />
                </section>
              )}
            </>
          )}
          {view === "Endpoints" && (
            <section className="panel">
              <div className="panel-head">
                <h2>Receiver subscriptions</h2>
                <span className="count">
                  {eps.reduce((n, ep) => n + (ep.types?.length ?? 1), 0)} / 16
                  subscriptions
                </span>
              </div>
              {owner && (
                <form className="inline-form key-form" onSubmit={add}>
                  <label>
                    Event type
                    <input
                      name="type"
                      placeholder="order.created"
                      required
                      maxLength={128}
                    />
                  </label>
                  <label>
                    Receiver
                    <select name="setup">
                      <option value="demo">Controlled receiver</option>
                      <option value="https">HTTPS setup (paused)</option>
                    </select>
                  </label>
                  <button disabled={busy || offline} className="primary">
                    Add endpoint
                  </button>
                </form>
              )}
              {!eps.length && <p className="empty">No subscriptions yet.</p>}
              {eps.map((ep) => (
                <div key={ep.id}>
                  <div className="endpoint">
                    <Webhook />
                    <span>
                      <strong>{(ep.types ?? [ep.type]).join(", ")}</strong>
                      <small>
                        {ep.awaitingActivation
                          ? "HTTPS setup · Activate before resuming"
                          : ep.verifiedDestination
                            ? "Verified HTTPS receiver"
                            : "Controlled receiver"}{" "}
                        · {shortId(ep.id)}
                        {owner && ep.revision && (
                          <>
                            {" "}
                            · {ep.verifiedDestination && `${ep.recipient} · `}
                            revision {ep.revision}
                          </>
                        )}
                      </small>
                    </span>
                    <Badge state={ep.enabled ? "enabled" : "paused"} />
                    {owner && (
                      <button
                        aria-label={
                          (ep.enabled ? "Pause " : "Resume ") + ep.type
                        }
                        disabled={
                          busy ||
                          offline ||
                          (!ep.enabled &&
                            (!ep.revision || ep.awaitingActivation))
                        }
                        onClick={() =>
                          void act(async () => {
                            if (
                              !ep.enabled &&
                              ep.verifiedDestination &&
                              !window.confirm(
                                `Resume deliveries to ${ep.recipient} (revision ${ep.revision})?`,
                              )
                            )
                              return;
                            await mutate(
                              root + "/endpoints/" + ep.id,
                              "PATCH",
                              {
                                enabled: !ep.enabled,
                                expectedCurrentRevision: ep.revision,
                              },
                            );
                          })
                        }
                      >
                        {ep.enabled ? <Pause size={15} /> : <Play size={15} />}
                        {ep.enabled ? "Pause" : "Resume"}
                      </button>
                    )}
                    {owner && (
                      <button
                        aria-label={`Manage endpoint ${ep.type}`}
                        aria-expanded={manage?.id === ep.id}
                        disabled={busy || offline}
                        onClick={() =>
                          setManage(
                            manage?.id === ep.id
                              ? null
                              : { id: ep.id, revision: ep.revision },
                          )
                        }
                      >
                        Manage
                      </button>
                    )}
                  </div>
                  {owner && manage?.id === ep.id && (
                    <div className="endpoint-options">
                      {manage.revision !== ep.revision && (
                        <p role="alert">
                          Destination changed. Close Manage and review the new
                          revision before subscribing.
                        </p>
                      )}
                      <form
                        className="inline-form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (
                            !manage.revision ||
                            manage.revision !== ep.revision
                          )
                            return;
                          const form = e.currentTarget;
                          const type = new FormData(form).get("type");
                          void act(async () => {
                            await mutate(
                              `${root}/endpoints/${ep.id}/subscriptions`,
                              "POST",
                              {
                                type,
                                expectedCurrentRevision: manage.revision,
                              },
                            );
                            form.reset();
                          });
                        }}
                      >
                        <label>
                          Additional event type
                          <input name="type" required maxLength={128} />
                        </label>
                        <button
                          disabled={
                            busy ||
                            offline ||
                            !manage.revision ||
                            manage.revision !== ep.revision
                          }
                        >
                          Subscribe
                        </button>
                      </form>
                      <details>
                        <summary>Retire this endpoint</summary>
                        <p>
                          Waiting deliveries will be canceled. Requests already
                          in flight may still arrive. To finish queued work
                          first, pause instead.
                        </p>
                        <button
                          disabled={busy || offline}
                          onClick={() =>
                            void act(async () => {
                              const receipt = await mutate<Receipt>(
                                `${root}/endpoints/${ep.id}/retire`,
                                "POST",
                                {},
                              );
                              setRetirement({ id: ep.id, receipt });
                              setManage(null);
                            })
                          }
                        >
                          Retire endpoint permanently
                        </button>
                      </details>
                    </div>
                  )}
                </div>
              ))}
              <RetirementReceipt
                key={retirement?.id ?? "archive"}
                root={root}
                latest={retirement}
                inspect={(id, selected) => {
                  setRetirement(selected);
                  inspectEvent(id);
                }}
              />
            </section>
          )}
          {view === "Failure Lab" && (
            <div className="lab-workbench">
              <section className="panel">
                <div className="panel-head">
                  <h2>Run a scenario</h2>
                  <FlaskConical size={18} />
                </div>
                <div className="lab-form">
                  <p>Send one signed test event to the controlled receiver.</p>
                  <label>
                    Scenario
                    <select
                      value={scenario}
                      onChange={(e) => setScenario(e.target.value)}
                    >
                      <option value="retry_once">Temporary failure</option>
                      <option value="reject">Permanent rejection</option>
                    </select>
                  </label>
                  <div className="prediction">
                    <h3>Expected result</h3>
                    <div className="route">
                      <span className="badge signal failed">
                        {scenario === "retry_once" ? "503" : "410"}
                      </span>
                      <ArrowUpRight size={16} />
                      {scenario === "retry_once" ? (
                        <>
                          <b className="badge signal retry_wait">Retry</b>
                          <ArrowUpRight size={16} />
                          <b className="badge signal delivered">200</b>
                        </>
                      ) : (
                        <b className="badge signal dead_letter">Dead letter</b>
                      )}
                    </div>
                  </div>
                  <label>
                    Endpoint
                    <select
                      value={target}
                      onChange={(e) => setEndpoint(e.target.value)}
                    >
                      {!labEndpoints.length && (
                        <option value="">No active controlled endpoints</option>
                      )}
                      {labEndpoints.map((e) => (
                        <option key={e.id} value={e.id}>
                          {e.type} · {shortId(e.id)}
                        </option>
                      ))}
                    </select>
                  </label>
                  {!owner ? (
                    <p>Only organization owners can run scenarios.</p>
                  ) : !labEndpoints.length ? (
                    <button onClick={() => go("Endpoints")}>
                      Manage endpoints
                    </button>
                  ) : (
                    <button
                      className="primary"
                      disabled={busy || offline}
                      onClick={() => void run()}
                    >
                      <Play size={15} />
                      Run scenario
                    </button>
                  )}
                </div>
              </section>
              {inspector()}
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
