// Node fetch commonly wraps a socket or DNS error in TypeError.cause.
// Only fixed classifications may leave this function, never messages or codes.
export function transportReason(error: unknown) {
  for (let depth = 0; depth < 3 && error instanceof Error; depth++) {
    if (error.name === "TimeoutError") return "timeout";
    const code = (error as NodeJS.ErrnoException).code;
    switch (code) {
      case "ENOTFOUND":
      case "EAI_AGAIN":
        return "dns";
      case "ECONNREFUSED":
        return "connection_refused";
      case "ECONNRESET":
      case "UND_ERR_SOCKET":
        return "connection_lost";
      case "ETIMEDOUT":
      case "UND_ERR_CONNECT_TIMEOUT":
      case "UND_ERR_HEADERS_TIMEOUT":
        return "timeout";
      case "CERT_HAS_EXPIRED":
      case "DEPTH_ZERO_SELF_SIGNED_CERT":
      case "SELF_SIGNED_CERT_IN_CHAIN":
      case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
      case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY":
      case "EPROTO":
        return "tls";
    }
    if (
      typeof code === "string" &&
      (code.startsWith("ERR_TLS_") || code.startsWith("ERR_SSL_"))
    )
      return "tls";
    error = error.cause;
  }
  return "transport_unknown";
}
