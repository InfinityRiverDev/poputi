import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Document } from 'mongodb';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { YooKassaMcpClient, HACKATHON_MCP_ENDPOINT } from '@poputi/integrations';
import { ApiError, type ApiContext } from './app.js';

type Result = { data: unknown };
export interface PaymentClient {
  createPayment(args: Record<string, unknown>): Promise<Result>;
  getPayment(id: string): Promise<Result>;
  getReceipts(args: Record<string, unknown>): Promise<Result>;
  close(): Promise<void>;
}
export interface PaymentOptions {
  clientFactory?: (options: { token: string; endpoint: string; agencyId: string }) => PaymentClient | Promise<PaymentClient>;
  env?: Record<string, string | undefined>;
  maxTestCents?: number;
}
type PaymentRecord = Document & {
  _id: string; agencyId: string; userId: string; tripId: string; version: number;
  status: string; cents: number; shopId: string; paymentId?: string; confirmationUrl?: string;
};
const paymentBody = z.object({ version: z.number().int().positive(), confirmTestPayment: z.literal(true) }).strict();
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } }, required: ['id'], additionalProperties: false };
const states = new Set(['pending', 'waiting_for_capture', 'succeeded', 'canceled']);
const providerId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Exact conversion, no float rounding or exponent acceptance. */
export function paymentCents(value: unknown): number {
  if (typeof value !== 'number' && typeof value !== 'string') throw new ApiError(409, 'INVALID_AMOUNT', 'Стоимость поездки некорректна');
  if (typeof value === 'number' && !Number.isFinite(value)) throw new ApiError(409, 'INVALID_AMOUNT', 'Стоимость поездки некорректна');
  const text = String(value);
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw new ApiError(409, 'INVALID_AMOUNT', 'Стоимость поездки некорректна');
  const [whole, fraction = ''] = text.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents <= 0) throw new ApiError(409, 'INVALID_AMOUNT', 'Стоимость поездки должна быть положительной');
  return cents;
}
export function validatedConfirmationUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048) throw new ApiError(502, 'PAYMENT_RESPONSE_INVALID', 'Не удалось проверить платёжную ссылку');
  let url: URL;
  try { url = new URL(value); } catch { throw new ApiError(502, 'PAYMENT_RESPONSE_INVALID', 'Не удалось проверить платёжную ссылку'); }
  const host = url.hostname.toLowerCase();
  const trusted = ['yoomoney.ru', 'yookassa.ru'].some(domain => host === domain || host.endsWith('.' + domain));
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || !trusted) throw new ApiError(502, 'PAYMENT_RESPONSE_INVALID', 'Не удалось проверить платёжную ссылку');
  return url.href;
}
export const paymentAmount = (cents: number) => ({ value: (cents / 100).toFixed(2), currency: 'RUB' as const });
const amount = paymentAmount;
export function paymentArguments(cents: number, title: string, email: string) {
  return {
    amount: amount(cents), description: ('По пути: ' + title).slice(0, 128),
    receipt: { customer: { email }, internet: true, tax_system_code: 1, items: [{
      description: title.slice(0, 128) || 'Поездка', amount: amount(cents), quantity: 1,
      vat_code: 1, payment_mode: 'full_payment', payment_subject: 'service', measure: 'piece',
    }] },
  };
}
function publicPayment(p: PaymentRecord) {
  return { id: p.paymentId ?? null, status: p.status, confirmationUrl: p.status === 'pending' && p.confirmationUrl ? validatedConfirmationUrl(p.confirmationUrl) : null, amount: amount(p.cents), test: true };
}
export function validateProvider(raw: unknown, cents: number, expectedId?: string) {
  if (!raw || typeof raw !== 'object') throw new ApiError(502, 'PAYMENT_RESPONSE_INVALID', 'Не удалось проверить ответ платёжного сервиса');
  const p = raw as Record<string, any>;
  if (typeof p.id !== 'string' || !providerId.test(p.id) || (expectedId && p.id !== expectedId) || !states.has(p.status) || p.amount?.currency !== 'RUB' || typeof p.amount?.value !== 'string' || !/^\d+\.\d{2}$/.test(p.amount.value)) throw new ApiError(502, 'PAYMENT_RESPONSE_INVALID', 'Не удалось проверить ответ платёжного сервиса');
  let actual: number;
  try { actual = paymentCents(p.amount.value); } catch { throw new ApiError(502, 'PAYMENT_RESPONSE_INVALID', 'Не удалось проверить сумму платежа'); }
  if (actual !== cents) throw new ApiError(502, 'PAYMENT_RESPONSE_INVALID', 'Сумма платежа не совпала с заказом');
  const suppliedUrl = p.confirmation_url ?? p.confirmation?.confirmation_url;
  const confirmationUrl = suppliedUrl !== undefined ? validatedConfirmationUrl(suppliedUrl) : undefined;
  if (!expectedId && p.status === 'pending' && !confirmationUrl) throw new ApiError(502, 'PAYMENT_RESPONSE_INVALID', 'Платёжная ссылка отсутствует');
  return { id: p.id as string, status: p.status as string, confirmationUrl };
}

