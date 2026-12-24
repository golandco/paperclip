import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { heartbeatRuns, issueThreadInteractions, issues, statusDecisions, type Db } from "@paperclipai/db";
import { queuedInteractionId } from "./queued-interaction-response.js";
import { ordinaryQuestionCondition } from "./issue-question-context.js";
import { NATIVE_AGENT_BLOCKER_HANDOFF_CODE } from "./native-runtime/native-agent-blocker.js";
import { NATIVE_ENVIRONMENT_BLOCKER_EXHAUSTED_CODE } from "./native-runtime/native-environment-blocker.js";
import {
  AGENT_REPORTED_BLOCKER_REASON_CODES,
  hasAgentBlockingQuestionProof,
} from "./blocked-question-proof.js";

const BOARD_BOUND_BLOCKER_REASON_CODES = [NATIVE_AGENT_BLOCKER_HANDOFF_CODE, NATIVE_ENVIRONMENT_BLOCKER_EXHAUSTED_CODE];
const PERSON_RESOLVED_BLOCKER_OWNER_KINDS = ["user", "board", "external", "unspecified"];

export type AgentBlockingQuestionState = { lastStatusDecisionId: string; statusVersion: number };

export async function questionsAwaitedByAgentBlock(db: Pick<Db, "select">, input: {
  companyId: string; issueId: string; agentId: string | null | undefined; runId: string | null | undefined;
  reasonCode: string | null; toStatus: string; unblockOwner: unknown; blockerOwnerKind?: string;
}): Promise<string[]> {
  const personResolves = input.blockerOwnerKind === undefined || BOARD_BOUND_BLOCKER_REASON_CODES.includes(input.reasonCode ?? "")
    ? input.unblockOwner === "board"
    : PERSON_RESOLVED_BLOCKER_OWNER_KINDS.includes(input.blockerOwnerKind);
  if (!input.agentId || !input.runId || input.toStatus !== "blocked" || !personResolves
    || !(AGENT_REPORTED_BLOCKER_REASON_CODES as readonly string[]).includes(input.reasonCode ?? "")) return [];
  // Only a question created by this same run can be the blocker this decision
  // records. A pending question from another run, or more than one pending
  // question from this run, is ambiguous and must not be auto-bound.
  const rows = await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, input.companyId),
    eq(issueThreadInteractions.issueId, input.issueId),
    eq(issueThreadInteractions.createdByAgentId, input.agentId),
    eq(issueThreadInteractions.sourceRunId, input.runId),
    eq(issueThreadInteractions.status, "pending"),
    isNull(issueThreadInteractions.dismissedAt),
    ordinaryQuestionCondition(),
  )).limit(2);
  return rows.length === 1 ? [rows[0]!.id] : [];
}

export async function agentBlockingQuestionState(db: Pick<Db, "select">, input: {
  companyId: string; issueId: string; agentId: string; context: unknown;
}): Promise<AgentBlockingQuestionState | null> {
  const interactionId = queuedInteractionId(input.context);
  if (!interactionId) return null;
  const interactionStatus = (input.context as Record<string, unknown>).interactionStatus;
  const [row] = await db
    .select({
      lastStatusDecisionId: statusDecisions.id,
      statusVersion: issues.statusVersion,
      issueStatus: issues.status,
      issueAssigneeAgentId: issues.assigneeAgentId,
      blockedTransitionAt: issues.blockedTransitionAt,
      interactionCreatedAt: issueThreadInteractions.createdAt,
      interactionResolvedAt: issueThreadInteractions.resolvedAt,
      interactionContinuationPolicy: issueThreadInteractions.continuationPolicy,
      unblockDescriptor: issues.unblockDescriptor,
      applicationState: statusDecisions.applicationState,
      toStatus: statusDecisions.toStatus,
      reasonCode: statusDecisions.reasonCode,
      decisionJson: statusDecisions.decisionJson,
    })
    .from(issueThreadInteractions)
    .innerJoin(issues, and(
      eq(issues.id, issueThreadInteractions.issueId),
      eq(issues.companyId, issueThreadInteractions.companyId),
    ))
    .innerJoin(statusDecisions, and(
      eq(statusDecisions.id, issues.lastStatusDecisionId),
      eq(statusDecisions.companyId, issues.companyId),
      eq(statusDecisions.issueId, issues.id),
    ))
    .innerJoin(heartbeatRuns, and(
      eq(heartbeatRuns.id, statusDecisions.runId),
      eq(heartbeatRuns.companyId, statusDecisions.companyId),
    ))
    .where(and(
      eq(issueThreadInteractions.id, interactionId),
      eq(issueThreadInteractions.companyId, input.companyId),
      eq(issueThreadInteractions.issueId, input.issueId),
      eq(issueThreadInteractions.createdByAgentId, input.agentId),
      eq(issueThreadInteractions.status, String(interactionStatus)),
      isNotNull(issueThreadInteractions.resolvedByUserId),
      isNotNull(issueThreadInteractions.resolvedAt),
      ordinaryQuestionCondition(),
      eq(issues.status, "blocked"),
      eq(issues.assigneeAgentId, input.agentId),
      eq(statusDecisions.applicationState, "applied"),
      eq(statusDecisions.toStatus, "blocked"),
      eq(heartbeatRuns.agentId, input.agentId),
    ))
    .limit(1);
  if (!row || !hasAgentBlockingQuestionProof({
    interactionId,
    agentId: input.agentId,
    issueStatus: row.issueStatus,
    issueAssigneeAgentId: row.issueAssigneeAgentId,
    issueStatusVersion: Number(row.statusVersion),
    blockedTransitionAt: row.blockedTransitionAt,
    interactionCreatedAt: row.interactionCreatedAt,
    interactionResolvedAt: row.interactionResolvedAt,
    interactionContinuationPolicy: row.interactionContinuationPolicy,
    unblockDescriptor: row.unblockDescriptor,
    decision: {
      applicationState: row.applicationState,
      toStatus: row.toStatus,
      reasonCode: row.reasonCode,
      decisionJson: row.decisionJson,
    },
  })) return null;
  return { lastStatusDecisionId: row.lastStatusDecisionId, statusVersion: Number(row.statusVersion) };
}
