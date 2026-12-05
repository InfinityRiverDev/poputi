import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const statePath = new URL('../.private/group-live.json', import.meta.url);
const reportPath = new URL('../docs/verification/group-live.json', import.meta.url);
const originDefault = 'http://127.0.0.1:4180';
const apiDefault = 'http://127.0.0.1:3001';
const sharesKopecks = [160000, 160000, 190000] as const;
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const currency = 'RUB';

class RunError extends Error {}

function check(test: unknown, detail: string): asserts test {
  if (!test) throw new RunError(detail);
}

interface Participant {
  id: string;
  cookie: string;
  amountKopecks: number;
  paymentId?: string;
}

interface RunState {
  startedAt: string;
  api: string;
  origin: string;
  tripId?: string;
  orderId?: string;
  participants: Participant[];
}

interface PaymentSummary {
  paidCount: number;
  expectedCount: number;
  paidKopecks: number;
  remainingKopecks: number;
  readyForBooking: boolean;
}

function loopbackOrigin(input: string): string {
  const parsed = new URL(input);
  check(parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
    && parsed.pathname === '/' && !parsed.username && !parsed.password && !parsed.search && !parsed.hash,
  'Use a loopback HTTP origin without credentials or a path');
  return parsed.origin;
}

function sessionCookie(headers: Headers): string {
  const pair = headers.getSetCookie().map(value => value.split(';', 1)[0])
    .find(value => /^poputi_session=[\w.-]+$/.test(value));
  check(pair, 'Registration returned no usable session cookie');
  return pair;
}

function checkoutUrl(value: unknown): string {
  check(typeof value === 'string', 'Provider did not return a checkout URL');
  let url: URL;
  try { url = new URL(value); } catch { throw new RunError('Provider returned an invalid checkout URL'); }
  check(url.protocol === 'https:' && !url.username && !url.password && (!url.port || url.port === '443')
    && ['yookassa.ru', 'yoomoney.ru'].some(host => url.hostname === host || url.hostname.endsWith('.' + host)),
  'Provider returned an untrusted checkout URL');
  return url.href;
}

