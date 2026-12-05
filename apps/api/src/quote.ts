import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { priceProposal, type CataloguePrice } from '@poputi/domain';
import { ApiError, type ApiContext } from './app.js';
import { tripParticipantIds } from './group.js';

const id = z.string().uuid();
const params = z.toJSONSchema(z.object({ id }).strict(), { target: 'draft-7' });
const selection = z.object({
  catalogItemId: z.string().regex(/^[a-z0-9_-]{1,80}$/),
  startsAt: z.string().min(20).max(40),
  endsAt: z.string().min(20).max(40),
  participantIds: z.array(id).min(1).max(20),
}).strict();
const quoteBody = z.object({
  version: z.number().int().positive(),
  selections: z.array(selection).min(1).max(60),
}).strict();
const storedService = z.object({
  id: z.string(),
  price: z.number().finite().min(0).max(10000000),
  currency: z.literal('RUB'),
  pricing: z.enum(['per_person', 'per_group']).default('per_person'),
});

export function registerQuoteRoutes(app: FastifyInstance, context: ApiContext, unlocked: Record<string, unknown>) {
  const { db, findTrip, publicTrip, mutationSchema } = context;
  app.post('/api/trips/:id/quote', {
    schema: { ...mutationSchema(quoteBody), params, tags: ['Catalog'] },
    config: { rateLimit: { max: 15, timeWindow: '1 minute' } },
  }, async req => {
    const { version, selections } = quoteBody.parse(req.body);
    const trip = await findTrip(req, (req.params as { id: string }).id);
    if (version !== trip.version) throw new ApiError(409, 'VERSION_CONFLICT', 'Поездка уже изменена. Обновите программу');
    if (trip.groupPaymentLock || !['ready', 'agreed'].includes(trip.stage) || trip.generationStatus !== 'ready'
      || trip.paymentLock || ['creating', 'pending', 'unknown', 'waiting_for_capture', 'succeeded'].includes(trip.payment?.status)) {
      throw new ApiError(409, 'QUOTE_NOT_AVAILABLE', 'Дождитесь программы или завершения проверки платежа');
    }
    const catalogue = await db.collection<any>('catalogs').findOne({ _id: trip.agencyId, agencyId: trip.agencyId });
    if (!catalogue || !Array.isArray(catalogue.services)) {
      throw new ApiError(409, 'CATALOG_NOT_CONFIGURED', 'Каталог этой турфирмы пока не настроен');
    }

    const selectedIds = new Set(selections.map(item => item.catalogItemId));
    const prices: CataloguePrice[] = [];
    for (const service of catalogue.services) {
      if (!selectedIds.has(service?.id)) continue;
      const parsed = storedService.safeParse(service);
      if (!parsed.success) throw new ApiError(409, 'INVALID_CATALOG_PRICE', 'Проверьте цену выбранной услуги в каталоге');
      const kopecks = parsed.data.price * 100;
      const priceKopecks = Math.round(kopecks);
      if (Math.abs(priceKopecks - kopecks) > 0.000001) {
        throw new ApiError(409, 'INVALID_CATALOG_PRICE', 'В каталоге должна быть цена с точностью до копейки');
      }
      prices.push({ id: parsed.data.id, priceKopecks, pricing: parsed.data.pricing });
    }

    const participants = tripParticipantIds(trip as Parameters<typeof tripParticipantIds>[0]);
    let priced: ReturnType<typeof priceProposal>;
    try {
      priced = priceProposal(participants, selections, prices);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      throw new ApiError(400, 'INVALID_CATALOG_SELECTION', 'Проверьте позиции каталога, участников и время занятий');
    }

    const quote = { ...priced, version: version + 1, currency: 'RUB' as const };
    const ownerShare = quote.shares.find(share => share.participantId === String(trip.userId));
    const saved = await db.collection<any>('trips').findOneAndUpdate({
      _id: trip._id, agencyId: trip.agencyId, userId: trip.userId, version,
      ...unlocked, stage: { $in: ['ready', 'agreed'] }, generationStatus: 'ready',
    }, {
      $set: {
        catalogQuote: quote, quoteStatus: 'catalog', people: participants.length, total: quote.totalKopecks / 100,
        amount: (ownerShare?.amountKopecks ?? 0) / 100,
        pricingNote: 'Сумма рассчитана по тестовому каталогу. Доступность услуг и бронирование не подтверждены.',
        approvedVersion: null, stage: 'ready', payment: null, updatedAt: new Date(),
      },
      $unset: { groupApprovals: '', groupOrder: '', groupPaymentSummary: '' },
      $inc: { version: 1 },
    }, { returnDocument: 'after' });
    if (!saved) throw new ApiError(409, 'VERSION_CONFLICT', 'Поездка уже изменена. Обновите программу');
    return { trip: publicTrip(saved), quote };
  });
}
