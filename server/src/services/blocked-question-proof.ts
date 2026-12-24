/**
 * Pure proof for "this blocked task is waiting on the agent's own question,
 * and the current applied blocked status decision still owns that wait".
 *
 * Native decisions record the exact pending interaction ids in
 * `awaitingInteractionIds`. Comment-driven legacy blocks can instead carry an
 * agent-owned `unblockDescriptor` when the latest applied decision preserved
 * the prior blocked status (`prior_status_terminal_preserved`); that legacy
 * proof is accepted only when the descriptor unambiguously names this exact
 * interaction and the interaction was resolved for this block. In both cases
 * the decision's `projectedStatusVersion` must still equal the issue's
 * authoritative `statusVersion`. Other manual or unrelated blocks stay parked.
 */
export const AGENT_REPORTED_BLOCKER_REASON_CODES = [
  "current_track_blocker_waiting",
  "task_wide_blocker_bound",
  "native_agent_blocker_needs_person",
  "native_environment_blocker_exhausted",
] as const;

const PRIOR_STATUS_TERMINAL_PRESERVED = "prior_status_terminal_preserved";
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export interface AgentBlockingQuestionDecision {
  applicationState?: string | null;
  toStatus?: string | null;
  reasonCode?: string | null;
  decisionJson?: unknown;
}

export interface AgentBlockingQuestionProofInput {
  interactionId: string;
  agentId: string;
  issueStatus?: string | null;
  issueAssigneeAgentId?: string | null;
  issueStatusVersion?: number | string | null;
  blockedTransitionAt?: Date | string | null;
  interactionResolvedAt?: Date | string | null;
  unblockDescriptor?: unknown;
  decision?: AgentBlockingQuestionDecision | null;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function versionNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === "string" && /^[0-9]+$/.test(value.trim())) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function timestampMs(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "string" || typeof value === "number") {
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function agentDescriptorNamesOnlyInteraction(
  descriptor: unknown,
  agentId: string,
  interactionId: string,
): boolean {
  const value = object(descriptor);
  const owner = object(value.owner);
  if (owner.agentId !== agentId || typeof value.action !== "string") return false;
  const namedIds = new Set(
    (value.action.match(UUID_PATTERN) ?? []).map((id) => id.toLowerCase()),
  );
  return namedIds.size === 1 && namedIds.has(interactionId.toLowerCase());
}

export function hasAgentBlockingQuestionProof(input: AgentBlockingQuestionProofInput): boolean {
  if (input.issueStatus !== "blocked" || input.issueAssigneeAgentId !== input.agentId) {
    return false;
  }
  const decision = input.decision;
  if (!decision || decision.applicationState !== "applied" || decision.toStatus !== "blocked") {
    return false;
  }
  const decisionJson = object(decision.decisionJson);
  const projectedStatusVersion = versionNumber(decisionJson.projectedStatusVersion);
  const issueStatusVersion = versionNumber(input.issueStatusVersion);
  if (
    projectedStatusVersion === null
    || issueStatusVersion === null
    || projectedStatusVersion !== issueStatusVersion
  ) {
    return false;
  }
  const blockedAt = timestampMs(input.blockedTransitionAt);
  const resolvedAt = timestampMs(input.interactionResolvedAt);
  if (blockedAt === null || resolvedAt === null || resolvedAt < blockedAt) {
    return false;
  }

  const reasonCode = decision.reasonCode ?? "";
  const awaitingIds = Array.isArray(decisionJson.awaitingInteractionIds)
    ? decisionJson.awaitingInteractionIds
    : [];
  const recordedAwaitingInteraction =
    AGENT_REPORTED_BLOCKER_REASON_CODES.includes(
      reasonCode as (typeof AGENT_REPORTED_BLOCKER_REASON_CODES)[number],
    ) &&
    awaitingIds.includes(input.interactionId);
  const legacyPreservedDescriptor =
    reasonCode === PRIOR_STATUS_TERMINAL_PRESERVED &&
    decisionJson.statusAction === "preserve" &&
    agentDescriptorNamesOnlyInteraction(
      input.unblockDescriptor,
      input.agentId,
      input.interactionId,
    );
  return recordedAwaitingInteraction || legacyPreservedDescriptor;
}
