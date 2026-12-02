"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  Activity,
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  ChevronRight,
  CircleGauge,
  FlaskConical,
  Layers3,
  List,
  LogOut,
  Network,
  Pause,
  Play,
  Radio,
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
  message,
  shortId,
  time,
  type Snapshot,
  type Org,
  type EventRow,
} from "./client";
const sections = [
  ["Overview", CircleGauge],
  ["Events", List],
  ["Endpoints", Webhook],
  ["Failure Lab", FlaskConical],
] as const;
type Section = (typeof sections)[number][0];
function Badge({ state }: { state: string }) {
  return <span className={"badge " + state}>{state.replaceAll("_", " ")}</span>;
}
function summary(e: EventRow) {
  return e.dead
    ? "dead_letter"
    : e.active
      ? "in_progress"
      : e.delivered
        ? "delivered"
        : "no_deliveries";
}
export function Workspace({
  org,
  orgs,
  selectOrg,
  signout,
  resetSession,
}: {
  org: Org;
  orgs: Org[];
  selectOrg: (id: string) => void;
  signout: () => Promise<void>;
  resetSession: () => Promise<void>;
}) {
  const [view, setView] = useState<Section>("Overview"),
    [data, setData] = useState<Snapshot | null>(null),
    [event, setEvent] = useState(""),
    [revision, refresh] = useState(0),
    [offline, setOffline] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [endpoint, setEndpoint] = useState(""),
    [scenario, setScenario] = useState("retry_once");
  const root = "/v1/organizations/" + org.id;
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
      if (!active || running) return;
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
          setData(snapshot);
          setOffline(false);
          if (
            snapshot.detail?.deliveries.some((d) =>
              ["processing", "retry_wait", "pending"].includes(d.state),
            )
          )
            interval = 250;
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
    window.addEventListener("offline", disconnected);
    return () => {
      active = false;
      ctrl.abort();
      clearTimeout(timer);
      window.removeEventListener("online", poll);
      window.removeEventListener("offline", disconnected);
    };
  }, [root, event, revision, resetSession]);
  const owner = org.role === "owner";
  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
      refresh((v) => v + 1);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const eps = data?.endpoints ?? [],
    events = data?.events ?? [],
    enabled = eps.filter((e) => e.enabled);
  const target = enabled.some((e) => e.id === endpoint)
    ? endpoint
    : (enabled[0]?.id ?? "");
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
      const r = await api<{ id: string }>(
        root + "/lab",
        "POST",
        pendingRun.current,
      );
      pendingRun.current = null;
      setEvent(r.id);
    });
  }
  function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const type = new FormData(form).get("type");
    void act(async () => {
      await api(root + "/endpoints", "POST", { type });
      form.reset();
    });
  }
  function go(v: Section) {
    setView(v);
    setError("");
  }
  const totals = events.reduce(
    (a, e) => ({
      delivered: a.delivered + e.delivered,
      active: a.active + e.active,
      dead: a.dead + e.dead,
    }),
    { delivered: 0, active: 0, dead: 0 },
  );
  const detail = data?.detail;
  function inspector() {
    return (
      <section className="panel">
        <div className="panel-head">
          <h2>Event inspector</h2>
          <Network size={18} />
        </div>
        {!detail || (event && detail.id !== event) ? (
          <p className="empty">
            {events.length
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
            {detail.deliveries.map((d) => (
              <div className="delivery" key={d.id}>
                <div className="flexrow">
                  <b>
                    Delivery <code>{shortId(d.id)}</code>
                  </b>
                  <Badge state={d.state} />
                </div>
                <p className="muted">
                  Endpoint {shortId(d.endpoint)} · {d.count} attempts
                </p>
                <ol className="attempts">
                  {d.attempts.map((a) => (
                    <li key={a.number}>
                      <span>Attempt {a.number}</span>
                      <b>
                        {a.http_status
                          ? "HTTP " + a.http_status
                          : (a.outcome ?? "Processing")}
                      </b>
                      <time>{time(a.started_at)}</time>
                    </li>
                  ))}
                </ol>
                {d.count > 6 && <small>Latest six attempts shown.</small>}
                {owner && d.state === "dead_letter" && (
                  <button
                    disabled={busy || offline}
                    onClick={() =>
                      void act(async () => {
                        await api(
                          root + "/deliveries/" + d.id + "/replay",
                          "POST",
                          { afterAttempt: d.count },
                        );
                      })
                    }
                  >
                    Replay delivery
                  </button>
                )}
              </div>
            ))}
            <details>
              <summary>Event payload</summary>
              <pre>{JSON.stringify(detail.data, null, 2)}</pre>
            </details>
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
                className={
                  "event-row " + (detail?.id === e.id ? "selected" : "")
                }
                onClick={() => setEvent(e.id)}
              >
                <span>
                  <strong>{e.type}</strong>
                  <small>
                    {shortId(e.id)} · {time(e.created_at)}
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
    <div className="shell">
      <a className="skip" href="#main">
        Skip to content
      </a>
      <aside>
        <span className="brand">
          <span className="brand-symbol">
            <Waypoints size={22} />
          </span>
          EventRelay
        </span>
        <nav aria-label="Workspace">
          {sections.map(([name, Icon]) => (
            <button
              key={name}
              aria-current={view === name ? "page" : undefined}
              onClick={() => go(name)}
            >
              <Icon size={18} />
              {name}
            </button>
          ))}
        </nav>
        <button className="logout" onClick={() => void act(signout)}>
          <LogOut size={16} />
          Sign out
        </button>
      </aside>
      <div className="body">
        <header>
          <span className="flexrow">
            <Layers3 size={16} />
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
            </select>
          </span>
          <span
            className={"connection " + (offline ? "off" : "")}
            role="status"
          >
            <i />
            {offline ? "Disconnected" : data ? "Live" : "Connecting"}
          </span>
        </header>
        <main id="main">
          <div className="page-title">
            <div>
              <small>WORKSPACE / {org.role.toUpperCase()}</small>
              <h1>{view === "Overview" ? "Delivery overview" : view}</h1>
            </div>
            {view === "Overview" && owner && (
              <button className="primary" onClick={() => go("Failure Lab")}>
                <FlaskConical size={16} />
                Open Failure Lab
              </button>
            )}
          </div>
          {offline && (
            <p className="notice">
              Connection lost. Showing the last update while we reconnect.
            </p>
          )}
          {error && (
            <p role="alert" className="notice">
              {error}
            </p>
          )}
          {view === "Overview" && (
            <>
              <div className="metrics">
                {(
                  [
                    ["Delivered", totals.delivered, Check],
                    ["In progress", totals.active, Activity],
                    ["Dead letters", totals.dead, ArrowDownLeft],
                  ] as const
                ).map(([name, value, Icon]) => (
                  <div className="metric" key={name}>
                    <span>
                      <Icon size={16} />
                      {name}
                    </span>
                    <strong>{data ? value : "—"}</strong>
                  </div>
                ))}
              </div>
              <section className="panel chart">
                <div className="panel-head">
                  <div>
                    <h2>Delivery activity</h2>
                    <small>Deliveries per event · latest 24 events</small>
                  </div>
                  <Radio size={19} />
                </div>
                {events.length ? (
                  <ResponsiveContainer width="100%" height={164}>
                    <BarChart
                      data={[...events].reverse()}
                      maxBarSize={34}
                      margin={{ top: 8, right: 12, bottom: 0, left: 0 }}
                    >
                      <CartesianGrid
                        vertical={false}
                        stroke="#e3e9e5"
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
                        fill="#087965"
                        isAnimationActive={false}
                      />
                      <Bar
                        dataKey="active"
                        name="In progress"
                        stackId="a"
                        fill="#d69b33"
                        isAnimationActive={false}
                      />
                      <Bar
                        dataKey="dead"
                        name="Dead letters"
                        stackId="a"
                        fill="#c65343"
                        isAnimationActive={false}
                      />
                    </BarChart>
                  </ResponsiveContainer>
                ) : (
                  <p className="empty">
                    Waiting for the first event in this organization.
                  </p>
                )}
              </section>
            </>
          )}
          {(view === "Overview" || view === "Events") && (
            <div className="columns">
              {activity()}
              {inspector()}
            </div>
          )}
          {view === "Endpoints" && (
            <section className="panel">
              <div className="panel-head">
                <h2>Receiver subscriptions</h2>
                <span className="count">{eps.length} / 16</span>
              </div>
              {owner && (
                <form className="inline-form" onSubmit={add}>
                  <label>
                    Event type
                    <input
                      name="type"
                      placeholder="order.created"
                      required
                      maxLength={128}
                    />
                  </label>
                  <button disabled={busy || offline} className="primary">
                    Add endpoint
                  </button>
                </form>
              )}
              {!eps.length && <p className="empty">No subscriptions yet.</p>}
              {eps.map((ep) => (
                <div className="endpoint" key={ep.id}>
                  <Webhook />
                  <span>
                    <strong>{ep.type}</strong>
                    <small>Controlled receiver · {shortId(ep.id)}</small>
                  </span>
                  <Badge state={ep.enabled ? "enabled" : "paused"} />
                  {owner && (
                    <button
                      aria-label={(ep.enabled ? "Pause " : "Resume ") + ep.type}
                      disabled={busy || offline}
                      onClick={() =>
                        void act(async () => {
                          await api(root + "/endpoints/" + ep.id, "PATCH", {
                            enabled: !ep.enabled,
                          });
                        })
                      }
                    >
                      {ep.enabled ? <Pause size={15} /> : <Play size={15} />}
                    </button>
                  )}
                </div>
              ))}
            </section>
          )}
          {view === "Failure Lab" && (
            <div className="columns">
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
                  <div className="route">
                    <span>{scenario === "retry_once" ? "503" : "410"}</span>
                    <ArrowUpRight size={16} />
                    <b>
                      {scenario === "retry_once"
                        ? "Retry → 200"
                        : "Dead letter"}
                    </b>
                  </div>
                  <label>
                    Endpoint
                    <select
                      value={target}
                      onChange={(e) => setEndpoint(e.target.value)}
                    >
                      {!enabled.length && (
                        <option value="">No active endpoints</option>
                      )}
                      {enabled.map((e) => (
                        <option key={e.id} value={e.id}>
                          {e.type} · {shortId(e.id)}
                        </option>
                      ))}
                    </select>
                  </label>
                  {!owner ? (
                    <p>Only organization owners can run scenarios.</p>
                  ) : !enabled.length ? (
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
