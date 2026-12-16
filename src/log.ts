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
  /** Every raw world reply, secrets masked (src/world-client.ts). Not echoed to the console. */
  worldReply(record: Record<string, unknown>): void;
}

/** Keys whose values are secrets. `idempotency_key` is not one. */
const SECRET_KEY = /token|secret|password|authorization|api[_-]?key|bearer|cookie|credential/i;
/** `"some_token": "…"` inside text that is not valid JSON. */
const SECRET_PAIR = /("[^"]*(?:token|secret|password|api[_-]?key)[^"]*"\s*:\s*)"[^"]*"/gi;
/** Values that look like secrets wherever they are. */
const SECRET_VALUE = /swrelay\.v1\.[^\s"']+|Bearer\s+[^\s"']+|eyJ[\w-]{10,}\.[\w-]+\.[\w-]+/g;

/** A copy of `v` with secret-looking keys and values replaced by "[masked]". */
export function maskSecrets(v: unknown, key = ""): unknown {
  if (Array.isArray(v)) return v.map((x) => maskSecrets(x, key));
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskSecrets(x, k)]));
  }
  if (typeof v === "string") {
    if (SECRET_KEY.test(key) && !/idempotency/i.test(key)) return "[masked]";
    // JSON inside a string (an MCP text content) is masked field by field too.
    const t = v.trim();
    if ((t.startsWith("{") || t.startsWith("[")) && t.length < 2_000_000) {
      try {
        return JSON.stringify(maskSecrets(JSON.parse(t)));
      } catch {
        /* not JSON */
      }
    }
    return v.replace(SECRET_VALUE, "[masked]").replace(SECRET_PAIR, '$1"[masked]"');
  }
  return v;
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
    worldReply(record) {
      write("world-replies.jsonl", maskSecrets(record) as Record<string, unknown>);
    },
  };
}

export function memoryLogger() {
  const items: unknown[] = [];
  const events: Array<{ event: string } & Record<string, unknown>> = [];
  const deliveries: Array<Record<string, unknown>> = [];
  const worldReplies: Array<Record<string, unknown>> = [];
  const logger: Logger = {
    item: (raw) => items.push(raw),
    event: (name, fields = {}) => events.push({ event: name, ...fields }),
    delivery: (record) => deliveries.push(record),
    worldReply: (record) => worldReplies.push(maskSecrets(record) as Record<string, unknown>),
  };
  return { logger, items, events, deliveries, worldReplies };
}
