import { useRef, useState } from "react";

export function AccountId({ id }: { id: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [notice, setNotice] = useState("");
  return (
    <div className="account-id">
      <label>
        Your account ID
        <input ref={input} readOnly value={id} />
      </label>
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(id);
            setNotice("Account ID copied.");
          } catch {
            input.current?.focus();
            input.current?.select();
            setNotice("ID selected. Use your device’s copy command.");
          }
        }}
      >
        Copy ID
      </button>
      {notice && <small role="status">{notice}</small>}
    </div>
  );
}
