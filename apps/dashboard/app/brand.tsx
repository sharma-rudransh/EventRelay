export function RelayMark() {
  return (
    <svg
      className="brand-symbol"
      aria-hidden="true"
      viewBox="0 0 38 35"
      fill="currentColor"
      strokeLinecap="round"
    >
      <path d="M1 28 13 7h7L8 28Zm11 0L24 7h7L19 28Zm11 0 7-12h7l-7 12Z" />
    </svg>
  );
}

export function Brand() {
  return (
    <span className="brand" aria-label="EventRelay">
      <RelayMark />
      <span className="sidebar-text">EventRelay</span>
    </span>
  );
}
