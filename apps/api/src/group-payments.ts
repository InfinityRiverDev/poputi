import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Document } from 'mongodb';
import { z } from 'zod';
import {
  createOrderSnapshot, OrderInvariantError, reconcileOrderPayment, summarizeOrderPayments,
  type OrderPaymentAttempt, type OrderShare, type OrderSnapshot, type ProviderPayment,
} from '@poputi/domain';
import { ApiError, type ApiContext } from './app.js';
import { tripParticipantIds } from './group.js';
import {
  paymentAmount, paymentArguments, paymentService, validateProvider, validatedConfirmationUrl,
  type PaymentClient, type PaymentOptions,
} from './payments.js';

const id = z.string().uuid();
const params = z.toJSONSchema(z.object({ id }).strict(), { target: 'draft-7' });
const versionBody = z.object({ version: z.number().int().positive() }).strict();
const paymentBody = z.object({ confirmTestPayment: z.literal(true) }).strict();
const personalPaymentStates = ['creating', 'pending', 'unknown', 'waiting_for_capture', 'succeeded'];
const personalUnlocked = { paymentLock: { $in: [null, false] }, 'payment.status': { $nin: personalPaymentStates } };
const unlocked = { ...personalUnlocked, groupPaymentLock: { $in: [null, false] } };

type Attempt = OrderPaymentAttempt & { readonly shopId: string; readonly confirmationUrl?: string };
type Quote = { version: number; currency: 'RUB'; totalKopecks: number; shares: OrderShare[]; items: unknown[] };
type GroupOrder = OrderSnapshot & { readonly items: readonly unknown[] };
type GroupTrip = Document & {
  _id: string;
  userId: string;
  agencyId: string;
  version: number;
  groupMembers?: Record<string, { joinedAt: Date }>;
  groupApprovals?: Record<string, { version: number; approvedAt: Date }>;
  catalogQuote?: Quote;
  groupOrder?: GroupOrder;
  groupPaymentLock?: { orderId: string; version: number; shopId: string };
  groupPaymentRevision?: number;
  groupPaymentAttempts?: Record<string, Attempt>;
  groupPaymentSummary?: ReturnType<typeof summarizeOrderPayments>;
};

function conflict() {
  return new ApiError(409, 'GROUP_UPDATE_CONFLICT', 'Поездка изменилась или сейчас заблокирована');
}

function publicPayment(attempt: Attempt) {
  return {
    id: attempt.paymentId ?? null,
    status: attempt.state,
    amount: paymentAmount(attempt.amountKopecks),
    confirmationUrl: attempt.state === 'pending' && attempt.confirmationUrl
      ? validatedConfirmationUrl(attempt.confirmationUrl) : null,
    test: true,
  };
}

function orderScope(trip: GroupTrip, order: GroupOrder) {
  return { _id: trip._id, agencyId: order.agencyId, version: order.version, 'groupOrder.orderId': order.orderId };
}

function repeatedProviderId(trip: GroupTrip, participantId: string, paymentId?: string): boolean {
  return !!paymentId && Object.entries(trip.groupPaymentAttempts ?? {}).some(([id, attempt]) =>
    id !== participantId && attempt.paymentId === paymentId);
}

function providerIdConflict() {
  return new ApiError(409, 'PAYMENT_RECONCILIATION_REQUIRED', 'Платёж привязан неоднозначно. Нужна сверка');
}

