import { createHash, randomUUID } from "node:crypto";

let idCounter = 0;

function nextCounter() {
  idCounter = (idCounter + 1) % Number.MAX_SAFE_INTEGER;
  return idCounter.toString(36);
}

export function makeFeedbackId(request?: { teamId: string; userId: string; requestId: string } | { teamId: string; externalId: string }) {
  if (request) {
    const scope = JSON.stringify("externalId" in request
      ? [request.teamId, request.externalId]
      : [request.teamId, request.userId, request.requestId]);
    return `fb-${createHash("sha256").update(scope).digest("hex")}`;
  }
  return `fb-${Date.now()}-${nextCounter()}-${randomUUID()}`;
}

export function makeFeedbackActivityId() {
  return `fact-${Date.now()}-${nextCounter()}-${randomUUID()}`;
}

export function makeFeedbackRelationId() {
  return `frel-${Date.now()}-${nextCounter()}-${randomUUID()}`;
}

export function makeFeedbackDispatchId() {
  return `fdisp-${Date.now()}-${nextCounter()}-${randomUUID()}`;
}

export function feedbackNowIso() {
  return new Date().toISOString();
}
