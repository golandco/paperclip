import assert from "node:assert/strict";
import { test } from "vitest";
import { mayUseExpiredOfferAsStoppedHandoff } from "./expired-dot-handoff.js";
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
