import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createOrderSnapshot, reconcileOrderPayment, summarizeOrderPayments } from '../src/order.ts';
import { calculateShares } from '../src/shares.ts';

const fixturePath = process.env.POPUTI_FIXTURE ?? new URL('../../../docs/design/mockups/demo-fixtures.json', import.meta.url);
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const version = fixture.order.proposalVersion;
const proposed = fixture.proposals.find(item => item.version === version);
const proposal = {
  orderId: fixture.order.id, agencyId: fixture.trip.agencyId, tripId: fixture.trip.id,
  proposalId: 'DEMO-PROPOSAL', version, totalKopecks: proposed.totalKopecks,
  shares: Object.entries(proposed.sharesKopecks).map(([participantId, amountKopecks]) => ({ participantId, amountKopecks })),
};
const approvals = proposal.shares.map(({ participantId }) => ({ participantId, proposalId: proposal.proposalId, version }));
const order = createOrderSnapshot(proposal, approvals);

test('the catalogue calculator feeds the agreed order directly', () => {
  const { catalog } = fixture.agencies.find(agency => agency.id === fixture.trip.agencyId);
  const lines = proposed.items.map(item => {
    const { pricing, priceKopecks } = catalog.find(entry => entry.id === item.catalogItemId);
    return { pricing, priceKopecks, participantIds: item.participantIds };
  });
  const calculated = calculateShares(fixture.trip.participants.map(person => person.id), lines);
  const snapshot = createOrderSnapshot({ ...proposal, ...calculated }, approvals);
  assert.equal(snapshot.totalKopecks, 510000);
  assert.deepEqual(Object.fromEntries(snapshot.shares.map(share => [share.participantId, share.amountKopecks])),
    proposed.sharesKopecks);
});

function attemptFor(share, state = 'pending') {
  return {
    ...share, orderId: order.orderId, agencyId: order.agencyId, currency: 'RUB',
    state, paymentId: `payment-${share.participantId}`,
  };
}

function observationFor(attempt) {
  return { paymentId: attempt.paymentId, amountKopecks: attempt.amountKopecks, currency: 'RUB', state: 'succeeded' };
}

test('only all approvals on the exact proposal version can freeze the 5,100 ruble order', () => {
  assert.equal(order.totalKopecks, 510000);
  assert.deepEqual(order.shares.map(share => share.amountKopecks), [160000, 160000, 190000]);
  assert.throws(() => createOrderSnapshot(proposal, approvals.slice(1)), { code: 'approval_required' });
  assert.throws(() => createOrderSnapshot(proposal, [
    { ...approvals[0], version: version - 1 }, ...approvals.slice(1),
  ]), { code: 'approval_required' });
  assert.throws(() => createOrderSnapshot(proposal, [
    { ...approvals[0], proposalId: 'OTHER' }, ...approvals.slice(1),
  ]), { code: 'approval_required' });
  assert.throws(() => createOrderSnapshot({ ...proposal, totalKopecks: 509999 }, approvals), { code: 'invalid_order' });
  assert.ok(Object.isFrozen(order) && Object.isFrozen(order.shares) && Object.isFrozen(order.shares[0]));
});

test('reconciliation rejects mismatched IDs, amounts, currency and ownership', () => {
  const attempt = attemptFor(order.shares[0]);
  const observed = observationFor(attempt);
  for (const mismatch of [{ paymentId: 'other' }, { amountKopecks: 1 }, { currency: 'USD' }]) {
    assert.deepEqual(reconcileOrderPayment(order, attempt, { ...observed, ...mismatch }), {
      ok: false, reason: 'payment_mismatch',
    });
  }
  assert.deepEqual(reconcileOrderPayment(order, { ...attempt, agencyId: 'other' }, observed), {
    ok: false, reason: 'wrong_order',
  });
  assert.deepEqual(reconcileOrderPayment(order, { ...attempt, paymentId: undefined, state: 'unknown' }, observed), {
    ok: false, reason: 'payment_mismatch',
  });
});

test('two confirmed shares leave 1,900 rubles outstanding; three make the order ready', () => {
  const attempts = order.shares.map(share => attemptFor(share));
  const paid = attempts.map(attempt => {
    const outcome = reconcileOrderPayment(order, attempt, observationFor(attempt));
    assert.equal(outcome.ok, true);
    return outcome.attempt;
  });
  assert.deepEqual(summarizeOrderPayments(order, [...paid.slice(0, 2), attempts[2]]), {
    paidCount: 2, expectedCount: 3, paidKopecks: 320000, remainingKopecks: 190000, readyForBooking: false,
  });
  assert.deepEqual(summarizeOrderPayments(order, paid), {
    paidCount: 3, expectedCount: 3, paidKopecks: 510000, remainingKopecks: 0, readyForBooking: true,
  });
  assert.deepEqual(reconcileOrderPayment(order, paid[0], { ...observationFor(paid[0]), state: 'pending' }), {
    ok: false, reason: 'terminal_state_conflict',
  });
});

test('duplicate provider IDs and multiple successful attempts for one share never count twice', () => {
  const paid = order.shares.map(share => attemptFor(share, 'succeeded'));
  const reused = summarizeOrderPayments(order, [paid[0], { ...paid[1], paymentId: paid[0].paymentId }, paid[2]]);
  assert.equal(reused.paidCount, 1);
  assert.equal(reused.readyForBooking, false);
  const repeated = summarizeOrderPayments(order, [...paid, { ...paid[0], paymentId: 'another-payment' }]);
  assert.equal(repeated.paidCount, 2);
  assert.equal(repeated.readyForBooking, false);
});

test('zero-cost, approved shares do not require provider payments', () => {
  const free = createOrderSnapshot({
    ...proposal, totalKopecks: 0, shares: proposal.shares.map(share => ({ ...share, amountKopecks: 0 })),
  }, approvals);
  assert.deepEqual(summarizeOrderPayments(free, []), {
    paidCount: 0, expectedCount: 0, paidKopecks: 0, remainingKopecks: 0, readyForBooking: true,
  });
});
