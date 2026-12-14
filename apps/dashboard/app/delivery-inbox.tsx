"use client";
import { useEffect, useState, type FormEvent } from "react";
import { ChevronRight } from "lucide-react";
import { api, ApiError, message } from "./client";
import { eventName, statusName } from "./display";
import { EventTypeField } from "./event-type-field";

type Item = {
  id: string;
  endpointId: string;
  eventId: string;
  eventType: string;
  eventCreatedAt: string;
  state: string;
  attemptCount: number;
  lastAttempt: { httpStatus: number | null; outcome: string | null } | null;
  nextAttemptAt: string | null;
};
type Results = { items: Item[]; nextCursor: string | null };
const uuid = "[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}";
const dateTime = (value: string) => new Date(value).toLocaleString();

function ResultsPage({
  endpoints,
  url,
  inspect,
  older,
  resetSession,
}: {
  endpoints: Map<string, string>;
  url: string;
  inspect: (item: Item) => void;
  older: (cursor: string) => void;
  resetSession: () => Promise<void>;
}) {
  const [page, setPage] = useState<Results | null>(null);
  const [notice, setNotice] = useState("Searching deliveries…");
  const [failed, setFailed] = useState(false);
  const [run, rerun] = useState(0);
  useEffect(() => {
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load(retried = false) {
      setFailed(false);
      setNotice("Searching deliveries…");
      try {
        const result = await api<Results>(
          url,
          "GET",
          undefined,
          AbortSignal.any([ctrl.signal, AbortSignal.timeout(10000)]),
        );
        if (!ctrl.signal.aborted) setPage(result);
      } catch (e) {
        if (ctrl.signal.aborted) return;
        if (e instanceof ApiError && [401, 404].includes(e.status)) {
          void resetSession();
        } else if (
          e instanceof ApiError &&
          e.status === 429 &&
          e.code === "delivery_search_busy"
        ) {
          const seconds = Math.max(1, e.retryAfterSeconds ?? 1);
          setNotice(
            retried
              ? "Search is still busy. Please try again shortly."
              : `Search is busy. Retrying in ${seconds} seconds…`,
          );
          timer = setTimeout(
            () => (retried ? setFailed(true) : void load(true)),
            seconds * 1000,
          );
        } else {
          setNotice("Could not load deliveries: " + message(e));
          setFailed(true);
        }
      }
    }
    void load();
    return () => {
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [url, run, resetSession]);
  if (!page)
    return (
      <div className="empty" aria-live="polite">
        {notice}{" "}
        {failed && <button onClick={() => rerun(run + 1)}>Try again</button>}
      </div>
    );
  return (
    <>
      {!page.items.length && (
        <p className="empty" role="status">
          No deliveries match these filters.
        </p>
      )}
      {page.items.map((item) => (
        <button
          type="button"
          className="event-row inbox-row"
          key={item.id}
          onClick={() => inspect(item)}
        >
          <span className="event-identity">
            <strong title={item.eventType}>{eventName(item.eventType)}</strong>
            <small>{dateTime(item.eventCreatedAt)}</small>
          </span>
          <span className="inbox-attempt">
            <span>
              {item.attemptCount}{" "}
              {item.attemptCount === 1 ? "attempt" : "attempts"}
              {item.lastAttempt &&
                ` · ${item.lastAttempt.httpStatus !== null ? `HTTP ${item.lastAttempt.httpStatus}` : statusName(item.lastAttempt.outcome ?? "in_progress")}`}
            </span>
            <small>
              To: {endpoints.get(item.endpointId) ?? "Previous endpoint"}
            </small>
            {item.nextAttemptAt && (
              <small>Next retry: {dateTime(item.nextAttemptAt)}</small>
            )}
          </span>
          <span className={"badge signal " + item.state}>
            {statusName(item.state)}
          </span>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      ))}
      {page.nextCursor && (
        <div className="inbox-paging">
          <button onClick={() => older(page.nextCursor!)}>
            Older deliveries
          </button>
        </div>
      )}
    </>
  );
}

export function DeliveryInbox({
  initialEndpoint,
  endpoints,
  types,
  root,
  inspect,
  inspecting,
  resetSession,
}: {
  initialEndpoint: string;
  endpoints: Map<string, string>;
  types: string[];
  root: string;
  inspect: (item: Item) => void;
  inspecting: boolean;
  resetSession: () => Promise<void>;
}) {
  const [filters, setFilters] = useState(
    initialEndpoint
      ? new URLSearchParams({ endpointId: initialEndpoint }).toString()
      : "status=dead_letter",
  );
  const [positions, setPositions] = useState<string[]>([]);
  const [validation, setValidation] = useState("");
  const [revision, refresh] = useState(0);
  const [target, setTarget] = useState(initialEndpoint);
  function search(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const query = new URLSearchParams();
    for (const [name, value] of new FormData(e.currentTarget)) {
      if (typeof value !== "string" || !value.trim()) continue;
      query.set(
        name,
        ["from", "until"].includes(name)
          ? new Date(value).toISOString()
          : value.trim(),
      );
    }
    if (
      query.has("from") &&
      query.has("until") &&
      query.get("from")! >= query.get("until")!
    ) {
      setValidation("The end time must be later than the start time.");
      return;
    }
    applyFilters(query.toString());
  }
  function applyFilters(filters: string) {
    setValidation("");
    setFilters(filters);
    setPositions([]);
    refresh((v) => v + 1);
  }
  const query = new URLSearchParams(filters);
  const cursor = positions.at(-1);
  if (cursor) query.set("after", cursor);
  const url = `${root}/deliveries?${query}`;
  return (
    <section className="panel" hidden={inspecting} aria-label="Delivery search">
      <div className="panel-head">
        <h2>Search deliveries</h2>
      </div>
      <form className="inbox-filters" onSubmit={search}>
        <div className="inbox-fields">
          <label>
            Status
            <select
              name="status"
              defaultValue={initialEndpoint ? "" : "dead_letter"}
            >
              <option value="dead_letter">Failed deliveries</option>
              <option value="retry_wait">Scheduled retries</option>
              <option value="">All statuses</option>
              <option value="delivered">Delivered</option>
              <option value="pending">Pending</option>
              <option value="processing">Processing</option>
              <option value="canceled">Canceled</option>
            </select>
          </label>
          <EventTypeField types={types} filter />
          <label>
            Endpoint
            <select
              value={target}
              name={target === "custom" ? undefined : "endpointId"}
              onChange={(e) => setTarget(e.target.value)}
            >
              <option value="">All endpoints</option>
              {[...endpoints].map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
              {target && target !== "custom" && !endpoints.has(target) && (
                <option value={target}>Previous endpoint</option>
              )}
              <option value="custom">Enter an endpoint ID</option>
            </select>
          </label>
          {target === "custom" && (
            <label>
              Endpoint ID
              <input
                name="endpointId"
                placeholder="Endpoint UUID"
                pattern={uuid}
                title="Enter a complete endpoint UUID"
                required
              />
            </label>
          )}
          <button className="primary">Search</button>
          <button
            type="button"
            onClick={(event) => {
              const form = event.currentTarget.form!;
              form.reset();
              setTarget("");
              form.querySelector<HTMLSelectElement>(
                'select[name="status"]',
              )!.value = "";
              applyFilters("");
            }}
          >
            Clear filters
          </button>
        </div>
        <details>
          <summary>Filter by ID or time</summary>
          <div className="inbox-fields">
            <label>
              Delivery ID
              <input
                name="deliveryId"
                placeholder="Delivery UUID"
                pattern={uuid}
                title="Enter a complete delivery UUID"
              />
            </label>
            <label>
              Created from (local)
              <input name="from" type="datetime-local" />
            </label>
            <label>
              Created before (local)
              <input name="until" type="datetime-local" />
            </label>
          </div>
        </details>
        {validation && <p role="alert">{validation}</p>}
      </form>
      <div className="panel-head">
        <h2>Results</h2>
        <span>Page {positions.length + 1}</span>
        {positions.length > 0 && (
          <button onClick={() => setPositions((p) => p.slice(0, -1))}>
            Newer deliveries
          </button>
        )}
      </div>
      {!inspecting && (
        <ResultsPage
          endpoints={endpoints}
          key={url + ":" + revision}
          url={url}
          inspect={inspect}
          older={(c) => setPositions((p) => [...p, c])}
          resetSession={resetSession}
        />
      )}
    </section>
  );
}
