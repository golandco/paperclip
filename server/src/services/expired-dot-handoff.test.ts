import assert from "node:assert/strict";
import { test } from "vitest";
import { mayUseExpiredOfferAsStoppedHandoff, onlyUnacceptedOfferControlAcknowledgement } from "./expired-dot-handoff.js";
const evidence = {
  freshUserMessage: true, exactTask: true, assignmentChanged: true,
  failure: "dot_assignment_expired", recoveryCause: "provider_effect_inventory_unavailable",
  controllerTerminal: true, hasResult: false, stopVerified: true,
  offers: [{ status: "fenced", acceptedAt: null, belongsToSource: true, expiredBeforeFinish: true }],
  hasRecordedWork: false,
};
test("allows new input for a reassigned task after its only offer expired unaccepted", () => {
  assert.equal(mayUseExpiredOfferAsStoppedHandoff(evidence), true);
});
for (const [name, patch] of Object.entries({
  replay: { freshUserMessage: false },
  foreignTask: { exactTask: false },
  unchangedOwner: { assignmentChanged: false },
  unknownFailure: { failure: "provider_turn_failed" },
  wrongHold: { recoveryCause: "workspace_owner_unprovable" },
  liveController: { controllerTerminal: false },
  savedResult: { hasResult: true },
  unknownStop: { stopVerified: false },
  absentOffer: { offers: [] },
  ambiguousOffer: { offers: [...evidence.offers, ...evidence.offers] },
  acceptedOffer: { offers: [{...evidence.offers[0], acceptedAt: new Date()}] },
  liveOffer: { offers: [{...evidence.offers[0], status: "offered"}] },
  wrongAgentOffer: { offers: [{...evidence.offers[0], belongsToSource: false}] },
  notExpired: { offers: [{...evidence.offers[0], expiredBeforeFinish: false}] },
  toolOrCheckpoint: { hasRecordedWork: true },
})) {
  test("keeps the existing hold: " + name, () => {
    assert.equal(mayUseExpiredOfferAsStoppedHandoff({ ...evidence, ...patch }), false);
  });
}

// A fenced offer can have exactly one control-plane acknowledgement without
// a provider action. It is not proof of an external stop or of task execution.
const offerId = "expired-offer";
const controlAck = {
  status: "completed",
  command: { action: "control_ack", assignmentId: offerId },
  outcome: { status: "acknowledged", message: "recorded", externalStopConfirmed: false },
};
test("classifies the exact GOL-122 control acknowledgement as no recorded work", () => {
  assert.equal(onlyUnacceptedOfferControlAcknowledgement(offerId, [controlAck]), true);
});
for (const [name, receipts] of Object.entries({
  duplicate: [controlAck, controlAck],
  wrongOffer: [{ ...controlAck, command: { ...controlAck.command, assignmentId: "other-offer" } }],
  unknownCommandField: [{ ...controlAck, command: { ...controlAck.command, extra: true } }],
  executing: [{ ...controlAck, status: "pending" }],
  unknownOutcome: [{ ...controlAck, outcome: null }],
  claimedExternalStop: [{ ...controlAck, outcome: { ...controlAck.outcome, externalStopConfirmed: true } }],
  providerOperation: [{ ...controlAck, command: { ...controlAck.command, action: "tool" } }],
  unrecognizedOutcomeField: [{ ...controlAck, outcome: { ...controlAck.outcome, result: "external" } }],
})) {
  test("holds unaccepted-offer records with " + name, () => {
    assert.equal(onlyUnacceptedOfferControlAcknowledgement(offerId, receipts), false);
  });
}