function amountValue(cents: number): string {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

async function storeState(state: RunState, start = false) {
  const json = JSON.stringify(state, null, 2);
  if (start) {
    try { await writeFile(statePath, json, { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new RunError('Setup was already started. Use reconcile; review any incomplete setup before a new run.');
      }
      throw error;
    }
    return;
  }
  const temporary = new URL(`../.private/group-live-${randomUUID()}.tmp`, import.meta.url);
  await writeFile(temporary, json, { flag: 'wx', mode: 0o600 });
  await rename(temporary, statePath);
}

function requester(api: string, origin: string) {
  return async (label: string, path: string, body?: object, cookie?: string) => {
    const response = await fetch(api + '/api' + path, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).catch(() => { throw new RunError(`${label}: HTTP request failed or timed out`); });
    const data = await response.json().catch(() => null);
    const code = data?.error?.code;
    const safeCode = typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? ` ${code}` : '';
    check(response.ok && data && typeof data === 'object', `${label}: HTTP ${response.status}${safeCode}`);
    return { data, headers: response.headers };
  };
}

function assertShares(shares: unknown, participants: Participant[]) {
  check(Array.isArray(shares) && shares.length === participants.length && participants.every(person =>
    shares.some(share => share?.participantId === person.id && share.amountKopecks === person.amountKopecks)),
  'Server shares differ from expected test amounts');
}

async function setup(api: string, origin: string, createPayments: boolean) {
  const request = requester(api, origin);
  await request('API health', '/health');
  await mkdir(new URL('../.private/', import.meta.url), { recursive: true, mode: 0o700 });
  const state: RunState = { startedAt: new Date().toISOString(), api, origin, participants: [] };
  await storeState(state, true);

  const emails = sharesKopecks.map(() => `group-${randomUUID()}@example.test`);
  for (const [index, amountKopecks] of sharesKopecks.entries()) {
    const registered = await request('Register test account', '/auth/register', {
      name: `Участник тестовой поездки ${index + 1}`, email: emails[index], password: randomBytes(24).toString('base64url'),
    });
    const id = registered.data.user?.id;
    check(typeof id === 'string' && idPattern.test(id), 'Registration returned no valid account ID');
    state.participants.push({ id, cookie: sessionCookie(registered.headers), amountKopecks });
    await storeState(state);
  }

  const [owner, anna, ilya] = state.participants;
  const { data: catalogue } = await request('Read test catalogue', '/catalog', undefined, owner.cookie);
  const expectedPrices = { 'shared-transfer': 3000, 'forest-walk': 600, 'river-rafting': 900 };
  check(Array.isArray(catalogue.services) && Object.entries(expectedPrices).every(([id, price]) =>
    catalogue.services.some((service: any) => service.id === id && service.price === price && service.currency === currency)),
  'The configured catalogue does not contain the three expected test services');

  const day = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const plan = `Однодневная поездка в Карелию, выезд из Петрозаводска, дата ${day}, три взрослых. `
    + 'Бюджет до 2 000 рублей на каждого. Всем общий трансфер, двум прогулка с гидом, третьему сплав. '
    + 'Составь программу на один день без отеля, используй услуги каталога, не требуется бронь.';
  const made = await request('Create trip with guide', '/trips', { request: plan }, owner.cookie);
  const tripId = made.data.trip?.id;
  check(typeof tripId === 'string' && idPattern.test(tripId), 'Trip creation returned no valid ID');
  state.tripId = tripId;
  await storeState(state);
  const tripPath = '/trips/' + tripId;
  async function waitForGuide() {
    for (let attempt = 0; attempt < 75; attempt++) {
      const { data } = await request('Read guide status', tripPath, undefined, owner.cookie);
      if (['ready', 'needs_input', 'error', 'canceled'].includes(data.trip?.generationStatus)) return data.trip;
      await sleep(2000);
    }
    throw new RunError('Guide generation timed out');
  }
  let generated = await waitForGuide();
  if (generated.generationStatus === 'needs_input') {
    await request('Clarify trip details', tripPath + '/messages', { text: plan }, owner.cookie);
    generated = await waitForGuide();
  }
  check(generated.generationStatus === 'ready' && generated.itinerary?.length, 'Guide did not return a ready itinerary');

  for (const [index, person] of [anna, ilya].entries()) {
    const { data: invite } = await request('Invite participant', tripPath + '/invitations', { participantEmail: emails[index + 1] }, owner.cookie);
    check(typeof invite.token === 'string', 'Invitation returned no token');
    await request('Join as participant', tripPath + '/members/join', { token: invite.token }, person.cookie);
  }
  const { data: roster } = await request('Check membership', tripPath + '/group', undefined, owner.cookie);
  check(roster.group?.members?.length === 3 && state.participants.every(person =>
    roster.group.members.some((member: any) => member.participantId === person.id)), 'The trip roster is incomplete');

  const { data: priced } = await request('Calculate catalogue quote', tripPath + '/quote', {
    version: roster.group.version,
    selections: [
      { catalogItemId: 'shared-transfer', startsAt: `${day}T08:30:00+03:00`, endsAt: `${day}T11:00:00+03:00`, participantIds: [owner.id, anna.id, ilya.id] },
      { catalogItemId: 'forest-walk', startsAt: `${day}T11:30:00+03:00`, endsAt: `${day}T13:30:00+03:00`, participantIds: [owner.id, anna.id] },
      { catalogItemId: 'river-rafting', startsAt: `${day}T11:30:00+03:00`, endsAt: `${day}T13:30:00+03:00`, participantIds: [ilya.id] },
    ],
  }, owner.cookie);
  const quote = priced.quote;
  check(quote?.totalKopecks === 510000 && quote.currency === currency && Number.isSafeInteger(quote.version), 'Expected a 5,100 RUB catalogue quote');
  assertShares(quote.shares, state.participants);
  for (const person of state.participants) {
    await request('Approve current quote', tripPath + '/group/approve', { version: quote.version }, person.cookie);
  }
  const { data: result } = await request('Freeze order', tripPath + '/orders', { version: quote.version }, owner.cookie);
  const order = result.order;
  check(order?.totalKopecks === 510000 && order.currency === currency && order.version === quote.version
    && typeof order.orderId === 'string' && idPattern.test(order.orderId), 'Server did not return the agreed order');
  assertShares(order.shares, state.participants);
  state.orderId = order.orderId;
  await storeState(state);
  console.log(JSON.stringify({ tripId, orderId: order.orderId, currency, totalKopecks: 510000,
    shares: state.participants.map(({ id, amountKopecks }) => ({ id, amountKopecks })) }));

  if (!createPayments) return;
  for (const person of state.participants) {
    const { data } = await request('Create own test checkout', `/orders/${order.orderId}/payments/me`,
      { confirmTestPayment: true }, person.cookie);
    const payment = data.payment;
    check(data.paymentRequired === true && payment?.test === true && payment.status === 'pending'
      && payment.amount?.currency === currency && payment.amount?.value === amountValue(person.amountKopecks)
      && typeof payment.id === 'string' && idPattern.test(payment.id), 'Server did not return the expected pending test payment');
    const url = checkoutUrl(payment.confirmationUrl);
    check(!state.participants.some(member => member.paymentId === payment.id), 'The provider repeated a payment ID');
    person.paymentId = payment.id;
    await storeState(state);
    console.log(JSON.stringify({ participantId: person.id, paymentId: payment.id, currency,
      amountKopecks: person.amountKopecks, checkoutUrl: url }));
  }
}

async function reconcile(api: string, origin: string) {
  const state = JSON.parse(await readFile(statePath, 'utf8')) as RunState;
  check(state.api === api && state.origin === origin && state.tripId && idPattern.test(state.tripId)
    && state.orderId && idPattern.test(state.orderId) && Array.isArray(state.participants) && state.participants.length === 3,
  'No complete order state for the requested local server; inspect the original setup');
  const request = requester(api, origin);
  const payments = [];
  let paymentSummary: PaymentSummary | undefined;
  for (const [index, person] of state.participants.entries()) {
    check(idPattern.test(person.id) && /^poputi_session=[\w.-]+$/.test(person.cookie)
      && person.amountKopecks === sharesKopecks[index], 'Invalid participant state');
    const { data } = await request('Reconcile own payment', `/orders/${state.orderId}/payments/me`, undefined, person.cookie);
    const payment = data.payment;
    if (payment) {
      check(payment.test === true && payment.amount?.currency === currency
        && payment.amount?.value === amountValue(person.amountKopecks)
        && ((payment.id === null && ['creating', 'unknown'].includes(payment.status) && !person.paymentId)
          || (typeof payment.id === 'string' && idPattern.test(payment.id)
            && (!person.paymentId || person.paymentId === payment.id))), 'Payment cannot be matched with the group share');
    } else {
      check(!person.paymentId, 'Previously recorded payment disappeared');
    }
    const status = payment?.status ?? 'not_created';
    check(['not_created', 'creating', 'unknown', 'pending', 'canceled', 'succeeded'].includes(status), 'Unexpected payment status');
    payments.push({ participantId: person.id, paymentId: payment?.id ?? null, amountKopecks: person.amountKopecks, status });
    paymentSummary = data.paymentSummary;
  }

  const successful = payments.filter(payment => payment.status === 'succeeded');
  const paidKopecks = successful.reduce((total, payment) => total + payment.amountKopecks, 0);
  check(new Set(successful.map(payment => payment.paymentId)).size === successful.length
    && paymentSummary?.paidCount === successful.length && paymentSummary.expectedCount === 3
    && paymentSummary.paidKopecks === paidKopecks && paymentSummary.remainingKopecks === 510000 - paidKopecks
    && paymentSummary.readyForBooking === (successful.length === 3), 'Returned order summary does not match the observed payments');
  const report = { checkedAt: new Date().toISOString(), tripId: state.tripId, orderId: state.orderId,
    mode: 'test', currency, payments, paymentSummary };
  await mkdir(new URL('../docs/verification/', import.meta.url), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    'create-test-payments': { type: 'boolean', default: false }, api: { type: 'string' },
    origin: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: tsx scripts/e2e-group-live.ts setup [--create-test-payments] | reconcile');
    return;
  }
  const [phase] = positionals;
  check(positionals.length === 1 && (phase === 'setup' || phase === 'reconcile'), 'Specify setup or reconcile');
  check(phase === 'setup' || !values['create-test-payments'], '--create-test-payments is only valid for setup');
  const api = loopbackOrigin(values.api ?? apiDefault);
  const origin = loopbackOrigin(values.origin ?? process.env.WEB_ORIGIN ?? originDefault);
  if (phase === 'setup') await setup(api, origin, values['create-test-payments']);
  else await reconcile(api, origin);
}

main().catch(error => {
  console.error(error instanceof RunError ? error.message : 'Group live check failed. Review local state and server logs.');
  process.exitCode = 1;
});
