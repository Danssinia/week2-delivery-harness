/**
 * Which runs are active right now: a run is active from its first order until its expires_at
 * (DEFAULT 2 h after the order when the order names none). Used to cap relay reconnect waits
 * during a run (ACTIVE_RUN_RECONNECT_CAP_MS) and leave the longer back-off for quiet times.
 */
export const DEFAULT_RUN_WINDOW_MS = 2 * 60 * 60 * 1000;

export class RunActivity {
  private readonly until = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}

  order(o: { run_id: string; expires_at: string | null }): void {
    const parsed = o.expires_at ? Date.parse(o.expires_at) : NaN;
    const end = Number.isFinite(parsed) ? parsed : this.now() + DEFAULT_RUN_WINDOW_MS;
    this.until.set(o.run_id, Math.max(this.until.get(o.run_id) ?? 0, end));
  }

  active(): boolean {
    const t = this.now();
    for (const [run, end] of this.until) {
      if (end > t) return true;
      this.until.delete(run);
    }
    return false;
  }
}
