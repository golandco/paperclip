import { describe, expect, it } from "vitest";
import {
  hasAgentBlockingQuestionProof,
  type AgentBlockingQuestionDecision,
  type AgentBlockingQuestionProofInput,
} from "./blocked-question-proof.js";

const agentId = "fccae984-7320-4b3f-b1e3-361e33715cc6";
const interactionId = "2cac15d6-3c8e-4053-8f7d-56f1442d8636";
const otherInteractionId = "4ec7e3fc-15a9-470f-a308-b3a2f1af0db0";
const blockedTransitionAt = "2026-12-23T22:15:44.001Z";
const interactionResolvedAt = "2026-12-24T08:45:48.449Z";

function proof(overrides: Partial<AgentBlockingQuestionProofInput> = {}): AgentBlockingQuestionProofInput {
  return {
    interactionId,
    agentId,
    issueStatus: "blocked",
    issueAssigneeAgentId: agentId,
    issueStatusVersion: 10,
    blockedTransitionAt,
    interactionResolvedAt,
    // Exact GOL-71 shape: comment-driven block, latest applied decision only
    // preserved the prior blocked status, and the descriptor names the question.
    unblockDescriptor: {
      owner: { agentId },
      action: `Wait for the owner's answer to interaction ${interactionId} on GOL-71`,
    },
    decision: {
      applicationState: "applied",
      toStatus: "blocked",
      reasonCode: "prior_status_terminal_preserved",
      decisionJson: { statusAction: "preserve", projectedStatusVersion: 10, priorStatusVersion: 10 },
    },
    ...overrides,
  };
}

function nativeDecision(
  overrides: Partial<AgentBlockingQuestionDecision> = {},
): AgentBlockingQuestionDecision {
  return {
    applicationState: "applied",
    toStatus: "blocked",
    reasonCode: "current_track_blocker_waiting",
    decisionJson: {
      statusAction: "blocked",
      projectedStatusVersion: 10,
      priorStatusVersion: 9,
      awaitingInteractionIds: [interactionId],
    },
    ...overrides,
  };
}

describe("hasAgentBlockingQuestionProof", () => {
  it("accepts the GOL-71 race: the exact answered question is bound to the current applied blocked status version", () => {
    expect(hasAgentBlockingQuestionProof(proof())).toBe(true);
  });

  it("accepts a recorded awaitingInteractionIds proof only for the exact current interaction and status version", () => {
    const current = proof({
      unblockDescriptor: null,
      decision: nativeDecision(),
    });
    expect(hasAgentBlockingQuestionProof(current)).toBe(true);
    expect(hasAgentBlockingQuestionProof(proof({
      unblockDescriptor: null,
      decision: nativeDecision({
        decisionJson: {
          statusAction: "blocked",
          projectedStatusVersion: 10,
          priorStatusVersion: 9,
          awaitingInteractionIds: [otherInteractionId],
        },
      }),
    }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(proof({
      unblockDescriptor: null,
      decision: nativeDecision({
        decisionJson: {
          statusAction: "blocked",
          projectedStatusVersion: 9,
          priorStatusVersion: 8,
          awaitingInteractionIds: [interactionId],
        },
      }),
    }))).toBe(false);
  });

  it("rejects a stale answer from the same agent while a different question is current", () => {
    const staleAnswered = proof({
      interactionId: otherInteractionId,
      decision: nativeDecision(),
      unblockDescriptor: {
        owner: { agentId },
        action: `Wait for interaction ${interactionId}`,
      },
    });
    expect(hasAgentBlockingQuestionProof(staleAnswered)).toBe(false);

    const staleLegacyAnswered = proof({
      interactionId: otherInteractionId,
      unblockDescriptor: {
        owner: { agentId },
        action: `Wait for interaction ${interactionId}`,
      },
    });
    expect(hasAgentBlockingQuestionProof(staleLegacyAnswered)).toBe(false);
  });

  it("rejects a descriptor that names a different question or names more than one question", () => {
    expect(hasAgentBlockingQuestionProof(proof({
      unblockDescriptor: {
        owner: { agentId },
        action: `Wait for the owner's answer to interaction ${otherInteractionId}`,
      },
    }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(proof({
      unblockDescriptor: {
        owner: { agentId },
        action: `Wait for ${interactionId} and ${otherInteractionId}`,
      },
    }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(proof({
      unblockDescriptor: { owner: { agentId }, action: "Wait for the owner's answer" },
    }))).toBe(false);
  });

  it("rejects manual_block with the same agent descriptor, even when the descriptor names the answered question", () => {
    expect(hasAgentBlockingQuestionProof(proof({
      decision: {
        applicationState: "applied",
        toStatus: "blocked",
        reasonCode: "manual_block",
        decisionJson: { statusAction: "blocked", projectedStatusVersion: 10 },
      },
    }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(proof({
      decision: {
        applicationState: "applied",
        toStatus: "blocked",
        reasonCode: "manual_block",
        decisionJson: {
          statusAction: "blocked",
          projectedStatusVersion: 10,
          awaitingInteractionIds: [interactionId],
        },
      },
    }))).toBe(false);
  });

  it("rejects a stale status version for both legacy and native proofs", () => {
    expect(hasAgentBlockingQuestionProof(proof({
      issueStatusVersion: 11,
    }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(proof({
      issueStatusVersion: 11,
      unblockDescriptor: null,
      decision: nativeDecision(),
    }))).toBe(false);
  });

  it("rejects an answer resolved before this blocked state began", () => {
    expect(hasAgentBlockingQuestionProof(proof({
      interactionResolvedAt: "2026-12-23T22:15:43.000Z",
    }))).toBe(false);
  });

  it("does not authorize another owner, another assignee, a reverted decision, or a non-blocked issue", () => {
    expect(hasAgentBlockingQuestionProof(proof({
      unblockDescriptor: { owner: { agentId: "another-agent" }, action: `Wait for ${interactionId}` },
    }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(proof({ issueAssigneeAgentId: "another-agent" }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(proof({ issueStatus: "in_progress" }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(proof({
      decision: {
        applicationState: "reverted",
        toStatus: "blocked",
        reasonCode: "current_track_blocker_waiting",
        decisionJson: { statusAction: "blocked", projectedStatusVersion: 10, awaitingInteractionIds: [interactionId] },
      },
    }))).toBe(false);
  });
});
