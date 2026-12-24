import { describe, expect, it } from "vitest";
import {
  AGENT_PENDING_QUESTION_PROVENANCE,
  hasAgentBlockingQuestionProof,
  type AgentBlockingQuestionDecision,
  type AgentBlockingQuestionProofInput,
} from "./blocked-question-proof.js";

// Exact GOL-71 values (agent Azamat, interaction created before the block and
// answered after it). The actual GOL-71 descriptor is free-form Russian; the
// legacy compatibility path accepts it only through the anchored template.
const agentId = "fccae984-7320-4b3f-b1e3-361e33715cc6";
const interactionId = "2cac15d6-3c8e-4053-8f7d-56f1442d8636";
const otherInteractionId = "4ec7e3fc-15a9-470f-a308-b3a2f1af0db0";
const blockedTransitionAt = "2026-12-23T22:15:44.001Z";
const interactionCreatedAt = "2026-12-23T22:15:24.014Z";
const interactionResolvedAt = "2026-12-24T08:45:48.449Z";
const gol71Action = `Ждать ответа Евгения на адресованный вопрос GOL-71 (interaction ${interactionId}): разрешить оба шага, только restricted DB-туннель или HOLD.`;

const legacyDescriptor = { owner: { agentId }, action: gol71Action };
const canonicalWaitDescriptor = {
  owner: { agentId },
  action: `Wait for the owner's answer to interaction ${interactionId}`,
};

function legacyProof(overrides: Partial<AgentBlockingQuestionProofInput> = {}): AgentBlockingQuestionProofInput {
  return {
    interactionId,
    agentId,
    issueStatus: "blocked",
    issueAssigneeAgentId: agentId,
    issueStatusVersion: 10,
    blockedTransitionAt,
    interactionCreatedAt,
    interactionResolvedAt,
    interactionContinuationPolicy: "wake_assignee",
    unblockDescriptor: legacyDescriptor,
    decision: {
      applicationState: "applied",
      toStatus: "blocked",
      reasonCode: "prior_status_terminal_preserved",
      decisionJson: { statusAction: "preserve", priorStatusVersion: 10, projectedStatusVersion: 10, unblockDescriptor: null },
    },
    ...overrides,
  };
}

function nativeDecision(overrides: Partial<AgentBlockingQuestionDecision> = {}): AgentBlockingQuestionDecision {
  return {
    applicationState: "applied",
    toStatus: "blocked",
    reasonCode: "current_track_blocker_waiting",
    decisionJson: {
      statusAction: "blocked",
      priorStatusVersion: 9,
      projectedStatusVersion: 10,
      awaitingInteractionIds: [interactionId],
      awaitingInteractionProvenance: AGENT_PENDING_QUESTION_PROVENANCE,
      unblockDescriptor: canonicalWaitDescriptor,
    },
    ...overrides,
  };
}

const nativeProof = (overrides: Partial<AgentBlockingQuestionProofInput> = {}): AgentBlockingQuestionProofInput => ({
  interactionId,
  agentId,
  issueStatus: "blocked",
  issueAssigneeAgentId: agentId,
  issueStatusVersion: 10,
  blockedTransitionAt,
  interactionCreatedAt,
  interactionResolvedAt,
  interactionContinuationPolicy: "wake_assignee",
  unblockDescriptor: canonicalWaitDescriptor,
  decision: nativeDecision(),
  ...overrides,
});