export function registerGroupPaymentRoutes(app: FastifyInstance, context: ApiContext, options: PaymentOptions = {}) {
  const { db, requireUser, mutationSchema } = context;
  const trips = db.collection<any>('trips');
  const users = db.collection<any>('users');
  const { limit, testMode, connection } = paymentService(db, options);
  const schema = (body?: z.ZodType) => ({ ...mutationSchema(body), params, tags: ['Group Payments'] });

  async function load(req: FastifyRequest, by: 'trip' | 'order') {
    const user = await requireUser(req);
    const participantId = id.parse(user._id);
    const target = id.parse((req.params as { id: string }).id);
    const key = by === 'trip' ? '_id' : 'groupOrder.orderId';
    const trip = await trips.findOne({ [key]: target, agencyId: user.agencyId }) as GroupTrip | null;
    if (!trip || !tripParticipantIds(trip).includes(participantId)
      || (by === 'order' && !trip.groupOrder?.shares.some(share => share.participantId === participantId))) {
      throw new ApiError(404, 'NOT_FOUND', 'Поездка или заказ не найдены');
    }
    return { trip, user, participantId };
  }

  async function groupResponse(trip: GroupTrip, participantId: string) {
    const participantIds = tripParticipantIds(trip);
    const accounts = await users.find({ _id: { $in: participantIds }, agencyId: trip.agencyId }).toArray();
    const names = new Map(accounts.map(account => [String(account._id), account.name]));
    return { group: {
      id: trip._id, version: trip.version, ownerId: trip.userId, currentUserId: participantId, participantIds,
      members: participantIds.map(memberId => ({ participantId: memberId, name: names.get(memberId) ?? 'Участник' })),
      quote: trip.quoteStatus === 'catalog' && trip.catalogQuote?.version === trip.version ? trip.catalogQuote : null,
      approvals: participantIds.filter(memberId => trip.groupApprovals?.[memberId]?.version === trip.version)
        .map(memberId => ({ participantId: memberId, version: trip.version })),
      order: trip.groupOrder ?? null, paymentSummary: trip.groupPaymentSummary ?? null,
    } };
  }

  function currentQuote(trip: GroupTrip, version: number) {
    if (trip.version !== version) throw new ApiError(409, 'VERSION_CONFLICT', 'Согласуйте актуальную версию поездки');
    if (trip.quoteStatus !== 'catalog' || trip.catalogQuote?.version !== version || trip.catalogQuote.currency !== 'RUB'
      || trip.generationStatus !== 'ready' || !['ready', 'agreed'].includes(trip.stage)) {
      throw new ApiError(409, 'GROUP_QUOTE_REQUIRED', 'Сначала получите подтверждённый расчёт программы');
    }
    return trip.catalogQuote;
  }

  app.post('/api/trips/:id/group/approve', { schema: schema(versionBody) }, async req => {
    const { version } = versionBody.parse(req.body);
    const { trip, participantId } = await load(req, 'trip');
    currentQuote(trip, version);
    if (trip.groupApprovals?.[participantId]?.version === version) return groupResponse(trip, participantId);
    const updated = await trips.findOneAndUpdate({
      _id: trip._id, agencyId: trip.agencyId, version, ...unlocked,
      groupOrder: { $in: [null] }, 'catalogQuote.version': version,
      quoteStatus: 'catalog', generationStatus: 'ready', stage: { $in: ['ready', 'agreed'] },
    }, { $set: { [`groupApprovals.${participantId}`]: { version, approvedAt: new Date() }, updatedAt: new Date() } },
    { returnDocument: 'after' }) as GroupTrip | null;
    if (!updated) throw conflict();
    return groupResponse(updated, participantId);
  });

  app.post('/api/trips/:id/orders', { schema: schema(versionBody) }, async (req, reply) => {
    const { version } = versionBody.parse(req.body);
    const { trip, participantId } = await load(req, 'trip');
    if (trip.userId !== participantId) throw new ApiError(403, 'GROUP_OWNER_REQUIRED', 'Заказ создаёт организатор поездки');
    if (trip.version === version && trip.groupOrder?.version === version) {
      return { order: trip.groupOrder, paymentSummary: trip.groupPaymentSummary };
    }
    const quote = currentQuote(trip, version);
    const participants = tripParticipantIds(trip);
    if (quote.shares.length !== participants.length || participants.some(memberId =>
      !quote.shares.some(share => share.participantId === memberId))) throw conflict();
    const proposalId = `${trip._id}:${version}`;
    let order: GroupOrder;
    try {
      order = { ...createOrderSnapshot({
        orderId: randomUUID(), agencyId: trip.agencyId, tripId: trip._id, proposalId, version,
        totalKopecks: quote.totalKopecks, shares: quote.shares,
      }, participants.flatMap(memberId => {
        const approval = trip.groupApprovals?.[memberId];
        return approval ? [{ participantId: memberId, proposalId, version: approval.version }] : [];
      })), items: structuredClone(quote.items) };
    } catch (error) {
      if (error instanceof OrderInvariantError && error.code === 'approval_required') {
        throw new ApiError(409, 'GROUP_APPROVAL_REQUIRED', 'Согласие текущей версии должны дать все участники');
      }
      throw conflict();
    }
    const approvals = Object.fromEntries(participants.map(memberId => [`groupApprovals.${memberId}.version`, version]));
    const paymentSummary = summarizeOrderPayments(order, []);
    const updated = await trips.findOneAndUpdate({
      _id: trip._id, agencyId: trip.agencyId, userId: participantId, version, ...unlocked, ...approvals,
      groupOrder: { $in: [null] }, 'catalogQuote.version': version,
      quoteStatus: 'catalog', generationStatus: 'ready', stage: { $in: ['ready', 'agreed'] },
    }, { $set: { groupOrder: order, groupPaymentSummary: paymentSummary, groupPaymentRevision: 0, updatedAt: new Date() } },
    { returnDocument: 'after' }) as GroupTrip | null;
    if (!updated) {
      const current = await trips.findOne({ _id: trip._id, agencyId: trip.agencyId, version }) as GroupTrip | null;
      if (current?.groupOrder?.version === version) return { order: current.groupOrder, paymentSummary: current.groupPaymentSummary };
      throw conflict();
    }
    return reply.code(201).send({ order, paymentSummary });
  });

  async function saveAttempt(trip: GroupTrip, order: GroupOrder, participantId: string, change: (previous: Attempt) => Attempt) {
    const scope = orderScope(trip, order);
    for (let retry = 0; retry < 20; retry++) {
      const current = await trips.findOne(scope) as GroupTrip | null;
      const previous = current?.groupPaymentAttempts?.[participantId];
      if (!current || !previous) throw conflict();
      const candidate = change(previous);
      const repeated = repeatedProviderId(current, participantId, candidate.paymentId);
      if (repeated && previous.paymentId) throw providerIdConflict();
      // Only the first successful reservation may expose this provider ID or its link.
      const next: Attempt = repeated ? { ...previous, state: 'unknown' } : candidate;
      const all = { ...current.groupPaymentAttempts, [participantId]: next };
      const paymentSummary = summarizeOrderPayments(order, Object.values(all));
      const result = await trips.updateOne({ ...scope, groupPaymentRevision: current.groupPaymentRevision }, {
        $set: { [`groupPaymentAttempts.${participantId}`]: next, groupPaymentSummary: paymentSummary, updatedAt: new Date() },
        $inc: { groupPaymentRevision: 1 },
      });
      if (result.modifiedCount) return { paymentRequired: true, payment: publicPayment(next), paymentSummary };
    }
    throw new ApiError(409, 'PAYMENT_RECONCILIATION_REQUIRED', 'Оплата сверяется. Проверьте статус позже');
  }

  const resultFor = (trip: GroupTrip, order: GroupOrder, attempt?: Attempt, paymentRequired = true) => ({
    paymentRequired,
    payment: attempt ? publicPayment(attempt) : null,
    paymentSummary: trip.groupPaymentSummary ?? summarizeOrderPayments(order, []),
  });

  async function refresh(trip: GroupTrip, order: GroupOrder, attempt: Attempt, client: PaymentClient) {
    if (!attempt.paymentId || attempt.state === 'creating' || attempt.state === 'unknown') return resultFor(trip, order, attempt);
    if (repeatedProviderId(trip, attempt.participantId, attempt.paymentId)) throw providerIdConflict();
    const paymentId = attempt.paymentId;
    let checked: ReturnType<typeof validateProvider>;
    try {
      checked = validateProvider((await client.getPayment(paymentId)).data, attempt.amountKopecks, paymentId);
    } catch {
      throw new ApiError(502, 'PAYMENT_CHECK_FAILED', 'Не удалось проверить платёж. Проверьте статус позже');
    }
    const state: ProviderPayment['state'] = checked.status === 'succeeded' || checked.status === 'canceled'
      ? checked.status : 'pending';
    return saveAttempt(trip, order, attempt.participantId, previous => {
      const reconciled = reconcileOrderPayment(order, previous, {
        paymentId, amountKopecks: attempt.amountKopecks, currency: 'RUB', state,
      });
      if (!reconciled.ok) {
        if (reconciled.reason === 'terminal_state_conflict' && state === 'pending') return previous;
        throw new ApiError(502, 'PAYMENT_CHECK_FAILED', 'Получен противоречивый статус платежа');
      }
      return { ...previous, ...reconciled.attempt, ...(checked.confirmationUrl ? { confirmationUrl: checked.confirmationUrl } : {}) };
    });
  }

  const paymentPath = '/api/orders/:id/payments/me';
  app.get(paymentPath, { schema: schema() }, async (req, reply) => {
    const { trip, user, participantId } = await load(req, 'order');
    const order = trip.groupOrder!;
    const attempt = trip.groupPaymentAttempts?.[participantId];
    reply.header('Cache-Control', 'no-store');
    if (!order.shares.find(share => share.participantId === participantId)!.amountKopecks) {
      return resultFor(trip, order, undefined, false);
    }
    if (!attempt?.paymentId || attempt.state === 'creating' || attempt.state === 'unknown') return resultFor(trip, order, attempt);
    if (repeatedProviderId(trip, participantId, attempt.paymentId)) throw providerIdConflict();
    const { client } = await connection(user, attempt);
    try { return await refresh(trip, order, attempt, client); }
    finally { await client.close().catch(() => {}); }
  });

  app.post(paymentPath, {
    preValidation: async req => { paymentBody.parse(req.body); },
    schema: schema(paymentBody), config: { rateLimit: { max: 8, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    paymentBody.parse(req.body);
    const { trip, user, participantId } = await load(req, 'order');
    const order = trip.groupOrder!;
    const share = order.shares.find(item => item.participantId === participantId)!;
    reply.header('Cache-Control', 'no-store');
    if (!share.amountKopecks) return resultFor(trip, order, undefined, false);
    testMode();
    if (trip.paymentLock || personalPaymentStates.includes(trip.payment?.status)) {
      throw new ApiError(409, 'PERSONAL_PAYMENT_LOCKED', 'У поездки уже есть личный платёж');
    }
    const existing = trip.groupPaymentAttempts?.[participantId];
    if (existing) {
      if (existing.state === 'creating' || existing.state === 'unknown') {
        throw new ApiError(409, 'PAYMENT_RECONCILIATION_REQUIRED', 'Попытка уже создана. Проверьте её статус');
      }
      if (repeatedProviderId(trip, participantId, existing.paymentId)) throw providerIdConflict();
      return resultFor(trip, order, existing);
    }
    if (order.version !== trip.version || trip.stage === 'canceled'
      || !Number.isSafeInteger(share.amountKopecks) || share.amountKopecks < 0 || share.amountKopecks > limit) throw conflict();
    const buyer = z.string().email().max(254).safeParse(user.email);
    if (!buyer.success) throw new ApiError(409, 'PAYMENT_EMAIL_REQUIRED', 'Для тестового чека нужна корректная почта');
    const { agency, client } = await connection(user, trip.groupPaymentLock && { agencyId: trip.agencyId, shopId: trip.groupPaymentLock.shopId });
    try {
      const attempt: Attempt = { ...share, orderId: order.orderId, agencyId: order.agencyId, currency: 'RUB', state: 'creating', shopId: agency.shopId };
      const path = `groupPaymentAttempts.${participantId}`;
      const lock = { orderId: order.orderId, version: order.version, shopId: agency.shopId };
      const reserved = await trips.findOneAndUpdate({
        ...orderScope(trip, order), stage: { $in: ['ready', 'agreed'] }, generationStatus: 'ready',
        ...personalUnlocked, [path]: { $in: [null] },
        $or: [{ groupPaymentLock: { $in: [null, false] } }, { 'groupPaymentLock.orderId': lock.orderId,
          'groupPaymentLock.version': lock.version, 'groupPaymentLock.shopId': lock.shopId }],
      }, { $set: { groupPaymentLock: lock, [path]: attempt, updatedAt: new Date() }, $inc: { groupPaymentRevision: 1 } },
      { returnDocument: 'after' }) as GroupTrip | null;
      if (!reserved) throw conflict();

      let verified: ReturnType<typeof validateProvider>;
      try {
        const result = await client.createPayment(paymentArguments(share.amountKopecks, String(trip.title), buyer.data));
        verified = validateProvider(result.data, share.amountKopecks);
      } catch {
        await saveAttempt(reserved, order, participantId, previous => ({ ...previous, state: 'unknown' }));
        throw new ApiError(502, 'PAYMENT_OUTCOME_UNKNOWN', 'Исход создания платежа уточняется. Не повторяйте оплату');
      }
      const saved: Attempt = {
        ...attempt, paymentId: verified.id, state: verified.status === 'canceled' ? 'canceled' : 'pending',
        ...(verified.confirmationUrl ? { confirmationUrl: verified.confirmationUrl } : {}),
      };
      const result = await saveAttempt(reserved, order, participantId, () => saved);
      if (result.payment.status === 'unknown') throw providerIdConflict();
      return verified.status === 'succeeded' ? await refresh(reserved, order, saved, client) : result;
    } finally { await client.close().catch(() => {}); }
  });
}