export function paymentService(db: ApiContext['db'], options: PaymentOptions = {}) {
  const env = options.env ?? process.env;
  const limit = options.maxTestCents ?? 1_000_000;
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('Invalid test payment limit');

  function testMode() {
    if (env.PAYMENTS_MODE !== 'test') throw new ApiError(503, 'TEST_PAYMENTS_DISABLED', 'Тестовые платежи сейчас недоступны');
  }
  async function connection(user: Document, record?: Pick<PaymentRecord, 'agencyId' | 'shopId'>) {
    testMode();
    const agencyId = String(user.agencyId);
    const agency = await db.collection<any>('agencies').findOne({ _id: agencyId });
    if (!agency || agency.paymentsMode !== 'test' || typeof agency.shopId !== 'string' || !agency.shopId || agency.mcpEndpoint !== HACKATHON_MCP_ENDPOINT || typeof agency.mcpTokenEnv !== 'string' || !/^YOOKASSA_MCP_TOKEN(?:_[A-Z0-9]+)*$/.test(agency.mcpTokenEnv)) throw new ApiError(503, 'PAYMENT_CONFIGURATION_INVALID', 'Подключение тестового магазина не настроено');
    if (record && (record.agencyId !== agencyId || record.shopId !== agency.shopId)) throw new ApiError(409, 'PAYMENT_MERCHANT_CHANGED', 'Магазин заказа изменён. Нужна сверка менеджера');
    const token = env[agency.mcpTokenEnv];
    if (!token?.trim()) throw new ApiError(503, 'PAYMENT_CONFIGURATION_INVALID', 'Подключение тестового магазина не настроено');
    const config = { token, endpoint: HACKATHON_MCP_ENDPOINT, agencyId };
    return { agency, client: await (options.clientFactory?.(config) ?? new YooKassaMcpClient(config)) };
  }
  return { limit, testMode, connection };
}

