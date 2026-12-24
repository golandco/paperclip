/**
 * Pure proof for "this blocked task is waiting on the agent's own question,
 * and the current applied blocked status decision still owns that wait".
 *
 * Comment-driven legacy blocks can carry the authoritative agent-owned
 * `unblockDescriptor` even when the latest status decision preserved the
 * prior status (`prior_status_terminal_preserved`) and therefore did not
 * record `awaitingInteractionIds`. Both forms prove the same blocked-question
 * wait. Other manual blocks (no matching descriptor, no recorded awaiting
 * question) stay parked.
 */
export const AGENT_REPORTED_BLOCKER_REASON_CODES = [
  "current_track_blocker_waiting",
  "task_wide_blocker_bound",
  "native_agent_blocker_needs_person",
  "native_environment_blocker_exhausted",
] as const;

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
  unblockDescriptor?: unknown;
  decision?: AgentBlockingQuestionDecision | null;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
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
  const awaitingIds = Array.isArray(decisionJson.awaitingInteractionIds)
    ? decisionJson.awaitingInteractionIds
    : [];
  const recordedAwaitingInteraction =
    AGENT_REPORTED_BLOCKER_REASON_CODES.includes(
      (decision.reasonCode ?? "") as (typeof AGENT_REPORTED_BLOCKER_REASON_CODES)[number],
    ) &&
    awaitingIds.includes(input.interactionId);
  const owner = object(object(input.unblockDescriptor).owner);
  const agentOwnedUnblockDescriptor = owner.agentId === input.agentId;
  return recordedAwaitingInteraction || agentOwnedUnblockDescriptor;
}
