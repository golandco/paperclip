/**
 * Bounded acceptance lease for a fresh Dot assignment.
 *
 * The previous 10-minute window expired before Dot could accept queued offers
 * (PM-07): every miss became `dot_assignment_expired` → failed run → blocked
 * task. Keep the acceptance window long enough for a waking Dot to claim the
 * offer, while the overall assignment lease remains bounded at two hours.
 */
export const DOT_ASSIGNMENT_ACCEPT_WINDOW_MS = 30 * 60_000;
export const DOT_ASSIGNMENT_LEASE_WINDOW_MS = 2 * 60 * 60_000;

export function dotAssignmentDeadlines(nowMs: number): { acceptByUnixMs: number; expiresAtUnixMs: number } {
  const base = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
  return {
    acceptByUnixMs: base + DOT_ASSIGNMENT_ACCEPT_WINDOW_MS,
    expiresAtUnixMs: base + DOT_ASSIGNMENT_LEASE_WINDOW_MS,
  };
}
