export type Org = { id: string; name: string; role: string };
export type EventRow = {
  id: string;
  type: string;
  created_at: string;
  delivered: number;
  dead: number;
  active: number;
  total: number;
  canceled?: number;
};
export type Delivery = {
  id: string;
  endpoint: string;
  state: string;
  count: number;
  replayed: boolean;
  retired?: boolean;
  revision?: number;
  currentRevision?: number;
  recipient?: string | null;
  attempts: {
    number: number;
    outcome: string | null;
    http_status: number | null;
    started_at: string;
  }[];
};
export type LabScenario = "retry_once" | "reject";
export type Snapshot = {
  viewerId: string;
  viewerRole: string;
  events: EventRow[];
  endpoints: {
    id: string;
    type: string;
    types?: string[];
    enabled: boolean;
    verifiedDestination?: boolean;
  }[];
  detail: {
    id: string;
    type: string;
    data: unknown;
    lab_scenario: LabScenario | null;
    deliveries: Delivery[];
  } | null;
};
export class ApiError extends Error {
  status: number;
  code?: string;
  retryAfterSeconds?: number;
  constructor(
    status: number,
    message: string,
    code?: string,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
type MutationOptions = {
  expectedUser: string;
  key?: string;
  rosterVersion?: string;
};
async function request(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
  options?: MutationOptions,
): Promise<Response> {
  const response = await fetch(path, {
    method,
    cache: "no-store",
    signal: signal ?? AbortSignal.timeout(10000),
    headers:
      method === "GET"
        ? options
          ? { "X-EventRelay-Expected-User": options.expectedUser }
          : {}
        : {
            "Content-Type": "application/json",
            "X-EventRelay-Request": "1",
            ...(options && {
              "X-EventRelay-Expected-User": options.expectedUser,
            }),
            ...(options &&
              "key" in options && {
                "Idempotency-Key": options.key,
              }),
            ...(options &&
              "rosterVersion" in options && {
                "X-EventRelay-Roster-Version": options.rosterVersion,
              }),
          },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw new ApiError(
      response.status,
      result.message ??
        String(result.error ?? response.statusText).replaceAll("_", " "),
      result.code ?? result.error,
      Number(response.headers.get("Retry-After")) || undefined,
    );
  }
  return response;
}
export async function api<T>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
  options?: MutationOptions,
): Promise<T> {
  const response = await request(path, method, body, signal, options);
  return response.status === 204 ? (undefined as T) : response.json();
}
export async function inventory<T>(
  path: string,
  after = "",
  signal?: AbortSignal,
) {
  const response = await request(
    path + (after ? "?after=" + encodeURIComponent(after) : ""),
    "GET",
    undefined,
    signal,
  );
  return {
    userId: response.headers.get("X-EventRelay-User-ID"),
    next: response.headers.get("X-EventRelay-Next"),
    list: (await response.json()) as T[],
  };
}
export function ownerAction(user: string | null) {
  return async <T = void>(path: string, method: string, body?: unknown) => {
    if (!user) throw new Error("Reload to confirm your account.");
    return api<T>(path, method, body, undefined, { expectedUser: user });
  };
}
export function message(error: unknown) {
  return error instanceof Error ? error.message : "Request failed";
}
export const shortId = (id: string) => id.slice(0, 8);
export const time = (value: string) =>
  new Date(value).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
