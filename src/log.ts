/**
 * Local logs, one JSON object per line. `logs/` is in .gitignore: raw items can hold world
 * tokens, so these files stay on this machine. The relay key is never logged.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export interface Logger {
  /** Every raw inbox item exactly as received (to learn the real item shapes). */
  item(raw: unknown): void;
  /** Everything else: acks, replies with time left, reconnects, errors. */
  event(name: string, fields?: Record<string, unknown>): void;
  /** The delivery log: one record per delivery served (src/deliver.ts, DeliveryRecord). */
  delivery(record: Record<string, unknown>): void;
}

export function fileLogger(dir: string, echo: (line: string) => void = (l) => console.log(l)): Logger {
  mkdirSync(dir, { recursive: true });
  const write = (file: string, record: Record<string, unknown>) => {
    const line = JSON.stringify({ at: new Date().toISOString(), ...record });
    appendFileSync(join(dir, file), line + "\n");
    return line;
  };
  return {
    item(raw) {
      write("relay-items.jsonl", { item: raw });
    },
    event(name, fields = {}) {
      echo(write("harness.jsonl", { event: name, ...fields }));
    },
    delivery(record) {
      write("deliveries.jsonl", record);
    },
  };
}

export function memoryLogger() {
  const items: unknown[] = [];
  const events: Array<{ event: string } & Record<string, unknown>> = [];
  const deliveries: Array<Record<string, unknown>> = [];
  const logger: Logger = {
    item: (raw) => items.push(raw),
    event: (name, fields = {}) => events.push({ event: name, ...fields }),
    delivery: (record) => deliveries.push(record),
  };
  return { logger, items, events, deliveries };
}
