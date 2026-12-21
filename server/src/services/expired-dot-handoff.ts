export type ExpiredDotHandoffEvidence = {
  freshUserMessage: boolean;
  exactTask: boolean;
  assignmentChanged: boolean;
  failure: unknown;
  recoveryCause: string;
  controllerTerminal: boolean;
  hasResult: boolean;
  stopVerified: boolean;
  offers: ReadonlyArray<{ status: string; acceptedAt: Date | null; belongsToSource: boolean; expiredBeforeFinish: boolean }>;
  hasRecordedWork: boolean;
};

/** Only server-observed, terminal evidence can classify the old offer as an empty handoff. */
export function mayUseExpiredOfferAsStoppedHandoff(evidence: ExpiredDotHandoffEvidence): boolean {
  if (!evidence.freshUserMessage || !evidence.exactTask || !evidence.assignmentChanged
    || evidence.failure !== "dot_assignment_expired"
    || evidence.recoveryCause !== "provider_effect_inventory_unavailable"
    || !evidence.controllerTerminal || evidence.hasResult || !evidence.stopVerified
    || evidence.hasRecordedWork || evidence.offers.length !== 1) return false;
  const [offer] = evidence.offers;
  return !!offer && offer.status === "fenced" && offer.acceptedAt === null
    && offer.belongsToSource && offer.expiredBeforeFinish;
}
