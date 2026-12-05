import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Db } from 'mongodb';
import { createApp } from '../src/app.js';
import { registerGroupPaymentRoutes } from '../src/group-payments.js';
import { registerPaymentRoutes, type PaymentClient } from '../src/payments.js';
import { HACKATHON_MCP_ENDPOINT } from '@poputi/integrations';

const at = (data: any, path: string) => path.split('.').reduce((value, key) => value?.[key], data);

// Models the Mongo predicates used by the app and each atomic write. No external service is contacted.
class Collection {
  documents: any[] = [];
  async createIndex() { return 'test-index'; }
  private matches(doc: any, query: any): boolean {
    return Object.entries(query).every(([key, filter]: [string, any]) => {
      if (key === '$or') return filter.some((clause: any) => this.matches(doc, clause));
      const value = at(doc, key);
      if (filter && typeof filter === 'object') {
        if ('$in' in filter) return filter.$in.some((item: any) => item === value || (item === null && value === undefined));
        if ('$nin' in filter) return !filter.$nin.includes(value);
        if ('$gt' in filter) return value > filter.$gt;
      }
      return value === filter;
    });
  }
  private apply(doc: any, change: any) {
    for (const [field, value] of Object.entries(change.$set ?? {})) {
      const path = field.split('.');
      let nested = doc;
      for (const segment of path.slice(0, -1)) nested = nested[segment] ??= {};
      nested[path.at(-1)!] = structuredClone(value);
    }
    for (const [field, value] of Object.entries(change.$inc ?? {})) doc[field] = (doc[field] ?? 0) + (value as number);
    for (const field of Object.keys(change.$unset ?? {})) {
      const path = field.split('.');
      const leaf = path.pop()!;
      const parent = path.length ? at(doc, path.join('.')) : doc;
      if (parent) delete parent[leaf];
    }
  }
  async deleteOne(query: any) {
    const index = this.documents.findIndex(doc => this.matches(doc, query));
    if (index >= 0) this.documents.splice(index, 1);
    return { deletedCount: Number(index >= 0) };
  }
  async insertOne(doc: any) { this.documents.push(structuredClone(doc)); return { insertedId: doc._id }; }
  async findOne(query: any) { return structuredClone(this.documents.find(doc => this.matches(doc, query)) ?? null); }
  find(query: any) { return { toArray: async () => structuredClone(this.documents.filter(doc => this.matches(doc, query))) }; }
  async findOneAndUpdate(query: any, change: any) {
    const doc = this.documents.find(entry => this.matches(entry, query));
    if (!doc) return null;
    this.apply(doc, change);
    return structuredClone(doc);
  }
  async updateOne(query: any, change: any) {
    return { modifiedCount: Number(!!await this.findOneAndUpdate(query, change)) };
  }
  async updateMany(query: any, change: any) {
    const matches = this.documents.filter(doc => this.matches(doc, query));
    matches.forEach(doc => this.apply(doc, change));
    return { modifiedCount: matches.length };
  }
}

