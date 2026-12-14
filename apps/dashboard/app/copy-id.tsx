import { useState } from "react";
import { Check, Copy } from "lucide-react";

export function CopyId({ label, id }: { label: string; id: string }) {
  const [result, setResult] = useState<"copied" | "manual" | null>(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(id);
      setResult("copied");
    } catch {
      setResult("manual");
    }
  }
  return (
    <span className="copy-id">
      <button
        type="button"
        aria-label={`Copy ${label} ID`}
        title={`Copy ${label} ID`}
        onClick={copy}
        onBlur={() =>
          setResult((current) => (current === "copied" ? null : current))
        }
      >
        {result === "copied" ? <Check size={15} /> : <Copy size={15} />}
      </button>
      {result === "copied" && (
        <span className="sr-only" role="status">
          ID copied
        </span>
      )}
      {result === "manual" && (
        <input
          aria-label={`Full ${label} ID`}
          readOnly
          value={id}
          onFocus={(e) => e.target.select()}
        />
      )}
    </span>
  );
}
