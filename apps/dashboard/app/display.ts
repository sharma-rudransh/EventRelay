// Format labels only. Publishing, subscription matching and search use the exact type.
function words(value: string) {
  const label = value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[._:/-]+/g, " ")
    .trim();
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export function eventName(type: string) {
  if (type === "lab.retry_once") return "Retry after a temporary failure";
  if (type === "lab.reject") return "Permanent rejection";
  return words(type) || type;
}

const states = new Map([
  ["dead_letter", "Failed"],
  ["retry_wait", "Retry scheduled"],
  ["processing", "Sending"],
  ["pending", "Queued"],
  ["partly_canceled", "Partially canceled"],
  ["no_deliveries", "No subscribers"],
  ["abandoned", "Interrupted"],
]);
export function statusName(state: string) {
  return states.get(state) ?? words(state);
}

export function responseMeaning(status: number) {
  if (status >= 200 && status < 300) return "Accepted";
  if (status === 410) return "Destination gone";
  if (status === 429) return "Too many requests";
  if (status === 503) return "Service unavailable";
  if (status >= 500) return "Server error";
  if (status >= 400) return "Request rejected";
  if (status >= 300) return "Redirect";
  return "Response received";
}
