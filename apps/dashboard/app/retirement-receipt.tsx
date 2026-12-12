"use client";
import { useState } from "react";
import { api, message, shortId } from "./client";

type Entry = { id: string; event: string };
export type Receipt = { canceled: Entry[]; inFlight: Entry[] };
type Selected = { id: string; receipt: Receipt };
type Retired = { id: string; types: string[]; retiredAt: string };

export function RetirementReceipt({
  root,
  latest,
  inspect,
}: {
  root: string;
  latest: Selected | null;
  inspect: (event: string, selected: Selected) => void;
}) {
  const [selected, select] = useState(latest);
  const [page, setPage] = useState<Retired[] | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function load(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  function list(after = "") {
    void load(async () => {
      const { items } = await api<{ items: Retired[] }>(
        `${root}/endpoints?retired=true${after ? "&after=" + after : ""}`,
      );
      setPage(items);
    });
  }
  return (
    <div className="retirements">
      {selected && (
        <section aria-label="Retirement receipt">
          <h3>Endpoint retired · {shortId(selected.id)}</h3>
          <p role="status">
            {selected.receipt.canceled.length} canceled ·{" "}
            {selected.receipt.inFlight.length} in flight at retirement
          </p>
          {(["canceled", "inFlight"] as const).map((group) => {
            const items = selected.receipt[group];
            return (
              items.length > 0 && (
                <details key={group}>
                  <summary>
                    {group === "canceled"
                      ? "Canceled deliveries"
                      : "In flight at retirement"}{" "}
                    ({items.length})
                  </summary>
                  {group === "inFlight" && (
                    <p>
                      These requests may have reached the receiver. Inspect the
                      event for the latest attempt.
                    </p>
                  )}
                  <ul>
                    {items.map((item) => (
                      <li key={item.id}>
                        <button
                          title={item.id}
                          onClick={() => inspect(item.event, selected)}
                        >
                          Inspect delivery {shortId(item.id)}
                        </button>
                      </li>
                    ))}
                  </ul>
                </details>
              )
            );
          })}
        </section>
      )}
      <button disabled={busy} onClick={() => list()}>
        View retired endpoints
      </button>
      {page && (
        <>
          <ul>
            {page.map((ep) => (
              <li key={ep.id}>
                <button
                  disabled={busy}
                  onClick={() =>
                    void load(async () => {
                      select(await api<Selected>(`${root}/endpoints/${ep.id}`));
                    })
                  }
                >
                  {ep.types.join(", ") || "Endpoint"} · {shortId(ep.id)}
                </button>{" "}
                <small>{new Date(ep.retiredAt).toLocaleString()}</small>
              </li>
            ))}
          </ul>
          {!page.length && <p>No more retired endpoints.</p>}
          {page.length === 16 && (
            <button disabled={busy} onClick={() => list(page[15].id)}>
              Next page
            </button>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
