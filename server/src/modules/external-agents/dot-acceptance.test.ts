import { describe, expect, it } from "vitest";
import {
  DOT_ASSIGNMENT_ACCEPT_WINDOW_MS,
  DOT_ASSIGNMENT_LEASE_WINDOW_MS,
  dotAssignmentDeadlines,
} from "./dot-acceptance.js";

describe("Dot assignment acceptance deadline", () => {
  it("keeps a fresh offer acceptable past the old 10-minute cutoff", () => {
    const now = 1_700_000_000_000;
    const deadlines = dotAssignmentDeadlines(now);
    expect(DOT_ASSIGNMENT_ACCEPT_WINDOW_MS).toBe(30 * 60_000);
    expect(deadlines.acceptByUnixMs - now).toBeGreaterThan(10 * 60_000);
    expect(deadlines.acceptByUnixMs - now).toBe(DOT_ASSIGNMENT_ACCEPT_WINDOW_MS);
    expect(deadlines.expiresAtUnixMs - deadlines.acceptByUnixMs).toBe(
      DOT_ASSIGNMENT_LEASE_WINDOW_MS - DOT_ASSIGNMENT_ACCEPT_WINDOW_MS,
    );
    expect(deadlines.acceptByUnixMs).toBeLessThan(deadlines.expiresAtUnixMs);
    expect(deadlines.expiresAtUnixMs - deadlines.acceptByUnixMs).toBeLessThanOrEqual(24 * 60 * 60_000);
  });
});