async function setup({ failCreate = false, freeShare = false, startUnquoted = false, repeatProviderId = false } = {}) {
  const collections = new Map<string, Collection>();
  const db = { collection(name: string) {
    if (!collections.has(name)) collections.set(name, new Collection());
    return collections.get(name)!;
  } };
  const origin = 'http://127.0.0.1:4180';
  const agencyId = 'test-agency';
  await db.collection('agencies').insertOne({ _id: agencyId, paymentsMode: 'test', shopId: '123456',
    mcpEndpoint: HACKATHON_MCP_ENDPOINT, mcpTokenEnv: 'YOOKASSA_MCP_TOKEN_GROUP' });
  const provider = new Map<string, any>();
  const calls: Record<string, unknown>[] = [];
  let readCalls = 0;
  const repeatedId = randomUUID();
  const client: PaymentClient = {
    async createPayment(args) {
      calls.push(args);
      await new Promise(resolve => setImmediate(resolve));
      if (failCreate) throw new Error('injected provider failure');
      const id = repeatProviderId ? repeatedId : randomUUID();
      const data = { id, status: 'pending', amount: args.amount, confirmation_url: `https://yookassa.ru/checkout/${id}` };
      provider.set(id, data);
      return { data };
    },
    async getPayment(id) { readCalls++; return { data: provider.get(id) }; },
    async getReceipts() { return { data: [] }; },
    async close() {},
  };
  const paymentOptions = {
    env: { PAYMENTS_MODE: 'test', YOOKASSA_MCP_TOKEN_GROUP: 'fixture-only' },
    clientFactory: () => client,
  };
  const app = await createApp({ db: db as unknown as Db, origin, agencyId,
    registerExtraRoutes: async (server, context) => {
      await registerPaymentRoutes(server, context, paymentOptions);
      registerGroupPaymentRoutes(server, context, paymentOptions);
    },
  });
  async function register(email: string) {
    const response = await app.inject({ method: 'POST', url: '/api/auth/register', headers: { origin },
      payload: { name: email, email, password: 'Local-fixture-password-42' } });
    assert.equal(response.statusCode, 200, response.body);
    const cookie = response.cookies[0];
    return { id: response.json().user.id as string, cookie: `${cookie.name}=${cookie.value}` };
  }
  const people = await Promise.all(['owner', 'member1', 'member2', 'stranger'].map(name => register(`${name}@example.test`)));
  const [owner, anna, ilya, stranger] = people;
  const tripId = randomUUID();
  const shares = [owner, anna, ilya].map((person, index) => ({ participantId: person.id,
    amountKopecks: index === 2 ? (freeShare ? 0 : 190000) : 160000 }));
  await db.collection('trips').insertOne({ _id: tripId, userId: owner.id, agencyId, title: 'Карелия', version: 2,
    stage: 'ready', generationStatus: 'ready', quoteStatus: startUnquoted ? 'estimate' : 'catalog', total: 5100,
    itinerary: [{ day: 1, title: 'Карелия', description: 'Маршрут' }],
    ...(!startUnquoted ? {
      groupMembers: { [anna.id]: { joinedAt: new Date() }, [ilya.id]: { joinedAt: new Date() } },
      catalogQuote: { version: 2, currency: 'RUB', shares, totalKopecks: freeShare ? 320000 : 510000, items: [] },
    } : {}),
  });

  const post = (person: typeof owner, path: string, payload: object) => app.inject({
    method: 'POST', url: path, headers: { origin, cookie: person.cookie }, payload,
  });
  const approve = (person: typeof owner, version = 2) => post(person, `/api/trips/${tripId}/group/approve`, { version });
  const order = (person = owner) => post(person, `/api/trips/${tripId}/orders`, { version: 2 });
  const paymentPath = (orderId: string) => `/api/orders/${orderId}/payments/me`;
  const pay = (person: typeof owner, orderId: string) => post(person, paymentPath(orderId), { confirmTestPayment: true });
  const current = (person: typeof owner, orderId: string) => app.inject({ url: paymentPath(orderId), headers: { cookie: person.cookie } });
  async function approvedOrder() {
    const responses = await Promise.all([owner, anna, ilya].map(person => approve(person)));
    responses.forEach(response => assert.equal(response.statusCode, 200, response.body));
    const response = await order();
    assert.equal(response.statusCode, 201, response.body);
    return response.json().order.orderId as string;
  }
  return { app, approve, order, approvedOrder, owner, anna, ilya, stranger, post, tripId, db, pay, current, provider, calls,
    get readCalls() { return readCalls; } };
}

test('only members approve their current version; the owner fixes one immutable order', async t => {
  const f = await setup();
  t.after(() => f.app.close());
  assert.equal((await f.approve(f.stranger)).statusCode, 404);
  assert.equal((await f.approve(f.owner, 1)).statusCode, 409);
  assert.equal((await f.order(f.anna)).statusCode, 403);
  assert.equal((await f.order()).statusCode, 409);
  const orderId = await f.approvedOrder();
  const again = await f.order();
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().order.orderId, orderId);
  assert.equal(again.json().order.totalKopecks, 510000);
  assert.equal((await f.post(f.owner, `/api/trips/${f.tripId}/payments`, { version: 2, confirmTestPayment: true })).statusCode, 409);
  assert.equal(f.calls.length, 0);
});

test('raw body requires boolean true and rejects client payment fields before contacting MCP', async t => {
  const f = await setup();
  t.after(() => f.app.close());
  const orderId = await f.approvedOrder();
  for (const payload of [
    { confirmTestPayment: 'true' }, { confirmTestPayment: false }, { confirmTestPayment: 1 },
    { confirmTestPayment: true, amount: 1 },
    { confirmTestPayment: true, currency: 'USD', agencyId: 'other-agency' },
  ]) {
    const invalid = await f.post(f.owner, `/api/orders/${orderId}/payments/me`, payload);
    assert.equal(invalid.statusCode, 400, invalid.body);
  }
  assert.equal(f.calls.length, 0);
});

