// Preserve Docker connectivity and host tooling, but never borrow installation
// credentials, Compose overrides or permission to contact external receivers.
export function isolatedEnvironment(parent = process.env) {
  return Object.fromEntries(
    Object.entries(parent).filter(
      ([key]) =>
        !/^(?:COMPOSE_|EVENTRELAY_|BETTER_AUTH_|PG|WEBHOOK_|API_PORT$|(?:API_DB|WORKER_DB|RETENTION_DB|QUEUE_MONITOR)_PASSWORD$)/i.test(
          key,
        ),
    ),
  );
}

export function fixtureEnvironment(parent = process.env) {
  return {
    ...isolatedEnvironment(parent),
    COMPOSE_DISABLE_ENV_FILE: "1",
    EVENTRELAY_RECEIVER_HOSTS: "",
    EVENTRELAY_DELIVERY_HOSTS: "",
    EVENTRELAY_ENDPOINT_MASTER_KEYS: "",
  };
}
