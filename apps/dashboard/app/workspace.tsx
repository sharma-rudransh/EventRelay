"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { labResult } from "./lab-result";
import { ApiKeys } from "./api-keys";
import { AccountId } from "./account-id";
import { OrganizationSwitcher } from "./organization-switcher";
import { eventName, responseMeaning, statusName } from "./display";
import { Brand } from "./brand";
import { CopyId } from "./copy-id";
import { TeamRoster } from "./team-roster";
import { DeliveryInbox } from "./delivery-inbox";
import { EventPayload } from "./event-payload";
import { RetirementReceipt, type Receipt } from "./retirement-receipt";
import { SendEvent, type SubmissionRecovery } from "./send-event";
import { EventTypeField } from "./event-type-field";
import { EndpointEditor } from "./endpoint-editor";
import { topics, useEndpointNames, type Endpoint } from "./endpoint-names";
import {
  ArrowUpRight,
  Activity,
  Braces,
  Package,
  Receipt as ReceiptIcon,
  CreditCard,
  Truck,
  Search,
  CircleCheck,
  CircleX,
  Clock3,
  Radio,
  History,
  UserRound,
  Menu,
  X,
  Send,
  ChevronLeft,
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
  Users,
  Webhook,
} from "lucide-react";
import {
  BarChart,
  Bar,
  CartesianGrid,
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
const descriptions: Record<Section, string> = {
  Overview: "Delivery outcomes for your latest events.",
  Events: "Select an event to inspect its payload and delivery attempts.",
  Inbox: "Find failed deliveries, scheduled retries and past results.",
  Endpoints: "Choose which event types each receiver subscribes to.",
  "Failure Lab": "See when EventRelay retries a webhook and when it stops.",
  "API keys": "Manage credentials for reading or publishing events.",
  Team: "Manage workspace access and find your account ID.",
};
const chartTime = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const preciseTime = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

const eventIcons = new Map([
  ["order", Package],
  ["invoice", ReceiptIcon],
  ["payment", CreditCard],
  ["customer", UserRound],
  ["shipment", Truck],
  ["lab", FlaskConical],
]);
function EventIcon({ type }: { type: string }) {
  const Icon = eventIcons.get(type.split(".")[0]) ?? Braces;
  return (
    <span className="event-symbol">
      <Icon size={18} />
    </span>
  );
}

function deliveryTotals(events: EventRow[]) {
  return events.reduce(
    (a, e) => ({
      total: a.total + e.total,
      delivered: a.delivered + e.delivered,
      active: a.active + e.active,
      dead: a.dead + e.dead,
      canceled: a.canceled + (e.canceled ?? 0),
    }),
    { total: 0, delivered: 0, active: 0, dead: 0, canceled: 0 },
  );
}
function Outcomes({
  events,
  totals,
  loaded,
}: {
  events: EventRow[];
  totals: ReturnType<typeof deliveryTotals>;
  loaded: boolean;
}) {
  const { total, delivered } = totals;
  const rate = total ? Math.round((1000 * delivered) / total) / 10 : null;
  const peak = Math.max(1, ...events.map((e) => e.total));
  return (
    <section className="metrics" aria-label="Delivery outcomes">
      <div className="panel delivery-rate">
        <span>Delivery rate</span>
        <strong>{rate === null ? "—" : `${rate}%`}</strong>
        <small>
          {loaded ? `${delivered} of ${total} delivered` : "Connecting…"}
        </small>
        <svg viewBox="0 0 42 42" aria-hidden="true" fill="none" strokeWidth="4">
          <circle cx="21" cy="21" r="18" stroke="currentColor" opacity=".2" />
          <circle
            cx="21"
            cy="21"
            r="18"
            stroke="currentColor"
            pathLength="100"
            strokeDasharray={`${rate ?? 0} 100`}
            transform="rotate(-90 21 21)"
          />
        </svg>
      </div>
      {(
        [
          ["Delivered", "delivered", "delivered", CircleCheck],
          ["In progress", "active", "in_progress", Clock3],
          ["Failed", "dead", "dead_letter", CircleX],
        ] as const
      ).map(([name, key, state, Icon]) => {
        const affected = events.filter((e) => e[key]).length;
        return (
          <div key={key} className={"panel metric " + state}>
            <span>
              <Icon size={18} />
              {name}
            </span>
            <strong>{loaded ? totals[key] : "—"}</strong>
            <small>{affected === 1 ? "1 event" : `${affected} events`}</small>
            {events.length > 1 && (
              <svg aria-hidden="true" viewBox="0 0 96 36">
                {events.map((e, i) => {
                  const height = (32 * e[key]) / peak;
                  return (
                    <rect
                      key={e.id}
                      x={92 - i * 4}
                      y={35 - height}
                      width={3}
                      height={height || 1}
                      rx="1"
                      opacity={height ? 1 : 0.4}
                    />
                  );
                })}
              </svg>
            )}
          </div>
        );
      })}
    </section>
  );
}
function Badge({ state }: { state: string }) {
  return <span className={"badge signal " + state}>{statusName(state)}</span>;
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

function EventSpotlight({
  events,
  heading,
  inspect,
}: {
  events: EventRow[];
  heading: string;
  inspect: (id: string) => void;
}) {
  const [selected, setSelected] = useState("");
  const index = Math.max(
    0,
    events.findIndex((e) => e.id === selected),
  );
  const current = events[index];
  return (
    <section className="health-summary panel">
      <div className="spotlight-head">
        <span className="spotlight-label">
          <Radio size={16} />
          Event spotlight
        </span>
        {events.length > 1 && (
          <div className="browse-events">
            <button
              aria-label="Previous event"
              disabled={!index}
              onClick={() => setSelected(events[index - 1].id)}
            >
              <ChevronLeft size={16} />
            </button>
            <small>
              {index + 1} / {events.length}
            </small>
            <button
              aria-label="Next event"
              disabled={index === events.length - 1}
              onClick={() => setSelected(events[index + 1].id)}
            >
              <ChevronRight size={16} />
            </button>
          </div>
        )}
      </div>
      <div>
        <h2>{heading}</h2>
        <p aria-live="polite">
          <strong title={current.type}>{eventName(current.type)}</strong> ·{" "}
          {time(current.created_at)}
        </p>
      </div>
      <button onClick={() => inspect(current.id)}>
        Inspect event <ArrowUpRight size={16} />
      </button>
    </section>
  );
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
  refreshOrganizations,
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
  refreshOrganizations: (preferred?: string) => Promise<void>;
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
  const [inboxEndpoint, setInboxEndpoint] = useState("");
  const [recentFilter, setRecentFilter] = useState("");
  const [windowSize, setWindowSize] = useState(24);
  const inboxBack = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (inboxDelivery) inboxBack.current?.focus();
  }, [inboxDelivery]);
  const [retirement, setRetirement] = useState<{
    id: string;
    name: string;
    receipt: Receipt;
  } | null>(null);
  const [manage, setManage] = useState<{
    id: string;
    revision?: number;
  } | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuToggle = useRef<HTMLButtonElement>(null);
  const composer = useRef<HTMLDetailsElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const inspectorTitle = useRef<HTMLHeadingElement>(null);
  const [hintDismissed, dismissHint] = useState(false);
  useEffect(() => {
    function hideHint(e: KeyboardEvent) {
      if (e.key === "Escape") {
        dismissHint(true);
        if (menuOpen) {
          setMenuOpen(false);
          menuToggle.current?.focus();
        }
      }
    }
    window.addEventListener("keydown", hideHint);
    return () => window.removeEventListener("keydown", hideHint);
  }, [menuOpen]);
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
  const { labels, names, rename } = useEndpointNames(eps, org.id, accountId);
  const managed = eps.find((ep) => ep.id === manage?.id);
  // Polls contain only the host. Review the active path on demand, never
  // a pending verification candidate, and bind the write to that revision.
  async function reviewDestination(ep: Endpoint, action: string) {
    if (!ep.verifiedDestination) return true;
    if (!accountId || !ep.revision) return false;
    const { activeDestination } = await api<{
      activeDestination: { revision: number; url: string | null };
    }>(`${root}/endpoints/${ep.id}/verification`, "GET", undefined, undefined, {
      expectedUser: accountId,
    });
    if (
      !viewport.current ||
      document.hidden ||
      viewport.current.closest("[hidden]")
    )
      return false;
    if (!activeDestination.url || activeDestination.revision !== ep.revision)
      throw new ApiError(412, "Destination changed", "destination_changed");
    return window.confirm(
      `${action}?\n\n${activeDestination.url}\nRevision ${ep.revision}`,
    );
  }
  const subscriptions = eps.flatMap(topics);
  const eventTypes = [
    ...subscriptions,
    ...events.map((e) => e.type).filter((type) => !type.startsWith("lab.")),
    "order.created",
    "invoice.paid",
    "payment.received",
    "customer.registered",
  ];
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
  function go(v: Section, filterEndpoint = "") {
    setInboxEndpoint(filterEndpoint);
    setManage(null);
    setMenuOpen(false);
    setView(v);
    requestAnimationFrame(() => {
      title.current?.focus({ preventScroll: true });
      viewport.current?.scrollTo(0, 0);
    });
    setInboxDelivery("");
    if (v === "Failure Lab") setEvent(labEvent);
    setError("");
  }
  function compose() {
    go("Events");
    if (composer.current) composer.current.open = true;
    requestAnimationFrame(() =>
      composer.current?.querySelector<HTMLElement>("input,button")?.focus(),
    );
  }
  function inspectEvent(id: string) {
    setRecentFilter("");
    setEvent(id);
    go("Events");
    focusInspector();
  }
  function focusInspector() {
    requestAnimationFrame(() => {
      inspectorTitle.current?.focus({ preventScroll: true });
      inspectorTitle.current?.scrollIntoView({ block: "start" });
    });
  }
  const recent = events.slice(0, windowSize);
  const timeScale =
    recent.length > 1 &&
    Date.parse(recent[0].created_at) -
      Date.parse(recent[recent.length - 1].created_at) <
      600000
      ? preciseTime
      : chartTime;
  const totals = deliveryTotals(recent);
  const detail = data?.detail;
  const attention = totals.dead
    ? recent.filter((e) => e.dead)
    : totals.active
      ? recent.filter((e) => e.active)
      : totals.canceled
        ? recent.filter((e) => e.canceled)
        : recent;
  function inspector() {
    const fromReceipt =
      retirement &&
      [...retirement.receipt.canceled, ...retirement.receipt.inFlight].some(
        (item) => item.event === event,
      );
    const lab = view === "Failure Lab";
    const deliveries =
      view === "Inbox"
        ? detail?.deliveries.filter((d) => d.id === inboxDelivery)
        : detail?.deliveries;
    return (
      <section className="panel">
        <div className="panel-head">
          <h2 ref={inspectorTitle} tabIndex={-1}>
            {lab
              ? labEvent
                ? "Latest test results"
                : "What to expect"
              : "Event details"}
          </h2>
          <Network size={18} />
        </div>
        {lab && !labEvent ? (
          <div className="lab-preview" aria-live="polite">
            <ol>
              <li className="failed">
                <span className="badge signal">
                  {scenario === "retry_once" ? "HTTP 503" : "HTTP 410"}
                </span>
                <h3>
                  {scenario === "retry_once"
                    ? "The service is temporarily unavailable"
                    : "The destination is gone"}
                </h3>
                <p>
                  {scenario === "retry_once"
                    ? "The first attempt fails. EventRelay waits before trying the same webhook again."
                    : "The receiver rejects the first attempt because the destination no longer exists."}
                </p>
              </li>
              <li
                className={scenario === "retry_once" ? "delivered" : "failed"}
              >
                <span className="badge signal">
                  {scenario === "retry_once" ? "HTTP 200" : "No retry"}
                </span>
                <h3>
                  {scenario === "retry_once"
                    ? "The retry succeeds"
                    : "Delivery stops"}
                </h3>
                <p>
                  {scenario === "retry_once"
                    ? "The service accepts the second attempt. The delivery is complete."
                    : "EventRelay marks the delivery as failed. You can review it in the Inbox."}
                </p>
              </li>
            </ol>
          </div>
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
              <strong>{eventName(detail.type)}</strong>
              {!lab && (
                <small>
                  {detail.deliveries.length}{" "}
                  {detail.deliveries.length === 1 ? "delivery" : "deliveries"}
                </small>
              )}
            </div>
            {detail.deliveries.length === 0 && (
              <p className="empty">This event had no matching subscriptions.</p>
            )}
            {deliveries?.map((d) => (
              <div className="delivery" key={d.id}>
                <div className="flexrow">
                  <b>
                    To:{" "}
                    {labels.get(d.endpoint) ??
                      names[d.endpoint] ??
                      (d.retired ? "Retired endpoint" : "Previous endpoint")}
                  </b>
                  <Badge state={d.state} />
                </div>
                <p className="muted">
                  {d.count} {d.count === 1 ? "attempt" : "attempts"}
                </p>
                {detail.lab_scenario && (
                  <p aria-live="polite">{labResult(detail.lab_scenario, d)}</p>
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
                            : statusName(a.outcome ?? "processing")}
                        </b>
                        {a.http_status !== null && (
                          <small>{responseMeaning(a.http_status)}</small>
                        )}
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
            <details className="event-technical" key={`ids:${detail.id}`}>
              <summary>Event type and IDs</summary>
              <p className="muted">Exact event type: {detail.type}</p>
              <p>
                Event ID: <code>{detail.id}</code>{" "}
                <CopyId label="event" id={detail.id} />
              </p>
              {deliveries?.map((d) => (
                <div key={d.id}>
                  <b>
                    {labels.get(d.endpoint) ?? names[d.endpoint] ?? "Endpoint"}
                  </b>
                  <p>
                    Delivery ID: <code>{d.id}</code>{" "}
                    <CopyId label="delivery" id={d.id} />
                  </p>
                  <p>
                    Endpoint ID: <code>{d.endpoint}</code>{" "}
                    <CopyId label="endpoint" id={d.endpoint} />
                  </p>
                </div>
              ))}
            </details>
            {accountId && !offline && !signingOut && (
              <EventPayload
                key={`payload:${detail.id}`}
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
    const query = recentFilter.trim().toLowerCase();
    const matches = events.filter((e) =>
      [eventName(e.type), e.type, e.id].some((value) =>
        value.toLowerCase().includes(query),
      ),
    );
    return (
      <section className="panel">
        <div className="panel-head">
          <h2>Recent events</h2>
          <span className="count">{matches.length}</span>
        </div>
        {events.length > 0 && (
          <label className="recent-search">
            <Search size={17} />
            <input
              type="search"
              aria-label="Filter recent events"
              placeholder="Find by event name or ID"
              value={recentFilter}
              onChange={(e) => setRecentFilter(e.target.value)}
            />
          </label>
        )}
        {events.length ? (
          <div className="event-list">
            {!matches.length && (
              <p className="empty">
                No matching recent events. Try another name or search older
                deliveries in the Inbox.
              </p>
            )}
            {matches.map((e) => (
              <button
                key={e.id}
                aria-pressed={detail?.id === e.id}
                className={
                  "event-row " + (detail?.id === e.id ? "selected" : "")
                }
                onClick={() => {
                  setEvent(e.id);
                  focusInspector();
                }}
              >
                <EventIcon type={e.type} />
                <span className="event-identity">
                  <strong title={e.type}>{eventName(e.type)}</strong>
                  <small>
                    {time(e.created_at)} · {e.total}{" "}
                    {e.total === 1 ? "delivery" : "deliveries"}
                  </small>
                </span>
                <Badge state={summary(e)} />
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
    <div className="shell" data-compact={compact} data-menu={menuOpen}>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <aside
        className="sidebar"
        data-hide-hint={hintDismissed || undefined}
        onPointerOver={() => dismissHint(false)}
        onFocus={() => dismissHint(false)}
        onPointerDown={() => dismissHint(true)}
      >
        <div className="sidebar-head">
          <Brand />
          <span className="mobile-org">{org.name}</span>
          <button
            ref={menuToggle}
            className="menu-toggle"
            aria-controls="workspace-nav"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen(!menuOpen)}
          >
            {menuOpen ? <X size={18} /> : <Menu size={18} />}{" "}
            {menuOpen ? "Close" : "Menu"}
          </button>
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
        <OrganizationSwitcher
          {...{
            org,
            orgs,
            firstPage,
            morePages,
            compact,
            accountId,
            selectOrg,
            refreshOrganizations,
          }}
        />
        <nav id="workspace-nav" aria-label="Workspace">
          {sections
            .filter(([name]) => name !== "API keys" || owner)
            .map(([name, Icon]) => (
              <button
                key={name}
                aria-label={name}
                data-section={name}
                data-hint={compact ? name : undefined}
                aria-current={view === name ? "page" : undefined}
                onClick={() => go(name)}
              >
                <span className="nav-icon">
                  <Icon size={17} />
                </span>
                <span className="sidebar-text">{name}</span>
                {data && (name === "Events" || name === "Endpoints") && (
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
      <div className="body" ref={viewport}>
        <main id="main">
          <header className="page-title">
            <div>
              <h1 ref={title} tabIndex={-1}>
                {view === "Overview"
                  ? "Delivery overview"
                  : view === "Inbox"
                    ? "Delivery inbox"
                    : view}
              </h1>
              <p>
                {view === "Overview" && data && recent.length
                  ? `Based on the latest ${recent.length} ${recent.length === 1 ? "event" : "events"}${totals.canceled ? `, including ${totals.canceled} canceled ${totals.canceled === 1 ? "delivery" : "deliveries"}` : ""}.`
                  : view === "Team" && !owner
                    ? "Share your account ID to join another workspace."
                    : descriptions[view]}
              </p>
            </div>
            <span
              className={"connection " + (offline ? "off" : "")}
              role="status"
            >
              <i />
              {offline ? "Disconnected" : data ? "Live" : "Connecting"}
            </span>
            {view === "Overview" &&
              (events.length > 6 || windowSize !== 24) && (
                <select
                  aria-label="Overview range"
                  value={windowSize}
                  onChange={(e) => setWindowSize(Number(e.target.value))}
                >
                  {[6, 12, 24].map((n) => (
                    <option key={n} value={n}>
                      Last {n} events
                    </option>
                  ))}
                </select>
              )}
            {view === "Overview" && owner && recovery && events.length > 0 && (
              <button className="primary" onClick={compose}>
                <Send size={16} />
                Send event
              </button>
            )}
          </header>
          {offline && (
            <p className="notice">
              {view === "API keys"
                ? "Delivery overview unavailable. Keys are loaded separately."
                : "Connection lost. Showing the last update while we reconnect."}
            </p>
          )}
          {error && !managed && (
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
              <Outcomes events={recent} totals={totals} loaded={!!data} />
              <div className="overview-history">
                {!events.length ? (
                  <section className="first-event panel">
                    <span className="spotlight-label">
                      <Radio size={16} />
                      Getting started
                    </span>
                    <h2>
                      {data
                        ? "Waiting for the first event"
                        : "Waiting for delivery data"}
                    </h2>
                    <p>
                      {!data
                        ? "Connecting to this workspace…"
                        : enabled.length
                          ? owner
                            ? "Publish a matching event to see its delivery history here."
                            : "Delivery history will appear when a matching event is published."
                          : owner
                            ? "Enable an endpoint subscription so it can receive deliveries."
                            : "An owner can enable a subscription to start receiving deliveries."}
                    </p>
                    {owner && data && (
                      <div className="setup-actions">
                        <button
                          className="primary"
                          onClick={
                            enabled.length && recovery
                              ? compose
                              : () => go("Endpoints")
                          }
                        >
                          {enabled.length && recovery
                            ? "Send first event"
                            : "Manage endpoints"}{" "}
                          <ChevronRight size={16} />
                        </button>
                        {labEndpoints.length > 0 && (
                          <button onClick={() => go("Failure Lab")}>
                            Try a lab event
                          </button>
                        )}
                      </div>
                    )}
                    {data && (
                      <p className="setup-count">
                        {enabled.length} enabled{" "}
                        {enabled.length === 1 ? "endpoint" : "endpoints"} ·{" "}
                        {eps.length - enabled.length} paused
                      </p>
                    )}
                  </section>
                ) : (
                  <EventSpotlight
                    events={attention}
                    inspect={inspectEvent}
                    heading={
                      totals.dead
                        ? `${totals.dead} ${totals.dead === 1 ? "failed delivery needs" : "failed deliveries need"} attention`
                        : totals.active
                          ? "Deliveries in progress"
                          : totals.canceled
                            ? `${totals.canceled} ${totals.canceled === 1 ? "delivery canceled" : "deliveries canceled"}`
                            : totals.delivered
                              ? "Recent deliveries are complete"
                              : "No matching deliveries"
                    }
                  />
                )}
                <section className="panel chart">
                  <div className="panel-head">
                    <h2>
                      <Activity size={18} />
                      Delivery activity
                    </h2>
                    <small>
                      {events.length
                        ? "Deliveries per event"
                        : data
                          ? "No deliveries yet"
                          : offline
                            ? "Delivery data unavailable"
                            : "Loading delivery activity…"}
                    </small>
                  </div>
                  {events.length > 0 &&
                  totals.delivered + totals.active + totals.dead > 0 ? (
                    <ResponsiveContainer width="100%" height={216}>
                      <BarChart
                        data={[...recent].reverse()}
                        maxBarSize={24}
                        margin={{ top: 8, right: 24, bottom: 0, left: 0 }}
                      >
                        <CartesianGrid
                          vertical={false}
                          stroke="var(--line)"
                          strokeDasharray="3 4"
                        />
                        <XAxis
                          stroke="var(--muted)"
                          dataKey="created_at"
                          tickFormatter={(value) =>
                            timeScale.format(new Date(value))
                          }
                          minTickGap={20}
                          axisLine={false}
                          tickLine={false}
                          fontSize={11}
                        />
                        <YAxis
                          stroke="var(--muted)"
                          allowDecimals={false}
                          width={26}
                          axisLine={false}
                          tickLine={false}
                          fontSize={11}
                        />
                        <Tooltip
                          contentStyle={{
                            background: "var(--surface)",
                            border: "1px solid var(--line)",
                            borderRadius: 8,
                          }}
                          cursor={{ fill: "var(--paper)" }}
                          itemStyle={{ color: "var(--ink)" }}
                          labelFormatter={(_, payload) =>
                            eventName(payload[0]?.payload?.type ?? "")
                          }
                        />
                        <Bar
                          dataKey="delivered"
                          name="Delivered"
                          stackId="a"
                          fill="var(--success)"
                          radius={3}
                          isAnimationActive={false}
                        />
                        <Bar
                          dataKey="active"
                          name="In progress"
                          stackId="a"
                          fill="var(--retry)"
                          radius={3}
                          isAnimationActive={false}
                        />
                        <Bar
                          dataKey="dead"
                          name="Failed"
                          stackId="a"
                          fill="var(--failure)"
                          radius={3}
                          isAnimationActive={false}
                        />
                      </BarChart>
                    </ResponsiveContainer>
                  ) : (
                    <div className="chart-placeholder">
                      {events.length
                        ? "No active, delivered or failed jobs in this window."
                        : "The chart will fill in as deliveries arrive."}
                    </div>
                  )}
                  {recent.length > 0 && (
                    <details className="chart-values">
                      <summary>Delivery counts by event</summary>
                      <ul>
                        {recent.map((row) => (
                          <li key={row.id}>
                            <time dateTime={row.created_at}>
                              {new Date(row.created_at).toLocaleString()}
                            </time>{" "}
                            <code>{row.type}</code>
                            <p>
                              {row.delivered} delivered · {row.active} in
                              progress · {row.dead} failed · {row.canceled ?? 0}{" "}
                              canceled
                            </p>
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </section>
                <section
                  className="panel latest-panel"
                  aria-label="Latest events"
                >
                  <div className="panel-head">
                    <h2>
                      <History size={18} />
                      Latest events
                    </h2>
                    {events.length > 0 && (
                      <button className="link" onClick={() => go("Events")}>
                        Recent events <ChevronRight size={15} />
                      </button>
                    )}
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
                    </div>
                  )}
                  {recent.slice(0, 5).map((e) => (
                    <button
                      key={e.id}
                      className="recent-link"
                      onClick={() => inspectEvent(e.id)}
                    >
                      <EventIcon type={e.type} />
                      <span className="event-identity">
                        <strong title={e.type}>{eventName(e.type)}</strong>
                        <small>
                          <time dateTime={e.created_at}>
                            {time(e.created_at)}
                          </time>{" "}
                          ·{" "}
                          {e.total
                            ? `${e.delivered} of ${e.total} delivered`
                            : "No deliveries"}
                        </small>
                      </span>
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
                types={eventTypes}
                recipients={(type) =>
                  data && !offline
                    ? enabled
                        .filter((ep) => topics(ep).includes(type))
                        .map((ep) => labels.get(ep.id)!)
                    : null
                }
                panelRef={composer}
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
                initialEndpoint={inboxEndpoint}
                endpoints={labels}
                types={[...subscriptions, ...events.map((e) => e.type)]}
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
            <div className="team-space">
              {owner && accountId && (
                <TeamRoster
                  reviewKeys={() => go("API keys")}
                  accountId={accountId}
                  root={root}
                  offline={offline}
                  resetSession={resetSession}
                />
              )}
              {accountId && (
                <section className="panel team-identity">
                  <h2>
                    <UserRound size={18} />
                    Your account
                  </h2>
                  <p className="muted">
                    Share this ID with an owner to join another workspace.
                  </p>
                  <AccountId id={accountId} />
                  <p>
                    Organization ID <CopyId label="organization" id={org.id} />
                  </p>
                  <code>{org.id}</code>
                </section>
              )}
            </div>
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
                <>
                  <p className="panel-note">
                    Use the controlled receiver for tests. HTTPS endpoints start
                    paused until you verify and activate them through the API.
                  </p>
                  <form className="subscription-form" onSubmit={add}>
                    <EventTypeField types={eventTypes} />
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
                </>
              )}
              {!eps.length && <p className="empty">No subscriptions yet.</p>}
              {eps.map((ep) => (
                <div className="endpoint receiver" key={ep.id}>
                  <Webhook />
                  <span>
                    <strong>{labels.get(ep.id)}</strong>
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
                    {(topics(ep).length > 1 || names[ep.id]) && (
                      <span className="topic-list">
                        {topics(ep)
                          .slice(0, 3)
                          .map((type) => (
                            <span key={type}>{eventName(type)}</span>
                          ))}
                        {topics(ep).length > 3 && (
                          <span>+{topics(ep).length - 3} more</span>
                        )}
                      </span>
                    )}
                  </span>
                  <Badge state={ep.enabled ? "enabled" : "paused"} />
                  {owner && (
                    <button
                      aria-label={
                        (ep.enabled ? "Pause " : "Resume ") + labels.get(ep.id)
                      }
                      disabled={
                        busy ||
                        offline ||
                        (!ep.enabled && (!ep.revision || ep.awaitingActivation))
                      }
                      onClick={() =>
                        void act(async () => {
                          if (
                            !ep.enabled &&
                            !(await reviewDestination(
                              ep,
                              "Resume deliveries to this receiver",
                            ))
                          )
                            return;
                          await mutate(root + "/endpoints/" + ep.id, "PATCH", {
                            enabled: !ep.enabled,
                            expectedCurrentRevision: ep.revision,
                          });
                        })
                      }
                    >
                      {ep.enabled ? <Pause size={15} /> : <Play size={15} />}
                      {ep.enabled ? "Pause" : "Resume"}
                    </button>
                  )}
                  <button
                    aria-label={`${owner ? "Manage" : "View"} endpoint ${labels.get(ep.id)}`}
                    aria-haspopup="dialog"
                    disabled={busy}
                    onClick={() => {
                      setError("");
                      setManage({ id: ep.id, revision: ep.revision });
                    }}
                  >
                    {owner ? "Manage" : "View"}
                  </button>
                </div>
              ))}
              {managed && manage && (
                <EndpointEditor
                  key={managed.id}
                  ep={managed}
                  organizationId={org.id}
                  reviewedRevision={manage.revision}
                  name={labels.get(managed.id)!}
                  nickname={names[managed.id]}
                  rename={
                    accountId ? (value) => rename(managed.id, value) : undefined
                  }
                  owner={owner}
                  available={eventTypes}
                  deliveries={() => go("Inbox", managed.id)}
                  blocked={busy || offline}
                  busy={busy}
                  error={
                    offline
                      ? "Connection lost. Changes are unavailable until you reconnect."
                      : error
                  }
                  close={() => {
                    setManage(null);
                    setError("");
                  }}
                  subscribe={(type, done) =>
                    void act(async () => {
                      if (
                        !manage.revision ||
                        manage.revision !== managed.revision ||
                        !(await reviewDestination(
                          managed,
                          `Subscribe this receiver to ${type}`,
                        ))
                      )
                        return;
                      await mutate(
                        `${root}/endpoints/${managed.id}/subscriptions`,
                        "POST",
                        { type, expectedCurrentRevision: manage.revision },
                      );
                      done();
                    })
                  }
                  retire={() =>
                    void act(async () => {
                      const receipt = await mutate<Receipt>(
                        `${root}/endpoints/${managed.id}/retire`,
                        "POST",
                        {},
                      );
                      setRetirement({
                        id: managed.id,
                        receipt,
                        name: labels.get(managed.id)!,
                      });
                      setManage(null);
                      requestAnimationFrame(() =>
                        viewport.current
                          ?.querySelector(".retirements")
                          ?.scrollIntoView({ block: "nearest" }),
                      );
                    })
                  }
                />
              )}
              <RetirementReceipt
                names={names}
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
                  <h2>Set up a test</h2>
                  <FlaskConical size={18} />
                </div>
                <div className="lab-form">
                  <p>
                    This sends one signed event to EventRelay’s test receiver.
                    Your external services won’t receive it.
                  </p>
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
                          {labels.get(e.id)}
                        </option>
                      ))}
                    </select>
                  </label>
                  {owner && !labEndpoints.length && data && (
                    <p>
                      To run a test, add or resume a controlled receiver
                      endpoint.
                    </p>
                  )}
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