test('each member sees only their payment and verified payments progress from two to three', async t => {
  const f = await setup();
  t.after(() => f.app.close());
  const orderId = await f.approvedOrder();
  assert.equal((await f.pay(f.stranger, orderId)).statusCode, 404);
  const checkout = await Promise.all([f.pay(f.owner, orderId), f.pay(f.anna, orderId), f.pay(f.ilya, orderId)]);
  checkout.forEach(response => assert.equal(response.statusCode, 200, response.body));
  const [owner, anna, ilya] = checkout.map(response => response.json().payment);
  assert.notEqual(owner.id, anna.id);
  assert.equal((await f.current(f.anna, orderId)).json().payment.id, anna.id);
  assert.deepEqual(checkout.map(response => response.json().payment.amount.value), ['1600.00', '1600.00', '1900.00']);
  assert.equal(f.calls.length, 3);
  const edited = await f.app.inject({ method: 'PATCH', url: `/api/trips/${f.tripId}`,
    headers: { origin: 'http://127.0.0.1:4180', cookie: f.owner.cookie }, payload: { title: 'Другой маршрут' } });
  assert.equal(edited.statusCode, 409);
  for (const payment of [owner, anna]) f.provider.get(payment.id).status = 'succeeded';
  await f.current(f.owner, orderId);
  const two = await f.current(f.anna, orderId);
  assert.deepEqual(two.json().paymentSummary, { paidCount: 2, expectedCount: 3, paidKopecks: 320000, remainingKopecks: 190000, readyForBooking: false });
  const corrected = f.provider.get(ilya.id);
  corrected.status = 'succeeded';
  corrected.amount = { value: '1.00', currency: 'RUB' };
  assert.equal((await f.current(f.ilya, orderId)).statusCode, 502);
  corrected.amount = { value: '1900.00', currency: 'RUB' };
  const three = await f.current(f.ilya, orderId);
  assert.deepEqual(three.json().paymentSummary, { paidCount: 3, expectedCount: 3, paidKopecks: 510000, remainingKopecks: 0, readyForBooking: true });
  const trip = await f.db.collection('trips').findOne({ _id: f.tripId });
  assert.equal(trip.groupPaymentLock.orderId, orderId);
});

test('concurrent creation and unknown outcomes never replay an external mutation', async t => {
  const f = await setup({ failCreate: true });
  t.after(() => f.app.close());
  const orderId = await f.approvedOrder();
  const raced = await Promise.all([f.pay(f.owner, orderId), f.pay(f.owner, orderId)]);
  assert.deepEqual(raced.map(response => response.statusCode).sort(), [409, 502]);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.pay(f.owner, orderId)).statusCode, 409);
  const status = await f.current(f.owner, orderId);
  assert.equal(status.json().payment.status, 'unknown');
  assert.equal(status.json().payment.confirmationUrl, null);
  assert.equal(f.calls.length, 1);
});

test('a free share has no checkout and personal payment blocks the group payment path', async t => {
  const f = await setup({ freeShare: true });
  t.after(() => f.app.close());
  const orderId = await f.approvedOrder();
  for (const result of [await f.pay(f.ilya, orderId), await f.current(f.ilya, orderId)]) {
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().paymentRequired, false);
    assert.equal(result.json().payment, null);
    assert.equal(result.json().paymentSummary.expectedCount, 2);
  }
  for (const status of ['creating', 'pending', 'unknown', 'succeeded']) {
    await f.db.collection('trips').updateOne({ _id: f.tripId }, { $set: { payment: { status } } });
    assert.equal((await f.pay(f.owner, orderId)).json().error.code, 'PERSONAL_PAYMENT_LOCKED');
  }
  assert.equal(f.calls.length, 0);
});

