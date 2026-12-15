---
status: accepted
---

# The relay transport for the interim, not HTTPS through a tunnel

The harness runs on a laptop behind NAT. The updated brief offers two transports: HTTPS ("a public https address (port 443 or 8443, with a hostname; private and loopback addresses are refused)") or Relay ("your harness connects to Sim Hours' relay MCP server … and needs no public address"). The Sim Hours guide recommends the relay "for laptops / behind NAT". We use the relay: the harness connects out to `/api/mcp/relay` with the relay key and loops `endpoint_inbox_next` → `endpoint_inbox_ack` → handle by kind (call, health, webhook, probe) → `endpoint_reply`. This replaces the spec's earlier decisions (an ngrok tunnel with a static domain, and plain JSON replies instead of SSE), which applied only to the HTTPS transport.

## Consequences

- "Nothing is signed over the relay", so the Standard Webhooks signature check (webhook-id, webhook-timestamp, webhook-signature; "Reject a timestamp more than 5 minutes off") is HTTPS-only. It is noted, not built, for the interim. The relay key itself is what proves the connection is ours.
- Repeats are still recognised without signatures: on `request_id` for deliver, `order_id` for submit_order, the webhook-id and the event's own ids for webhooks, and `message_id` for an item re-offered because it was not acknowledged.
- The Final 2 sandbox image must have an "entrypoint [that] serves the front door on `$PORT`", which is the HTTPS-style server. So the HTTPS transport and its signature check come back in Phase B.
