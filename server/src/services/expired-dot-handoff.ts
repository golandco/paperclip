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

/** Recognizes bookkeeping for the same offer, not an execution or external stop receipt. */
export function onlyUnacceptedOfferControlAcknowledgement(
  offerId: string,
  operations: ReadonlyArray<{ status: string; command: unknown; outcome: unknown }>,
): boolean {
  if (operations.length === 0) return true;
  const [operation] = operations;
  if (operations.length !== 1 || !operation || operation.status !== "completed") return false;
  const { command, outcome } = operation;
  if (!command || typeof command !== "object" || Array.isArray(command) ||
      !outcome || typeof outcome !== "object" || Array.isArray(outcome)) return false;
  const cmd = command as Record<string, unknown>;
  const receipt = outcome as Record<string, unknown>;
  return Object.keys(cmd).length === 2 &&
    cmd.action === "control_ack" && cmd.assignmentId === offerId &&
    Object.keys(receipt).length === 3 &&
    receipt.status === "acknowledged" && typeof receipt.message === "string" &&
    receipt.externalStopConfirmed === false;
}
