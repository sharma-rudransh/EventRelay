import { useState } from "react";
import type { Snapshot } from "./client";
import { eventName } from "./display";

export type Endpoint = Snapshot["endpoints"][number];

export function topics(ep: Endpoint) {
  return ep.types ?? [ep.type];
}

const groups = new Map([
  ["order", "Orders"],
  ["invoice", "Billing"],
  ["payment", "Payments"],
  ["customer", "Customers"],
  ["shipment", "Shipping"],
  ["cart", "Shopping cart"],
  ["subscription", "Subscriptions"],
]);

function defaultName(ep: Endpoint) {
  const types = topics(ep);
  if (types.length === 1) return eventName(ep.type);
  const labels = new Set(
    types.map((type) => {
      const subject = type.split(".")[0];
      return groups.get(subject) ?? eventName(subject);
    }),
  );
  return [...labels].slice(0, 2).join(" & ") || "Endpoint";
}

// Nicknames are a private view preference. Routing always uses the endpoint ID.
export function useEndpointNames(
  endpoints: Endpoint[],
  org: string,
  account: string | null,
) {
  const key = `eventrelay:endpoints:${JSON.stringify([org, account])}`;
  const [names, setNames] = useState<Record<string, string>>(() => {
    if (!account || typeof window === "undefined") return {};
    try {
      const value = JSON.parse(sessionStorage.getItem(key) ?? "{}");
      return Object.fromEntries(
        Object.entries(value).filter(
          (entry): entry is [string, string] =>
            typeof entry[1] === "string" && entry[1].length <= 48,
        ),
      );
    } catch {
      return {};
    }
  });
  const labels = new Map<string, string>();
  const used = new Set<string>();
  // A later subscription change must not take a user's chosen nickname.
  const namedFirst = endpoints
    .slice()
    .sort((a, b) => Number(!!names[b.id]) - Number(!!names[a.id]));
  for (const ep of namedFirst) {
    const base = names[ep.id] || defaultName(ep);
    let label = base;
    for (let i = 2; used.has(label.toLowerCase()); i++)
      label = `${base} (${i})`;
    used.add(label.toLowerCase());
    labels.set(ep.id, label);
  }
  function rename(id: string, name: string) {
    if (
      name &&
      [...labels].some(
        ([other, label]) =>
          other !== id && label.toLowerCase() === name.toLowerCase(),
      )
    )
      return "Choose a name that’s different from your other endpoints.";
    const next = { ...names };
    if (name) next[id] = name;
    else delete next[id];
    try {
      if (!account) return "Account information unavailable.";
      sessionStorage.setItem(key, JSON.stringify(next));
    } catch {
      return "Your browser couldn’t save this name. Check tab storage permissions.";
    }
    setNames(next);
    return "";
  }
  return { labels, rename, names };
}
