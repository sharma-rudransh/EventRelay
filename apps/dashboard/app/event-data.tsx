import { Plus, Trash2 } from "lucide-react";

type Field = {
  name: string;
  kind: "text" | "number" | "boolean";
  value: string;
};
export type Editor = { fields: Field[] } | { json: string };
const emptyField = (): Field => ({ name: "", kind: "text", value: "" });

export function initialEditor(data?: Record<string, unknown>): Editor {
  return data
    ? { json: JSON.stringify(data, null, 2) }
    : { fields: [emptyField()] };
}

function safeNumber(n: number) {
  return (
    Number.isFinite(n) && (!Number.isInteger(n) || Number.isSafeInteger(n))
  );
}

export function eventData(editor: Editor): Record<string, unknown> {
  if ("json" in editor) {
    let parsed;
    try {
      parsed = JSON.parse(editor.json, (_, v: unknown) => {
        if (typeof v === "number" && !safeNumber(v)) throw Error();
        return v;
      });
    } catch {
      throw Error(
        "Enter valid JSON. Put large numeric IDs in quotes to keep every digit.",
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw Error(
        "Event data must be a JSON object, starting with { and ending with }.",
      );
    return parsed;
  }
  const entries = new Map<string, unknown>();
  editor.fields.forEach(({ name, kind, value }, i) => {
    if (!name && !value && kind === "text") return;
    if (!name.trim()) throw Error(`Enter a name for field ${i + 1}.`);
    if (name !== name.trim())
      throw Error(`Remove the extra spaces around the name of field ${i + 1}.`);
    if (entries.has(name))
      throw Error(`“${name}” is used twice. Give each field a different name.`);
    if (kind === "number") {
      if (
        !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?$/.test(value.trim()) ||
        !safeNumber(Number(value))
      )
        throw Error(
          `Enter a number for “${name}”, or choose Text to keep the exact digits.`,
        );
      entries.set(name, Number(value));
    } else entries.set(name, kind === "boolean" ? value === "true" : value);
  });
  return Object.fromEntries(entries);
}

function asFields(data: Record<string, unknown>): Editor {
  const entries = Object.entries(data);
  if (entries.length > 100) throw Error("Use JSON for more than 100 fields.");
  const fields = entries.map(([name, value]): Field => {
    if (
      !name.trim() ||
      name !== name.trim() ||
      /[\r\n]/.test(name) ||
      typeof value === "object" ||
      (typeof value === "string" && /[\r\n]/.test(value))
    )
      throw Error(
        "Keep this data in JSON. Fields support named, single-line text, numbers and yes/no values.",
      );
    return {
      name,
      kind:
        typeof value === "number"
          ? "number"
          : typeof value === "boolean"
            ? "boolean"
            : "text",
      value: String(value),
    };
  });
  return { fields: fields.length ? fields : [emptyField()] };
}

export function EventData({
  editor,
  change,
  report,
  locked,
}: {
  editor: Editor;
  change: (next: Editor) => void;
  report: (error: string) => void;
  locked: boolean;
}) {
  const fields = "fields" in editor ? editor.fields : null;
  function switchMode() {
    try {
      const data = eventData(editor);
      change(fields ? initialEditor(data) : asFields(data));
      report("");
    } catch (e) {
      report((e as Error).message);
    }
  }
  function edit(index: number, patch: Partial<Field>) {
    if (fields)
      change({
        fields: fields.map((field, i) =>
          i === index ? { ...field, ...patch } : field,
        ),
      });
  }
  return (
    <div className="event-data">
      <div className="flexrow">
        <h3>Event data</h3>
        <button
          className="link"
          type="button"
          onClick={switchMode}
          disabled={locked}
        >
          {fields ? "Edit JSON" : "Use fields"}
        </button>
      </div>
      {"json" in editor ? (
        <textarea
          aria-label="Event data (JSON)"
          value={editor.json}
          onChange={(e) => change({ json: e.target.value })}
          rows={6}
          spellCheck={false}
          required
          readOnly={locked}
        />
      ) : (
        <>
          <p>
            Add details one row at a time. Use Text for IDs, including ones that
            start with zero.
          </p>
          {editor.fields.map(({ name, value, kind }, i) => (
            <div className="data-row" key={i}>
              <label>
                Field name
                <input
                  aria-label={`Field name ${i + 1}`}
                  value={name}
                  placeholder="Order number"
                  readOnly={locked}
                  onChange={(e) => edit(i, { name: e.target.value })}
                />
              </label>
              <label>
                Value
                {kind === "boolean" ? (
                  <select
                    aria-label={`Value ${i + 1}`}
                    value={value}
                    disabled={locked}
                    onChange={(e) => edit(i, { value: e.target.value })}
                  >
                    <option value="true">Yes</option>
                    <option value="false">No</option>
                  </select>
                ) : (
                  <input
                    aria-label={`Value ${i + 1}`}
                    placeholder={kind === "text" ? "ORD-1042" : "49.95"}
                    inputMode={kind === "number" ? "decimal" : "text"}
                    value={value}
                    readOnly={locked}
                    onChange={(e) => edit(i, { value: e.target.value })}
                  />
                )}
              </label>
              <label>
                Type
                <select
                  aria-label={`Type ${i + 1}`}
                  disabled={locked}
                  value={kind}
                  onChange={(e) => {
                    const next = e.target.value as Field["kind"];
                    edit(i, {
                      kind: next,
                      value:
                        next === "boolean"
                          ? value === "false"
                            ? "false"
                            : "true"
                          : value,
                    });
                  }}
                >
                  <option value="text">Text</option>
                  <option value="number">Number</option>
                  <option value="boolean">Yes / No</option>
                </select>
              </label>
              <button
                type="button"
                aria-label={`Remove field ${i + 1}`}
                disabled={locked}
                onClick={() =>
                  change({
                    fields:
                      editor.fields.length === 1
                        ? [emptyField()]
                        : editor.fields.filter((_, index) => index !== i),
                  })
                }
              >
                <Trash2 size={16} />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="link"
            disabled={locked || editor.fields.length >= 100}
            onClick={() => change({ fields: [...editor.fields, emptyField()] })}
          >
            <Plus size={16} />
            Add field
          </button>
        </>
      )}
    </div>
  );
}