describe("hasAgentBlockingQuestionProof", () => {
  it("accepts the actual GOL-71 legacy shape only through the anchored wait template", () => {
    expect(hasAgentBlockingQuestionProof(legacyProof())).toBe(true);
    expect(hasAgentBlockingQuestionProof(legacyProof({
      unblockDescriptor: { owner: { agentId }, action: `Wait for the owner's answer to interaction ${interactionId} on GOL-71` },
    }))).toBe(true);
  });

  it("accepts the structured GOL-71 continuation proof with exact interaction, provenance, descriptor snapshot, and status version", () => {
    expect(hasAgentBlockingQuestionProof(nativeProof())).toBe(true);
  });

  it("rejects a stale answer from the same agent while a different question is current", () => {
    expect(hasAgentBlockingQuestionProof(legacyProof({
      interactionId: otherInteractionId,
      unblockDescriptor: legacyDescriptor,
    }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(nativeProof({
      interactionId: otherInteractionId,
      decision: nativeDecision({
        decisionJson: {
          ...(nativeDecision().decisionJson as Record<string, unknown>),
          awaitingInteractionIds: [interactionId],
        },
      }),
    }))).toBe(false);
  });

  it("rejects a free-text action that mentions the same UUID but says not to wait for it", () => {
    expect(hasAgentBlockingQuestionProof(legacyProof({
      unblockDescriptor: {
        owner: { agentId },
        action: `не ждать interaction ${interactionId}; ждать внешнюю зависимость`,
      },
    }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(legacyProof({
      unblockDescriptor: {
        owner: { agentId },
        action: `Do not wait for interaction ${interactionId}; wait for the external dependency`,
      },
    }))).toBe(false);
  });

  it("rejects a descriptor that names a different question, two questions, or no question", () => {
    expect(hasAgentBlockingQuestionProof(legacyProof({
      unblockDescriptor: { owner: { agentId }, action: `Wait for the answer to interaction ${otherInteractionId}` },
    }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(legacyProof({
      unblockDescriptor: { owner: { agentId }, action: `Wait for ${interactionId} and ${otherInteractionId}` },
    }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(legacyProof({
      unblockDescriptor: { owner: { agentId }, action: "Wait for the owner's answer" },
    }))).toBe(false);
  });

  it("rejects manual_block even with the same agent-owned descriptor", () => {
    expect(hasAgentBlockingQuestionProof(legacyProof({
      decision: {
        applicationState: "applied",
        toStatus: "blocked",
        reasonCode: "manual_block",
        decisionJson: { statusAction: "blocked", priorStatusVersion: 9, projectedStatusVersion: 10 },
      },
    }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(nativeProof({
      decision: nativeDecision({ reasonCode: "manual_block" }),
    }))).toBe(false);
  });

  it("rejects a prior manual block later preserved with an unrelated descriptor", () => {
    expect(hasAgentBlockingQuestionProof(legacyProof({
      unblockDescriptor: { owner: { agentId }, action: "Manual pause; wait for the external dependency" },
    }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(legacyProof({
      unblockDescriptor: { owner: { agentId }, action: `Manual block; the resolved interaction ${interactionId} is unrelated` },
    }))).toBe(false);
  });

  it("rejects multiple or missing structured awaited interaction ids and missing provenance", () => {
    const base = nativeDecision().decisionJson as Record<string, unknown>;
    expect(hasAgentBlockingQuestionProof(nativeProof({
      decision: nativeDecision({ decisionJson: { ...base, awaitingInteractionIds: [interactionId, otherInteractionId] } }),
    }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(nativeProof({
      decision: nativeDecision({ decisionJson: { ...base, awaitingInteractionIds: [] } }),
    }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(nativeProof({
      decision: nativeDecision({ decisionJson: { ...base, awaitingInteractionProvenance: "agent_guess" } }),
    }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(nativeProof({
      decision: nativeDecision({ decisionJson: { ...base, awaitingInteractionProvenance: undefined } }),
    }))).toBe(false);
  });

  it("rejects a concurrent descriptor change without a matching status decision snapshot", () => {
    expect(hasAgentBlockingQuestionProof(nativeProof({
      unblockDescriptor: {
        owner: { agentId },
        action: `Wait for the owner's answer to interaction ${interactionId} and something else`,
      },
    }))).toBe(false);
  });

  it("rejects a stale status version for both legacy and native proofs", () => {
    expect(hasAgentBlockingQuestionProof(legacyProof({ issueStatusVersion: 11 }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(nativeProof({ issueStatusVersion: 11 }))).toBe(false);
  });

  it("rejects an answer resolved before this blocked state began or a question created after it", () => {
    expect(hasAgentBlockingQuestionProof(nativeProof({
      interactionResolvedAt: "2026-12-23T22:15:43.000Z",
    }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(nativeProof({
      interactionCreatedAt: "2026-12-23T22:15:45.000Z",
    }))).toBe(false);
  });

  it("does not authorize another owner, another assignee, a reverted decision, a non-blocked issue, or a non-waking legacy question", () => {
    expect(hasAgentBlockingQuestionProof(legacyProof({
      unblockDescriptor: { owner: { agentId: "another-agent" }, action: gol71Action },
    }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(nativeProof({ issueAssigneeAgentId: "another-agent" }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(nativeProof({ issueStatus: "in_progress" }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(legacyProof({ interactionContinuationPolicy: "none" }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(nativeProof({
      decision: nativeDecision({ applicationState: "reverted" }),
    }))).toBe(false);
  });
});
