import type { DatabaseSync } from "node:sqlite";

// The receiver owns both the idempotency key and the effect. The trigger is
// part of the same SQLite statement: a failed increment rolls back the receipt.
export function receiverReceipts(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS receipts (
      delivery_id TEXT PRIMARY KEY NOT NULL,
      event_type TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS event_counts (
      event_type TEXT PRIMARY KEY NOT NULL,
      accepted INTEGER NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS count_receipt AFTER INSERT ON receipts BEGIN
      INSERT INTO event_counts (event_type, accepted) VALUES (NEW.event_type, 1)
      ON CONFLICT(event_type) DO UPDATE SET accepted = accepted + 1;
    END;
  `);
  const find = db.prepare("SELECT 1 FROM receipts WHERE delivery_id = ?");
  const insert = db.prepare(`INSERT INTO receipts (delivery_id, event_type)
    VALUES (?, ?) ON CONFLICT(delivery_id) DO NOTHING`);
  return {
    has: (id: string) => !!find.get(id),
    accept: (id: string, type: string) => insert.run(id, type),
  };
}
