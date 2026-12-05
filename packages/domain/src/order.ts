export interface OrderShare {
  readonly participantId: string;
  readonly amountKopecks: number;
}

export interface ProposedOrder {
  readonly orderId: string;
  readonly agencyId: string;
  readonly tripId: string;
  readonly proposalId: string;
  readonly version: number;
  readonly totalKopecks: number;
  readonly shares: readonly OrderShare[];
}

export interface Approval {
  readonly participantId: string;
  readonly proposalId: string;
  readonly version: number;
}

export interface OrderSnapshot extends ProposedOrder {
  readonly currency: 'RUB';
}

export type PaymentState = 'creating' | 'pending' | 'unknown' | 'canceled' | 'succeeded';

export interface OrderPaymentAttempt extends OrderShare {
  readonly orderId: string;
  readonly agencyId: string;
  readonly paymentId?: string;
  readonly currency: 'RUB';
  readonly state: PaymentState;
}

export interface ProviderPayment {
  readonly paymentId: string;
  readonly amountKopecks: number;
  readonly currency: string;
  readonly state: 'pending' | 'canceled' | 'succeeded';
}

export type PaymentReconciliation =
  | { readonly ok: true; readonly attempt: OrderPaymentAttempt }
  | { readonly ok: false; readonly reason: 'wrong_order' | 'payment_mismatch' | 'terminal_state_conflict' };

export class OrderInvariantError extends Error {
  readonly code: 'invalid_order' | 'approval_required';

  constructor(code: OrderInvariantError['code'], message: string) {
    super(message);
    this.name = 'OrderInvariantError';
    this.code = code;
  }
}

function validId(id: string): boolean {
  return id.length > 0 && id === id.trim();
}

function validAmount(amount: number): boolean {
  return Number.isSafeInteger(amount) && amount >= 0;
}

/** Freeze the server-calculated proposal after every expected participant approves its exact version. */
export function createOrderSnapshot(proposal: ProposedOrder, approvals: readonly Approval[]): OrderSnapshot {
  const { orderId, agencyId, tripId, proposalId, version, totalKopecks, shares } = proposal;
  if (![orderId, agencyId, tripId, proposalId].every(validId) || !Number.isSafeInteger(version)
    || version < 1 || !validAmount(totalKopecks) || shares.length === 0) {
    throw new OrderInvariantError('invalid_order', 'Order identifiers, version, total or participants are invalid');
  }

  const expected = new Set<string>();
  let calculatedTotal = 0;
  for (const { participantId, amountKopecks } of shares) {
    if (!validId(participantId) || expected.has(participantId) || !validAmount(amountKopecks)) {
      throw new OrderInvariantError('invalid_order', 'Each participant must have one valid share');
    }
    expected.add(participantId);
    calculatedTotal += amountKopecks;
  }
  if (calculatedTotal !== totalKopecks) {
    throw new OrderInvariantError('invalid_order', 'The sum of participant shares must equal the order total');
  }

  const approved = new Set(approvals
    .filter(approval => approval.proposalId === proposalId && approval.version === version)
    .map(approval => approval.participantId));
  if ([...expected].some(participantId => !approved.has(participantId))) {
    throw new OrderInvariantError('approval_required', 'All participants must approve this proposal version');
  }

  return Object.freeze({
    orderId, agencyId, tripId, proposalId, version, totalKopecks, currency: 'RUB',
    shares: Object.freeze(shares.map(({ participantId, amountKopecks }) => Object.freeze({
      participantId, amountKopecks,
    }))),
  });
}

function matchesShare(order: OrderSnapshot, share: OrderShare, attempt: OrderPaymentAttempt): boolean {
  return attempt.orderId === order.orderId && attempt.agencyId === order.agencyId
    && attempt.participantId === share.participantId && attempt.amountKopecks === share.amountKopecks
    && share.amountKopecks > 0 && attempt.currency === order.currency;
}

/** Accept a provider observation only for the already recorded provider payment and expected share. */
export function reconcileOrderPayment(
  order: OrderSnapshot, attempt: OrderPaymentAttempt, observed: ProviderPayment,
): PaymentReconciliation {
  const share = order.shares.find(item => item.participantId === attempt.participantId);
  if (!share || !matchesShare(order, share, attempt)) return { ok: false, reason: 'wrong_order' };
  if (!attempt.paymentId || !validId(attempt.paymentId) || attempt.paymentId !== observed.paymentId
    || attempt.amountKopecks !== observed.amountKopecks || attempt.currency !== observed.currency) {
    return { ok: false, reason: 'payment_mismatch' };
  }
  if ((attempt.state === 'succeeded' || attempt.state === 'canceled') && attempt.state !== observed.state) {
    return { ok: false, reason: 'terminal_state_conflict' };
  }
  return { ok: true, attempt: { ...attempt, state: observed.state } };
}

interface OrderPaymentProgress {
  readonly paidCount: number;
  readonly expectedCount: number;
  readonly paidKopecks: number;
  readonly remainingKopecks: number;
  readonly readyForBooking: boolean;
}

/** Read persisted, reconciled attempts. A provider ID can settle exactly one share. */
export function summarizeOrderPayments(
  order: OrderSnapshot, attempts: readonly OrderPaymentAttempt[],
): OrderPaymentProgress {
  const payable = order.shares.filter(share => share.amountKopecks > 0);
  const sharesByParticipant = new Map(payable.map(share => [share.participantId, share]));
  const participantMatches = new Map<string, number>();
  const providerMatches = new Map<string, number>();
  const matches: { share: OrderShare; paymentId: string }[] = [];

  for (const attempt of attempts) {
    const { participantId, paymentId } = attempt;
    const share = sharesByParticipant.get(participantId);
    if (attempt.state !== 'succeeded' || !paymentId || !validId(paymentId) || !share
      || !matchesShare(order, share, attempt)) continue;

    matches.push({ share, paymentId });
    participantMatches.set(participantId, (participantMatches.get(participantId) ?? 0) + 1);
    providerMatches.set(paymentId, (providerMatches.get(paymentId) ?? 0) + 1);
  }

  const paid = matches.filter(({ share, paymentId }) => participantMatches.get(share.participantId) === 1
    && providerMatches.get(paymentId) === 1);
  const paidKopecks = paid.reduce((total, { share }) => total + share.amountKopecks, 0);
  return {
    paidCount: paid.length, expectedCount: payable.length, paidKopecks,
    remainingKopecks: order.totalKopecks - paidKopecks,
    readyForBooking: paid.length === payable.length,
  };
}
