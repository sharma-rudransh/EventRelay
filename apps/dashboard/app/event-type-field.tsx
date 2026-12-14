import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { eventName } from "./display";

type Props = {
  types: string[];
  label?: string;
  filter?: boolean;
  readOnly?: boolean;
  initialType?: string;
  onChange?: (type: string) => void;
};

// Two identifiers can have the same display name. Only an explicit choice
// supplies a mapping; a typed custom identifier is always used verbatim.
export function EventTypeField({
  types,
  label = "Event type",
  filter,
  readOnly,
  initialType = "",
  onChange,
}: Props) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [type, setType] = useState(initialType);
  const [picked, setPicked] = useState(types.includes(initialType));
  const options = [...new Set(types)];
  const names = options.map(eventName);
  useEffect(() => {
    const form = input.current?.form;
    function reset() {
      setType("");
      setPicked(false);
    }
    form?.addEventListener("reset", reset);
    return () => form?.removeEventListener("reset", reset);
  }, []);
  function update(value: string, selected: boolean) {
    setPicked(selected);
    setType(value);
    onChange?.(value);
  }
  return (
    <div className="type-field">
      <label htmlFor={id}>{label}</label>
      <div>
        <input
          id={id}
          ref={input}
          placeholder={filter ? "Any event type" : "Choose or enter a type"}
          value={picked ? eventName(type) : type}
          title={picked ? type : undefined}
          maxLength={128}
          required={!filter}
          readOnly={readOnly}
          onChange={(e) => update(e.target.value, false)}
          onFocus={(e) => {
            if (picked) e.target.select();
          }}
        />
        <input
          type="hidden"
          name={filter ? "eventType" : "type"}
          value={type}
        />
        {!readOnly && options.length > 0 && (
          <span>
            <ChevronDown size={18} />
            <select
              aria-label={`Choose ${label.toLowerCase()}`}
              value={picked ? type : ""}
              onChange={(e) => update(e.target.value, !!e.target.value)}
            >
              <option value="">
                {filter ? "Any event type" : "Custom event type"}
              </option>
              {options.map((value, i) => (
                <option key={value} value={value}>
                  {names[i]}
                  {names.indexOf(names[i]) !== names.lastIndexOf(names[i]) &&
                    ` (${value})`}
                </option>
              ))}
            </select>
          </span>
        )}
      </div>
      {picked && type && eventName(type) !== type && (
        <small>
          Exact type: <code>{type}</code>
        </small>
      )}
    </div>
  );
}