export async function registerPaymentRoutes(app: FastifyInstance, context: ApiContext, options: PaymentOptions = {}) {
  const { db, requireUser, findTrip, publicTrip, mutationSchema } = context;
  const { limit, testMode, connection } = paymentService(db, options);
  const records = db.collection<PaymentRecord>('payments');
  const trips = db.collection<any>('trips');
  await records.createIndex({ agencyId: 1, tripId: 1, version: 1 }, { unique: true });
  const recordQuery = (t: Document) => ({ agencyId: String(t.agencyId), userId: String(t.userId), tripId: String(t._id), version: t.version });
  async function updateTrip(t: Document, p: PaymentRecord) {
    const payment = publicPayment(p);
    const updated = await trips.findOneAndUpdate({ _id: t._id, agencyId: t.agencyId, userId: t.userId, version: p.version, 'paymentLock.recordId': p._id, 'paymentLock.version': p.version }, { $set: { payment, ...(p.status === 'succeeded' ? { stage: 'paid' } : {}), updatedAt: new Date() } }, { returnDocument: 'after' });
    if (!updated) throw new ApiError(409, 'PAYMENT_SNAPSHOT_CONFLICT', 'Заказ изменился. Платёж сохранён и требует сверки');
    return { payment, trip: publicTrip(updated) };
  }
  async function refresh(t: Document, p: PaymentRecord, user: Document, suppliedClient?: PaymentClient) {
    if (!p.paymentId || ['creating', 'unknown'].includes(p.status)) return updateTrip(t, p);
    const client = suppliedClient ?? (await connection(user, p)).client;
    try {
      const verified = validateProvider((await client.getPayment(p.paymentId)).data, p.cents, p.paymentId);
      // A late concurrent pending read cannot downgrade an already verified success.
      const filter: Record<string, unknown> = { _id: p._id, ...recordQuery(t) };
      if (verified.status !== 'succeeded') filter.status = { $ne: 'succeeded' };
      await records.updateOne(filter, { $set: { status: verified.status, ...(verified.confirmationUrl ? { confirmationUrl: verified.confirmationUrl } : {}), checkedAt: new Date(), updatedAt: new Date() } });
      const latest = await records.findOne({ _id: p._id, ...recordQuery(t) });
      return await updateTrip(t, latest!);
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw new ApiError(502, 'PAYMENT_CHECK_FAILED', 'Не удалось проверить платёж. Попробуйте проверить статус позже');
    } finally { if (!suppliedClient) await client.close().catch(() => {}); }
  }

  app.post('/api/trips/:id/payments', { preValidation: async request => { paymentBody.parse(request.body); }, schema: { ...mutationSchema(paymentBody), params, tags: ['Payments'], description: 'Создать или вернуть один тестовый платёж согласованной версии. Цена берётся из серверного заказа.' }, config: { rateLimit: { max: 8, timeWindow: '1 minute' } } }, async request => {
    const body = paymentBody.parse(request.body);
    const t = await findTrip(request, (request.params as { id: string }).id);
    const user = await requireUser(request);
    testMode();
    if (t.groupOrder || t.groupPaymentLock || Object.keys(t.groupMembers ?? {}).length) {
      throw new ApiError(409, 'GROUP_PAYMENT_REQUIRED', 'Оплатите свою долю через групповой заказ');
    }
    if (t.version !== body.version) throw new ApiError(409, 'VERSION_CONFLICT', 'Подтвердите актуальную версию поездки');
    const existing = await records.findOne(recordQuery(t));
    if (existing) {
      if (['creating', 'unknown'].includes(existing.status)) throw new ApiError(409, 'PAYMENT_RECONCILIATION_REQUIRED', 'Результат создания платежа уточняется. Не создавайте повторный платёж');
      return refresh(t, existing, user);
    }
    if (t.approvedVersion !== body.version || t.stage !== 'agreed' || t.generationStatus !== 'ready') throw new ApiError(409, 'PAYMENT_NOT_APPROVED', 'Сначала согласуйте готовую программу и стоимость');
    const cents = paymentCents(t.total);
    if (cents > limit) throw new ApiError(409, 'TEST_PAYMENT_LIMIT', 'Сумма превышает лимит тестового платежа');
    const buyer = z.string().email().max(254).safeParse(user.email);
    if (!buyer.success) throw new ApiError(409, 'PAYMENT_EMAIL_REQUIRED', 'Для тестового чека нужна корректная почта аккаунта');
    const { agency, client } = await connection(user);
    const recordId = createHash('sha256').update(JSON.stringify([String(t.agencyId), String(t._id), t.version])).digest('hex');
    let locked = false;
    try {
      const snapshot = await trips.findOneAndUpdate({ _id: t._id, agencyId: t.agencyId, userId: t.userId, version: body.version, approvedVersion: body.version, stage: 'agreed', generationStatus: 'ready', paymentLock: { $in: [null, false] }, groupOrder: { $in: [null] }, groupPaymentLock: { $in: [null, false] } }, { $set: { paymentLock: { version: body.version, recordId }, updatedAt: new Date() } }, { returnDocument: 'after' });
      if (!snapshot) throw new ApiError(409, 'PAYMENT_LOCKED', 'Поездка уже изменяется или платёж уже создаётся');
      locked = true;
      const record: PaymentRecord = { _id: recordId, ...recordQuery(t), status: 'creating', cents, shopId: agency.shopId, test: true, createdAt: new Date(), updatedAt: new Date() } as PaymentRecord;
      // Intent is persisted BEFORE external side effect; a crash remains blocked.
      await records.insertOne(record);
      await updateTrip(snapshot, record);
      let verified: ReturnType<typeof validateProvider>;
      try {
        const result = await client.createPayment(paymentArguments(cents, String(t.title), buyer.data));
        verified = validateProvider(result.data, cents);
      } catch {
        await records.updateOne({ _id: recordId }, { $set: { status: 'unknown', updatedAt: new Date() } });
        await updateTrip(snapshot, { ...record, status: 'unknown' });
        throw new ApiError(502, 'PAYMENT_OUTCOME_UNKNOWN', 'Результат создания платежа неизвестен. Не повторяйте оплату, нужна сверка менеджера');
      }
      const stored = { ...record, paymentId: verified.id, status: verified.status === 'succeeded' ? 'pending' : verified.status, confirmationUrl: verified.confirmationUrl };
      await records.updateOne({ _id: recordId }, { $set: { paymentId: stored.paymentId, status: stored.status, ...(stored.confirmationUrl ? { confirmationUrl: stored.confirmationUrl } : {}), updatedAt: new Date() } });
      await updateTrip(snapshot, stored);
      // Even a create response claiming success must be verified via get_payment.
      return await refresh(snapshot, stored, user, client);
    } catch (e) {
      if (e instanceof ApiError) throw e;
      if (locked) throw new ApiError(503, 'PAYMENT_RECONCILIATION_REQUIRED', 'Попытка платежа сохранена или заблокирована. Нужна сверка перед повтором');
      throw new ApiError(503, 'PAYMENT_UNAVAILABLE', 'Тестовый платёж сейчас недоступен');
    } finally { await client.close().catch(() => {}); }
  });

  app.get('/api/trips/:id/payments/current', { schema: { ...mutationSchema(), params, tags: ['Payments'], description: 'Проверить сохранённый платёж через MCP, сверив ID, сумму и валюту.' } }, async request => {
    const t = await findTrip(request, (request.params as { id: string }).id), user = await requireUser(request);
    testMode();
    const record = await records.findOne(recordQuery(t));
    if (!record) {
      if (t.paymentLock) throw new ApiError(409, 'PAYMENT_RECONCILIATION_REQUIRED', 'Попытка создания прервана. Нужна сверка менеджера');
      return { payment: null, trip: publicTrip(t) };
    }
    return refresh(t, record, user);
  });
  app.get('/api/trips/:id/receipts', { schema: { ...mutationSchema(), params, tags: ['Payments'], description: 'Только чеки платежа принадлежащей пользователю поездки.' } }, async request => {
    const t = await findTrip(request, (request.params as { id: string }).id), user = await requireUser(request);
    testMode();
    const record = await records.findOne(recordQuery(t));
    if (!record?.paymentId) return { receipts: [] };
    const { client } = await connection(user, record);
    try {
      const result = (await client.getReceipts({ payment_id: record.paymentId })).data as any;
      if (!Array.isArray(result?.items)) throw new Error('Invalid receipts');
      const receipts = result.items.filter((r: any) => r.payment_id === record.paymentId).map((r: any) => ({ id: String(r.id), type: String(r.type), status: String(r.status), paymentId: record.paymentId, ...(typeof r.refund_id === 'string' ? { refundId: r.refund_id } : {}), ...(typeof r.registered_at === 'string' ? { registeredAt: r.registered_at } : {}) }));
      return { receipts };
    } catch { throw new ApiError(502, 'RECEIPTS_CHECK_FAILED', 'Не удалось проверить чеки'); }
    finally { await client.close().catch(() => {}); }
  });
}