test('a provider ID already stored on two shares is blocked before reading status', async t => {
  const f = await setup();
  t.after(() => f.app.close());
  const orderId = await f.approvedOrder();
  const first = (await f.pay(f.owner, orderId)).json().payment;
  const second = (await f.pay(f.anna, orderId)).json().payment;
  const record = await f.db.collection('trips').findOne({ _id: f.tripId });
  const attempts = record!.groupPaymentAttempts;
  attempts[f.anna.id].paymentId = first.id;
  await f.db.collection('trips').updateOne({ _id: f.tripId }, { $set: { groupPaymentAttempts: attempts } });
  f.provider.get(first.id).status = 'succeeded';
  assert.notEqual(first.id, second.id);
  const statuses = await Promise.all([f.current(f.owner, orderId), f.current(f.anna, orderId), f.pay(f.anna, orderId)]);
  for (const response of statuses) {
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().error.code, 'PAYMENT_RECONCILIATION_REQUIRED');
    assert.ok(!response.body.includes(first.id));
  }
  assert.equal(f.readCalls, 0);
});

test('a repeated provider ID can be bound to only one simultaneous checkout', async t => {
  const f = await setup({ repeatProviderId: true });
  t.after(() => f.app.close());
  const orderId = await f.approvedOrder();
  const checked = await Promise.all([f.pay(f.owner, orderId), f.pay(f.anna, orderId)]);
  assert.deepEqual(checked.map(response => response.statusCode).sort(), [200, 409]);
  const blocked = checked[0].statusCode === 409 ? f.owner : f.anna;
  const allowed = checked.find(response => response.statusCode === 200)!.json().payment;
  const denied = checked.find(response => response.statusCode === 409)!;
  assert.ok(!denied.body.includes(allowed.id));
  assert.ok(!denied.body.includes(allowed.confirmationUrl));
  const status = (await f.current(blocked, orderId)).json().payment;
  assert.equal(status.status, 'unknown');
  assert.equal(status.id, null);
  assert.equal(status.confirmationUrl, null);
  assert.equal((await f.pay(blocked, orderId)).statusCode, 409);
  assert.equal(f.calls.length, 2);
});

test('real invitation, catalogue quote and approval routes feed individual checkout', async t => {
  const f = await setup({ startUnquoted: true });
  t.after(() => f.app.close());
  const path = `/api/trips/${f.tripId}`;
  for (const [person, email] of [[f.anna, 'member1@example.test'], [f.ilya, 'member2@example.test']] as const) {
    const invitation = await f.post(f.owner, `${path}/invitations`, { participantEmail: email });
    assert.equal(invitation.statusCode, 200, invitation.body);
    const joined = await f.post(person, `${path}/members/join`, { token: invitation.json().token });
    assert.equal(joined.statusCode, 200, joined.body);
  }
  await f.db.collection('catalogs').insertOne({ _id: 'test-agency', agencyId: 'test-agency', services: [
    { id: 'transfer', price: 3000, pricing: 'per_group', currency: 'RUB' },
    { id: 'trail', price: 600, pricing: 'per_person', currency: 'RUB' },
    { id: 'raft', price: 900, pricing: 'per_person', currency: 'RUB' },
  ] });
  const { version } = (await f.db.collection('trips').findOne({ _id: f.tripId }))!;
  const selection = (catalogItemId: string, start: number, participants: { id: string }[]) => ({
    catalogItemId, startsAt: `2027-01-03T${String(start).padStart(2, '0')}:00:00+03:00`,
    endsAt: `2027-01-03T${String(start + 1).padStart(2, '0')}:00:00+03:00`,
    participantIds: participants.map(person => person.id),
  });
  const quote = await f.post(f.owner, `${path}/quote`, { version, selections: [
    selection('transfer', 9, [f.owner, f.anna, f.ilya]), selection('trail', 11, [f.owner, f.anna]),
    selection('raft', 11, [f.ilya]),
  ] });
  assert.equal(quote.statusCode, 200, quote.body);
  assert.equal(quote.json().quote.totalKopecks, 510000);
  const agreedVersion = quote.json().quote.version;
  for (const person of [f.owner, f.anna, f.ilya]) {
    const approval = await f.approve(person, agreedVersion);
    assert.equal(approval.statusCode, 200, approval.body);
  }
  const ordered = await f.post(f.owner, `${path}/orders`, { version: agreedVersion });
  assert.equal(ordered.statusCode, 201, ordered.body);
  assert.equal(ordered.json().order.items.length, 3);
  const payment = await f.pay(f.ilya, ordered.json().order.orderId);
  assert.equal(payment.statusCode, 200, payment.body);
  assert.equal(payment.json().payment.amount.value, '1900.00');
  assert.deepEqual(f.calls[0].amount, { value: '1900.00', currency: 'RUB' });
});
