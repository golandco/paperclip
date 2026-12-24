/**
 * Pure proof for "this blocked task is waiting on the agent's own question,
 * and the current applied blocked status decision still owns that wait".
 *
 * Native decisions persist the exact pending interaction id explicitly named
 * by the native blocker result in `awaitingInteractionIds`, with the
 * `agent_pending_question` provenance and a snapshot of the bound
 * `unblockDescriptor`. The interaction must be the sole pending ordinary
 * question created by that run; unrelated pending questions are never inferred
 * to be the blocker. The descriptor must still match that snapshot: a later
 * descriptor mutation without a new status decision is not continuation
 * authority.
 *
 * Comment-driven legacy blocks can carry an agent-owned `unblockDescriptor`
 * when the latest applied decision preserved the prior blocked status
 * (`prior_status_terminal_preserved`). That compatibility path is intentionally
 * narrow: it accepts only exact, anchored wait-for-interaction templates that
 * name this exact interaction (never an arbitrary UUID mentioned in free text),
 * only for a wake-assignee question created before the block and resolved after
 * it. Other manual or unrelated blocks stay parked.
 */
export const AGENT_REPORTED_BLOCKER_REASON_CODES = [
  "current_track_blocker_waiting",
  "task_wide_blocker_bound",
  "native_agent_blocker_needs_person",
  "native_environment_blocker_exhausted",
] as const;

export const AGENT_PENDING_QUESTION_PROVENANCE = "agent_pending_question";

const PRIOR_STATUS_TERMINAL_PRESERVED = "prior_status_terminal_preserved";
const UUID_EXACT_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  interactionCreatedAt?: Date | string | null;
  interactionResolvedAt?: Date | string | null;
  interactionContinuationPolicy?: string | null;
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

function oneInteractionId(value: unknown): string | null {
  if (!Array.isArray(value) || value.length !== 1) return null;
  const [id] = value;
  return typeof id === "string" && UUID_EXACT_PATTERN.test(id) ? id.toLowerCase() : null;
}

function canonicalValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalValue).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalValue(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sameDescriptor(live: unknown, snapshot: unknown): boolean {
  const liveRecord = object(live);
  const snapshotRecord = object(snapshot);
  if (typeof liveRecord.action !== "string" || typeof snapshotRecord.action !== "string") return false;
  if (liveRecord.owner === undefined || snapshotRecord.owner === undefined) return false;
  return canonicalValue(liveRecord) === canonicalValue(snapshotRecord);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Exact legacy templates only. These are anchored so free-form text such as
 * "do not wait for interaction <id>; wait for an external dependency" is never
 * treated as an awaited question.
 */
function legacyCanonicalWaitDescriptor(
  descriptor: unknown,
  agentId: string,
  interactionId: string,
): boolean {
  const value = object(descriptor);
  const owner = object(value.owner);
  if (owner.agentId !== agentId || typeof value.action !== "string") return false;
  const id = escapeRegex(interactionId);
  const templates = [
    new RegExp(`^Wait for (?:the )?(?:owner's |user's )?answer to interaction ${id}(?: on [A-Z][A-Z0-9]+-[0-9]+)?\\.?$`, "i"),
    new RegExp(`^Ждать ответа [^\\n]{1,160} \\(interaction ${id}\\): [^\\n]{1,500}$`, "u"),
  ];
  return templates.some((template) => template.test(value.action));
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
  const interactionCreatedAt = timestampMs(input.interactionCreatedAt);
  const resolvedAt = timestampMs(input.interactionResolvedAt);
  if (
    blockedAt === null
    || interactionCreatedAt === null
    || resolvedAt === null
    || interactionCreatedAt > blockedAt
    || resolvedAt < blockedAt
  ) {
    return false;
  }

  const reasonCode = decision.reasonCode ?? "";
  const structuredAwaitingId = oneInteractionId(decisionJson.awaitingInteractionIds);
  const structuredProof =
    AGENT_REPORTED_BLOCKER_REASON_CODES.includes(
      reasonCode as (typeof AGENT_REPORTED_BLOCKER_REASON_CODES)[number],
    ) &&
    decisionJson.awaitingInteractionProvenance === AGENT_PENDING_QUESTION_PROVENANCE &&
    structuredAwaitingId === input.interactionId.toLowerCase() &&
    sameDescriptor(input.unblockDescriptor, decisionJson.unblockDescriptor);

  const legacyPreservedDescriptor =
    reasonCode === PRIOR_STATUS_TERMINAL_PRESERVED &&
    decisionJson.statusAction === "preserve" &&
    decisionJson.unblockDescriptor == null &&
    input.interactionContinuationPolicy === "wake_assignee" &&
    legacyCanonicalWaitDescriptor(
      input.unblockDescriptor,
      input.agentId,
      input.interactionId,
    );

  return structuredProof || legacyPreservedDescriptor;
}
