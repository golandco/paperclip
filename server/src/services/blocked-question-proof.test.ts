import { describe, expect, it } from "vitest";
import { hasAgentBlockingQuestionProof } from "./blocked-question-proof.js";

const agentId = "fccae984-7320-4b3f-b1e3-361e33715cc6";
const interactionId = "2cac15d6-3c8e-4053-8f7d-56f1442d8636";

function base(overrides: Partial<Parameters<typeof hasAgentBlockingQuestionProof>[0]> = {}) {
  return {
    interactionId,
    agentId,
    issueStatus: "blocked",
    issueAssigneeAgentId: agentId,
    unblockDescriptor: { owner: { agentId }, action: `Wait for answer to interaction ${interactionId}` },
    decision: {
      applicationState: "applied",
      toStatus: "blocked",
      reasonCode: "prior_status_terminal_preserved",
      decisionJson: { projectedStatusVersion: 10 },
    },
    ...overrides,
  };
}

describe("hasAgentBlockingQuestionProof", () => {
  it("recognizes a comment-driven blocked task whose unblock descriptor names the answered agent question (GOL-71 race)", () => {
    expect(hasAgentBlockingQuestionProof(base())).toBe(true);
  });

  it("keeps the recorded awaitingInteractionIds path for native agent blocker decisions", () => {
    const proof = base({
      unblockDescriptor: null,
      decision: {
        applicationState: "applied",
        toStatus: "blocked",
        reasonCode: "current_track_blocker_waiting",
        decisionJson: { awaitingInteractionIds: [interactionId], projectedStatusVersion: 10 },
      },
    });
    expect(hasAgentBlockingQuestionProof(proof)).toBe(true);
    expect(hasAgentBlockingQuestionProof({
      ...proof,
      decision: { ...proof.decision, decisionJson: { awaitingInteractionIds: ["another-interaction"] } },
    })).toBe(false);
    expect(hasAgentBlockingQuestionProof({
      ...proof,
      decision: { ...proof.decision, reasonCode: "prior_status_terminal_preserved" },
    })).toBe(false);
  });

  it("does not authorize a manually blocked task, another assignee, or a non-blocked issue", () => {
    expect(hasAgentBlockingQuestionProof(base({ unblockDescriptor: null }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(base({ unblockDescriptor: { owner: { agentId: "another-agent" }, action: "manual" } }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(base({ issueAssigneeAgentId: "another-agent" }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(base({ issueStatus: "in_progress" }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(base({
      decision: { applicationState: "applied", toStatus: "blocked", reasonCode: "manual_block", decisionJson: {} },
      unblockDescriptor: null,
    }))).toBe(false);
    expect(hasAgentBlockingQuestionProof(base({
      decision: { applicationState: "reverted", toStatus: "blocked", reasonCode: "current_track_blocker_waiting",
        decisionJson: { awaitingInteractionIds: [interactionId] } },
      unblockDescriptor: null,
    }))).toBe(false);
  });
});
