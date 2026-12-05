import assert from "node:assert/strict";
import { test } from "node:test";
import { createOrderSnapshot, reconcileOrderPayment, summarizeOrderPayments } from "../src/order.js";
import { priceProposal, type CataloguePrice, type ProposalSelection } from "../src/proposal-pricing.js";

test("the recalculated shares become the approved order and determine booking readiness", () => {
  const participants = ["anna", "maria", "ilya"];
  const catalogue: CataloguePrice[] = [
    { id: "transfer", pricing: "per_group", priceKopecks: 300_000 },
    { id: "excursion", pricing: "per_person", priceKopecks: 60_000 },
    { id: "rafting-long", pricing: "per_person", priceKopecks: 140_000 },
    { id: "rafting-short", pricing: "per_person", priceKopecks: 90_000 },
  ];
  const activity = {
    startsAt: "2027-06-11T11:00:00+03:00",
    endsAt: "2027-06-11T12:30:00+03:00",
  };
  const common: ProposalSelection[] = [
    { catalogItemId: "transfer", startsAt: "2027-06-11T09:00:00+03:00", endsAt: activity.startsAt, participantIds: participants },
    { catalogItemId: "excursion", ...activity, participantIds: ["anna", "maria"] },
  ];
  const firstVersion = priceProposal(participants, [
    ...common, { catalogItemId: "rafting-long", ...activity, participantIds: ["ilya"] },
  ], catalogue);
  const revised = priceProposal(participants, [
    ...common, { catalogItemId: "rafting-short", ...activity, participantIds: ["ilya"] },
  ], catalogue);
  assert.equal(firstVersion.totalKopecks, 560_000);
  assert.equal(revised.totalKopecks, 510_000);

  const proposal = {
    orderId: "order-1",
    agencyId: "north",
    tripId: "trip-1",
    proposalId: "proposal-1",
    version: 2,
    ...revised,
  };
  const approvals = participants.map(participantId => ({
    participantId, proposalId: proposal.proposalId, version: proposal.version,
  }));
  assert.throws(() => createOrderSnapshot(proposal, [
    { ...approvals[0], version: 1 }, ...approvals.slice(1),
  ]), { code: "approval_required" });
  const order = createOrderSnapshot(proposal, approvals);

  const confirmed = order.shares.map(share => {
    const attempt = {
      ...share,
      orderId: order.orderId,
      agencyId: order.agencyId,
      paymentId: `test-${share.participantId}`,
      currency: order.currency,
      state: "pending" as const,
    };
    const result = reconcileOrderPayment(order, attempt, {
      paymentId: attempt.paymentId,
      amountKopecks: attempt.amountKopecks,
      currency: attempt.currency,
      state: "succeeded",
    });
    assert.ok(result.ok);
    return result.attempt;
  });
  assert.deepEqual(summarizeOrderPayments(order, confirmed.filter(attempt => attempt.participantId !== "ilya")), {
    paidCount: 2, expectedCount: 3, paidKopecks: 320_000, remainingKopecks: 190_000, readyForBooking: false,
  });
  assert.deepEqual(summarizeOrderPayments(order, confirmed), {
    paidCount: 3, expectedCount: 3, paidKopecks: 510_000, remainingKopecks: 0, readyForBooking: true,
  });
});
