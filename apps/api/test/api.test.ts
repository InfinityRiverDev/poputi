import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {Db} from 'mongodb';
import {createApp} from '../src/app.js';
import {hashPassword,verifyPassword} from '../src/security.js';

// Deterministic DB adapter for API/security tests, not evidence of live MongoDB integration.
class Collection{
 docs:any[]=[];
 async createIndex(){return 'test-index'}
 matches(doc:any,q:any){return Object.entries(q).every(([k,v]:[string,any])=>{if(k==='$or')return v.some((clause:any)=>this.matches(doc,clause));const actual=k.split('.').reduce((a:any,p:string)=>a?.[p],doc);if(v&&typeof v==='object'){if('$exists'in v)return (actual!==undefined)===v.$exists;if('$gt'in v)return actual>v.$gt;if('$in'in v)return v.$in.some((x:any)=>x===actual||(x===null&&actual===undefined));if('$nin'in v)return !v.$nin.includes(actual)}return actual===v})}
 async insertOne(doc:any){if(this.docs.some(x=>x._id===doc._id||(doc.email&&x.email===doc.email&&x.agencyId===doc.agencyId)))throw Object.assign(new Error('duplicate'),{code:11000});this.docs.push(structuredClone(doc));return {insertedId:doc._id}}
 async findOne(q:any){return structuredClone(this.docs.find(d=>this.matches(d,q))??null)}
 find(q:any){let docs=this.docs.filter(d=>this.matches(d,q));const cursor={sort:(_q:any)=>cursor,limit:(n:number)=>{docs=docs.slice(0,n);return cursor},toArray:async()=>structuredClone(docs)};return cursor}
 update(doc:any,change:any){for(const [key,value]of Object.entries(change.$set??{})){const path=key.split('.');let target=doc;for(const part of path.slice(0,-1))target=target[part]??=( {});target[path.at(-1)!]=structuredClone(value)}for(const [k,v]of Object.entries(change.$inc??{}))doc[k]=(doc[k]??0)+(v as number);for(const k of Object.keys(change.$unset??{})){const path=k.split('.');const parent=path.slice(0,-1).reduce((a:any,p:string)=>a?.[p],doc);if(parent)delete parent[path.at(-1)!]}}
 async updateOne(q:any,c:any,options:any={}){let doc=this.docs.find(d=>this.matches(d,q));if(!doc&&options.upsert){doc={...q,...c.$setOnInsert};this.docs.push(doc)}if(!doc)return {modifiedCount:0};this.update(doc,c);return {modifiedCount:1}}
 async updateMany(q:any,c:any){let count=0;for(const doc of this.docs.filter(d=>this.matches(d,q))){this.update(doc,c);count++}return {modifiedCount:count}}
 async findOneAndUpdate(q:any,c:any){const doc=this.docs.find(d=>this.matches(d,q));if(!doc)return null;this.update(doc,c);return structuredClone(doc)}
 async deleteOne(q:any){const i=this.docs.findIndex(d=>this.matches(d,q));if(i>=0)this.docs.splice(i,1);return {deletedCount:i<0?0:1}}
}
class MemoryDb{cols=new Map<string,Collection>();collection(name:string){let c=this.cols.get(name);if(!c){c=new Collection();this.cols.set(name,c)}return c}async command(){return {ok:1}}}
const origin='http://127.0.0.1:4180';
const headers={origin,'content-type':'application/json'};
async function setup(generate?:any){const db=new MemoryDb();const app=await createApp({db:db as unknown as Db,origin,agencyId:'test-agency',generate:generate??(async()=>{throw new Error('test generator disabled')})});await app.ready();return {app,db}}
async function register(app:any,email:string){const result=await app.inject({method:'POST',url:'/api/auth/register',headers,payload:{name:'Тестовый пользователь',email,password:'Long-test-password-123'}});assert.equal(result.statusCode,200,result.body);return {cookie:result.cookies[0].name+'='+result.cookies[0].value,user:result.json().user,response:result}}

test('salted scrypt hashes verify without storing plaintext',async()=>{const a=await hashPassword('correct-password'),b=await hashPassword('correct-password');assert.notEqual(a,b);assert(!a.includes('correct-password'));assert(await verifyPassword('correct-password',a));assert.equal(await verifyPassword('wrong-password',a),false)});
test('real session lifecycle, public fields and revoked logout',async()=>{const {app,db}=await setup();try{assert.deepEqual((await app.inject('/api/auth/me')).json(),{user:null});const {cookie,user,response}=await register(app,'one@example.test');assert(response.headers['set-cookie']?.includes('HttpOnly'));assert(response.headers['set-cookie']?.includes('SameSite=Lax'));assert.equal(user.passwordHash,undefined);assert.equal((await app.inject({url:'/api/auth/me',headers:{cookie}})).json().user.id,user.id);const session=db.collection('sessions').docs[0];assert.equal(session.token,undefined);assert.equal(session.tokenHash.length,64);const out=await app.inject({method:'POST',url:'/api/auth/logout',headers:{...headers,cookie},payload:{}});assert.equal(out.statusCode,200);assert.deepEqual((await app.inject({url:'/api/auth/me',headers:{cookie}})).json(),{user:null})}finally{await app.close()}});
test('mutations reject foreign/missing Origin, non-JSON and unsafe fields',async()=>{const {app,db}=await setup();try{for(const supplied of [undefined,'https://evil.example']){const res=await app.inject({method:'POST',url:'/api/auth/register',headers:{'content-type':'application/json',...(supplied?{origin:supplied}:{})},payload:{name:'Person',email:'x@example.test',password:'longpassword123'}});assert.equal(res.statusCode,403)}assert.equal(db.collection('users').docs.length,0);const wrong=await app.inject({method:'POST',url:'/api/auth/login',headers:{origin,'content-type':'text/plain'},payload:'hello'});assert.equal(wrong.statusCode,415);const injection=await app.inject({method:'POST',url:'/api/auth/login',headers,payload:{email:{$ne:null},password:'test'}});assert.equal(injection.statusCode,400)}finally{await app.close()}});
test('owner and agency isolation, quote protected, approval uses current version',async()=>{const {app,db}=await setup();try{const a=await register(app,'a@example.test'),b=await register(app,'b@example.test');const id=randomUUID();await db.collection('trips').insertOne({_id:id,userId:a.user.id,agencyId:'test-agency',title:'Trip',stage:'ready',version:2,generationStatus:'ready',messages:[],total:5100,amount:1600});const foreign=await app.inject({url:'/api/trips/'+id,headers:{cookie:b.cookie}});assert.equal(foreign.statusCode,404);const patch=await app.inject({method:'PATCH',url:'/api/trips/'+id,headers:{...headers,cookie:a.cookie},payload:{total:1}});assert.equal(patch.statusCode,400);const stale=await app.inject({method:'POST',url:`/api/trips/${id}/approve`,headers:{...headers,cookie:a.cookie},payload:{version:1}});assert.equal(stale.statusCode,409);const valid=await app.inject({method:'POST',url:`/api/trips/${id}/approve`,headers:{...headers,cookie:a.cookie},payload:{version:2}});assert.equal(valid.statusCode,200);assert.equal(valid.json().trip.approvedVersion,2);await db.collection('users').updateOne({_id:a.user.id},{$set:{agencyId:'other-agency'}});assert.equal((await app.inject({url:'/api/trips/'+id,headers:{cookie:a.cookie}})).statusCode,401)}finally{await app.close()}});
test('generation persists actual generator result; errors are sanitized',async()=>{let fail=false;const {app}=await setup(async()=>{if(fail)throw new Error('SECRET-that-must-not-leak');return {reply:'Готово',plan:{title:'Казань',destination:'Казань',date:'21 июня',people:2,total:6400,amount:3200,itinerary:[{day:1,title:'Прогулка',description:'Пешком по городу'}],pricingNote:'Оценка без бронирования'}}});try{const a=await register(app,'generation@example.test');const made=await app.inject({method:'POST',url:'/api/trips',headers:{...headers,cookie:a.cookie},payload:{request:'Хочу в Казань на двоих'}});assert.equal(made.statusCode,200);const id=made.json().trip.id;for(let i=0;i<20;i++){const t=(await app.inject({url:'/api/trips/'+id,headers:{cookie:a.cookie}})).json().trip;if(t.generationStatus==='ready'){assert.equal(t.total,6400);assert.equal(t.quoteStatus,'estimate');assert(t.pricingNote.includes('не подтверждённая'));break}await new Promise(r=>setImmediate(r));if(i===19)assert.fail('Generation did not complete')}fail=true;await app.inject({method:'POST',url:`/api/trips/${id}/messages`,headers:{...headers,cookie:a.cookie},payload:{text:'Измени бюджет'}});await new Promise(r=>setImmediate(r));const result=(await app.inject({url:'/api/trips/'+id,headers:{cookie:a.cookie}})).json().trip;assert.equal(result.generationStatus,'error');assert(!JSON.stringify(result).includes('SECRET-that-must-not-leak'));assert.equal(result.approvedVersion,null)}finally{await app.close()}});
test('payment intent alone preserves approved version and never mutates financial state',async()=>{const {app,db}=await setup(async()=>({reply:'Можно перейти к проверенной оплате',action:'request_payment'}));try{const a=await register(app,'intent@example.test'),id=randomUUID();await db.collection('trips').insertOne({_id:id,userId:a.user.id,agencyId:'test-agency',request:'Казань',title:'Казань',stage:'agreed',version:4,approvedVersion:4,generationStatus:'ready',progress:100,messages:[],itinerary:[{day:1,title:'Город',description:'Пешая прогулка'}],total:6400,amount:3200,payment:null});const response=await app.inject({method:'POST',url:`/api/trips/${id}/messages`,headers:{...headers,cookie:a.cookie},payload:{text:'Хочу оплатить'}});assert.equal(response.statusCode,200);await new Promise(r=>setImmediate(r));const t=(await app.inject({url:'/api/trips/'+id,headers:{cookie:a.cookie}})).json().trip;assert.equal(t.agentAction,'request_payment');assert.equal(t.version,4);assert.equal(t.approvedVersion,4);assert.equal(t.stage,'agreed');assert.equal(t.payment,null)}finally{await app.close()}});
test('late generation cannot overwrite canceled trip; paid program rejects mutations',async()=>{let finish!:(value:any)=>void;const pending=new Promise(resolve=>{finish=resolve});const {app,db}=await setup(async()=>pending);try{const a=await register(app,'race@example.test'),created=await app.inject({method:'POST',url:'/api/trips',headers:{...headers,cookie:a.cookie},payload:{request:'Поехать на выходные'}}),id=created.json().trip.id;assert.equal((await app.inject({method:'POST',url:`/api/trips/${id}/approve`,headers:{...headers,cookie:a.cookie},payload:{version:1}})).statusCode,409);assert.equal((await app.inject({method:'PATCH',url:'/api/trips/'+id,headers:{...headers,cookie:a.cookie},payload:{stage:'canceled'}})).statusCode,200);finish({reply:'Поздний ответ',plan:{title:'Поздняя программа',destination:'Горы',date:'Завтра',people:1,total:1000,amount:1000,itinerary:[],pricingNote:'Оценка'}});await new Promise(r=>setImmediate(r));const canceled=(await app.inject({url:'/api/trips/'+id,headers:{cookie:a.cookie}})).json().trip;assert.equal(canceled.stage,'canceled');await db.collection('trips').updateOne({_id:id},{$set:{stage:'paid'}});for(const payload of [{date:'Другие даты'},{request:'Новая поездка'},{stage:'canceled'}])assert.equal((await app.inject({method:'PATCH',url:'/api/trips/'+id,headers:{...headers,cookie:a.cookie},payload})).statusCode,409)}finally{finish({reply:'Завершено'});await app.close()}});
test('same email can exist in separate agencies but sessions cannot cross instances',async()=>{const db=new MemoryDb(),a=await createApp({db:db as unknown as Db,origin,agencyId:'tenant-a'}),b=await createApp({db:db as unknown as Db,origin,agencyId:'tenant-b'});try{await Promise.all([a.ready(),b.ready()]);const first=await register(a,'tenant@example.test'),second=await register(b,'tenant@example.test');assert.notEqual(first.user.id,second.user.id);assert.deepEqual((await b.inject({url:'/api/auth/me',headers:{cookie:first.cookie}})).json(),{user:null});assert.equal((await b.inject({url:'/api/trips',headers:{cookie:first.cookie}})).statusCode,401);assert.equal((await b.inject({method:'POST',url:'/api/auth/logout',headers:{...headers,cookie:first.cookie},payload:{}})).statusCode,200);assert.equal((await a.inject({url:'/api/auth/me',headers:{cookie:first.cookie}})).json().user.id,first.user.id)}finally{await a.close();await b.close()}});
test('pending payment locks regeneration and cancellation including CAS acquisition race',async()=>{const {app,db}=await setup();try{const a=await register(app,'lock@example.test'),id=randomUUID(),collection=db.collection('trips');await collection.insertOne({_id:id,userId:a.user.id,agencyId:'test-agency',title:'Locked',request:'Исходная поездка',stage:'agreed',version:2,approvedVersion:2,generationStatus:'ready',messages:[],paymentLock:{version:2,recordId:'payment-1'},payment:{status:'pending'}});for(const payload of [{title:'Новое название'},{date:'Завтра'},{request:'Изменённая программа'},{stage:'canceled'}])assert.equal((await app.inject({method:'PATCH',url:'/api/trips/'+id,headers:{...headers,cookie:a.cookie},payload})).statusCode,409);await collection.updateOne({_id:id},{$set:{paymentLock:null,payment:null}});await collection.updateOne({_id:id},{$set:{stage:'ready',approvedVersion:null}});const original=collection.findOneAndUpdate.bind(collection);collection.findOneAndUpdate=async(q:any,c:any)=>{await collection.updateOne({_id:id},{$set:{paymentLock:{version:2,recordId:'acquired-concurrently'}}});return original(q,c)};assert.equal((await app.inject({method:'PATCH',url:'/api/trips/'+id,headers:{...headers,cookie:a.cookie},payload:{stage:'canceled'}})).statusCode,409);assert.equal((await collection.findOne({_id:id})).stage,'ready');await collection.updateOne({_id:id},{$set:{paymentLock:null}});const approval=await app.inject({method:'POST',url:'/api/trips/'+id+'/approve',headers:{...headers,cookie:a.cookie},payload:{version:2}});assert.equal(approval.statusCode,409);assert.equal((await collection.findOne({_id:id})).approvedVersion,null)}finally{await app.close()}});


test('copy keeps an independent approval and no inherited payment or generation context', async () => {
  let finish!: (value: { reply: string; action: 'request_payment' }) => void;
  const response = new Promise<{ reply: string; action: 'request_payment' }>(resolve => { finish = resolve; });
  const { app, db } = await setup(async () => response);
  try {
    const { user, cookie } = await register(app, 'copy@example.test');
    const id = randomUUID();
    const trips = db.collection('trips');
    const payment = { status: 'pending', confirmationUrl: 'https://example.test/test-payment' };
    const paymentLock = { recordId: 'original-payment', version: 4 };
    await trips.insertOne({
      _id: id, userId: user.id, agencyId: 'test-agency',
      title: 'Казань', request: 'Поездка в Казань', stage: 'agreed',
      version: 4, approvedVersion: 4, generationStatus: 'ready',
      itinerary: [{ day: 1, title: 'Прогулка', description: 'Город' }],
      payment, paymentLock, quoteStatus: 'confirmed', agentAction: 'request_payment',
      generationBaseStage: 'agreed', generationBaseApprovedVersion: 4,
      generationBaseVersion: 4, generationBasePayment: payment,
    });

    const copied = await app.inject({
      method: 'POST', url: '/api/trips/' + id + '/copy', headers: { ...headers, cookie }, payload: {},
    });
    assert.equal(copied.statusCode, 200, copied.body);
    const copyId = copied.json().trip.id;
    assert.notEqual(copyId, id);
    const pending = await trips.findOne({ _id: copyId });
    assert.ok(pending);
    assert.deepEqual(Object.keys(pending).filter(key => key.startsWith('generationBase')), []);
    assert.equal(pending.paymentLock, null);
    assert.equal(pending.agentAction, 'none');

    finish({ reply: 'Можно перейти к оплате', action: 'request_payment' });
    await new Promise(resolve => setImmediate(resolve));
    const copy = (await app.inject({ url: '/api/trips/' + copyId, headers: { cookie } })).json().trip;
    assert.equal(copy.agentAction, 'request_payment');
    assert.equal(copy.version, 1);
    assert.notEqual(copy.stage, 'agreed');
    assert.equal(copy.approvedVersion, null);
    assert.equal(copy.payment, null);
    assert.equal(copy.quoteStatus, 'estimate');
    const source = await trips.findOne({ _id: id });
    assert.equal(source.approvedVersion, 4);
    assert.deepEqual(source.payment, payment);
    assert.deepEqual(source.paymentLock, paymentLock);
  } finally {
    finish({ reply: 'Завершено', action: 'request_payment' });
    await app.close();
  }
});

test('restart marks interrupted generations for one agency while preserving payments', async () => {
  const db = new MemoryDb();
  const trips = db.collection('trips');
  const payment = { status: 'unknown' };
  const paymentLock = { recordId: 'uncertain-payment', version: 4 };
  const trip = {
    _id: randomUUID(), agencyId: 'test-agency', stage: 'agreed',
    version: 4, approvedVersion: 4, generationStatus: 'running',
    generationToken: 'stale', generationBaseApprovedVersion: 4, payment, paymentLock,
  };
  const other = { ...trip, _id: randomUUID(), agencyId: 'other-agency' };
  await trips.insertOne(trip);
  await trips.insertOne(other);
  const app = await createApp({ db: db as unknown as Db, origin, agencyId: 'test-agency' });
  try {
    const recovered = await trips.findOne({ _id: trip._id });
    assert.equal(recovered.generationStatus, 'error');
    assert.equal(recovered.generationToken, undefined);
    assert.equal(recovered.generationBaseApprovedVersion, undefined);
    assert.equal(recovered.stage, 'agreed');
    assert.equal(recovered.approvedVersion, 4);
    assert.deepEqual(recovered.payment, payment);
    assert.deepEqual(recovered.paymentLock, paymentLock);
    assert.deepEqual(await trips.findOne({ _id: other._id }), other);
  } finally {
    await app.close();
  }
});


test('health and Swagger expose the current local API contract', async () => {
  const { app } = await setup();
  try {
    const health = await app.inject('/api/health');
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.json(), { ok: true });

    const schema = await app.inject('/docs/json');
    assert.equal(schema.statusCode, 200);
    const spec = schema.json();
    assert.equal(spec.components.securitySchemes.session.name, 'poputi_session');
    assert.ok(spec.paths['/api/auth/me']?.get);
    assert.ok(spec.paths['/api/trips/{id}/copy']?.post);
    assert.equal((await app.inject('/docs/')).statusCode, 200);
  } finally {
    await app.close();
  }
});


test('catalog and guide context belong to the configured agency', { timeout: 5000 }, async () => {
  const db = new MemoryDb();
  const firstServices = [{ id: 'walk', title: 'Прогулка', price: 600, currency: 'RUB' }];
  const secondServices = [{ id: 'boat', title: 'Лодка', price: 900, currency: 'RUB' }];
  await db.collection('catalogs').insertOne({
    _id: 'tenant-a', version: 1, services: firstServices, kind: 'merchant-supplied-test-catalog',
  });
  await db.collection('catalogs').insertOne({
    _id: 'tenant-b', version: 2, services: secondServices, kind: 'merchant-supplied-test-catalog',
  });

  let observedContext: unknown;
  const a = await createApp({ db: db as unknown as Db, origin, agencyId: 'tenant-a' });
  const b = await createApp({
    db: db as unknown as Db, origin, agencyId: 'tenant-b',
    generate: async (_request, _history, context) => {
      observedContext = context;
      return { reply: 'Уточните даты' };
    },
  });
  try {
    await Promise.all([a.ready(), b.ready()]);
    const one = await register(a, 'catalog@example.test');
    const two = await register(b, 'catalog@example.test');
    assert.equal((await b.inject({ url: '/api/catalog', headers: { cookie: one.cookie } })).statusCode, 401);

    const listA = await a.inject({ url: '/api/catalog', headers: { cookie: one.cookie } });
    const listB = await b.inject({ url: '/api/catalog', headers: { cookie: two.cookie } });
    assert.equal(listA.statusCode, 200);
    assert.equal(listB.statusCode, 200);
    assert.deepEqual(listA.json(), { services: firstServices, version: 1, kind: 'merchant-supplied-test-catalog' });
    assert.deepEqual(listB.json(), { services: secondServices, version: 2, kind: 'merchant-supplied-test-catalog' });

    const creation = await b.inject({
      method: 'POST', url: '/api/trips', headers: { ...headers, cookie: two.cookie },
      payload: { request: 'Поездка на выходные' },
    });
    assert.equal(creation.statusCode, 200, creation.body);
    await new Promise(resolve => setImmediate(resolve));
    const context = observedContext as { catalog?: unknown };
    assert.ok(context);
    assert.deepEqual(context.catalog, { services: secondServices, kind: 'merchant-supplied-test-catalog' });
  } finally {
    await a.close();
    await b.close();
  }
});


test('quote is priced from the configured catalogue and invalidates the previous approval', async () => {
  const { app, db } = await setup();
  try {
    const { user, cookie } = await register(app, 'quote@example.test');
    const tripId = randomUUID();
    await db.collection('trips').insertOne({
      _id: tripId, userId: user.id, agencyId: 'test-agency',
      title: 'Казань', version: 3, approvedVersion: 3, stage: 'agreed',
      generationStatus: 'ready', quoteStatus: 'estimate', total: 9999,
    });
    await db.collection('catalogs').insertOne({
      _id: 'test-agency', agencyId: 'test-agency',
      services: [{ id: 'walk', price: 0.29, currency: 'RUB' }],
    });
    const selections = [{
      catalogItemId: 'walk', startsAt: '2027-01-03T10:00:00+03:00',
      endsAt: '2027-01-03T11:00:00+03:00', participantIds: [user.id],
    }];
    const quote = (payload: Record<string, unknown>) => app.inject({
      method: 'POST', url: '/api/trips/' + tripId + '/quote', headers: { ...headers, cookie }, payload,
    });
    assert.equal((await quote({ version: 3, selections, totalKopecks: 1 })).statusCode, 400);
    assert.equal((await quote({ version: 3, selections: [{ ...selections[0], catalogItemId: 'foreign-item' }] })).statusCode, 400);
    assert.equal((await quote({ version: 3, selections: [{ ...selections[0], participantIds: [randomUUID()] }] })).statusCode, 400);
    const success = await quote({ version: 3, selections });
    assert.equal(success.statusCode, 200, success.body);
    const priced = success.json();
    assert.equal(priced.quote.version, 4);
    assert.equal(priced.trip.approvedVersion, null);
    assert.equal(priced.trip.total, 0.29);
    assert.equal(priced.trip.quoteStatus, 'catalog');
    assert.equal(priced.quote.totalKopecks, 29);
    assert.deepEqual(priced.quote.shares, [{ participantId: user.id, amountKopecks: 29 }]);
    assert.equal((await quote({ version: 3, selections })).statusCode, 409);
  } finally {
    await app.close();
  }
});

test('targeted invitations, real members and the group quote stay within one trip', async () => {
  const { app, db } = await setup();
  try {
    const owner = await register(app, 'owner-group@example.test');
    const second = await register(app, 'second-group@example.test');
    const outsider = await register(app, 'outsider-group@example.test');
    const tripId = randomUUID();
    await db.collection('trips').insertOne({
      _id: tripId, userId: owner.user.id, agencyId: 'test-agency',
      title: 'Карелия', version: 1, stage: 'ready', generationStatus: 'ready',
      itinerary: [{ day: 1, title: 'Маршрут', description: 'Карелия' }],
    });
    await db.collection('catalogs').insertOne({
      _id: 'test-agency', agencyId: 'test-agency',
      services: [
        { id: 'transfer', price: 3000, pricing: 'per_group', currency: 'RUB' },
        { id: 'trail', price: 600, pricing: 'per_person', currency: 'RUB' },
        { id: 'raft', price: 900, pricing: 'per_person', currency: 'RUB' },
      ],
    });
    const post = (who: { cookie: string }, suffix: string, payload: Record<string, unknown>) => app.inject({
      method: 'POST', url: '/api/trips/' + tripId + suffix, headers: { ...headers, cookie: who.cookie }, payload,
    });
    const invite = await post(owner, '/invitations', { participantEmail: second.user.email });
    assert.equal(invite.statusCode, 200, invite.body);
    const firstToken = invite.json().token;
    assert.equal((await post(outsider, '/members/join', { token: firstToken })).statusCode, 404);
    assert.equal((await post(second, '/members/join', { token: firstToken })).statusCode, 200);
    assert.equal((await post(second, '/members/join', { token: firstToken })).statusCode, 404);

    const nextInvite = await post(owner, '/invitations', { participantEmail: 'third-group@example.test' });
    const third = await register(app, 'third-group@example.test');
    assert.equal(nextInvite.statusCode, 200, nextInvite.body);
    assert.equal((await post(third, '/members/join', { token: nextInvite.json().token })).statusCode, 200);
    const group = await app.inject({ url: '/api/trips/' + tripId + '/group', headers: { cookie: third.cookie } });
    assert.equal(group.statusCode, 200, group.body);
    assert.deepEqual(new Set(group.json().group.participantIds), new Set([owner.user.id, second.user.id, third.user.id]));
    assert.equal((await app.inject({ url: '/api/trips/' + tripId + '/group', headers: { cookie: outsider.cookie } })).statusCode, 404);
    await db.collection('trips').updateOne({ _id: tripId }, { $set: {
      messages: [{ role: 'user', text: 'Диалог владельца' }],
      payment: { confirmationUrl: 'https://example.test/owner-only' },
    } });
    const details = await app.inject({ url: '/api/trips/' + tripId, headers: { cookie: second.cookie } });
    assert.equal(details.statusCode, 200);
    const memberTrip = details.json().trip;
    assert.equal(memberTrip.title, 'Карелия');
    assert.equal(memberTrip.canEdit, false);
    assert.deepEqual(memberTrip.itinerary, [{ day: 1, title: 'Маршрут', description: 'Карелия' }]);
    assert.deepEqual(memberTrip.messages, []);
    assert.equal(memberTrip.payment, undefined);
    const list = await app.inject({ url: '/api/trips', headers: { cookie: second.cookie } });
    assert.equal(list.statusCode, 200);
    assert.deepEqual(list.json().trips.map((trip: { id: string }) => trip.id), [tripId]);
    assert.equal((await app.inject({ url: '/api/trips/' + tripId, headers: { cookie: outsider.cookie } })).statusCode, 404);
    assert.equal((await app.inject({
      method: 'PATCH', url: '/api/trips/' + tripId, headers: { ...headers, cookie: second.cookie },
      payload: { title: 'Нельзя менять чужую поездку' },
    })).statusCode, 404);

    const priced = await post(owner, '/quote', { version: group.json().group.version, selections: [
      { catalogItemId: 'transfer', startsAt: '2027-01-03T09:00:00+03:00', endsAt: '2027-01-03T10:00:00+03:00',
        participantIds: [owner.user.id, second.user.id, third.user.id] },
      { catalogItemId: 'trail', startsAt: '2027-01-03T11:00:00+03:00', endsAt: '2027-01-03T12:00:00+03:00',
        participantIds: [owner.user.id, second.user.id] },
      { catalogItemId: 'raft', startsAt: '2027-01-03T11:00:00+03:00', endsAt: '2027-01-03T12:00:00+03:00',
        participantIds: [third.user.id] },
    ] });
    assert.equal(priced.statusCode, 200, priced.body);
    const { version, totalKopecks, shares } = priced.json().quote;
    assert.equal(totalKopecks, 510000);
    assert.deepEqual(Object.fromEntries(shares.map((share: { participantId: string; amountKopecks: number }) =>
      [share.participantId, share.amountKopecks])), {
      [owner.user.id]: 160000, [second.user.id]: 160000, [third.user.id]: 190000,
    });
    const groupDetails = await app.inject({ url: '/api/trips/' + tripId + '/group', headers: { cookie: second.cookie } });
    assert.equal(groupDetails.statusCode, 200);
    assert.equal(groupDetails.json().group.currentUserId, second.user.id);
    assert.equal(groupDetails.json().group.quote.version, version);
    assert.deepEqual(groupDetails.json().group.approvals, []);
    assert.equal((await post(owner, '/approve', { version })).statusCode, 409);

    await db.collection('trips').updateOne({ _id: tripId }, { $set: { groupPaymentLock: { status: 'pending' } } });
    assert.equal((await app.inject({
      method: 'PATCH', url: '/api/trips/' + tripId, headers: { ...headers, cookie: owner.cookie },
      payload: { title: 'Новый маршрут' },
    })).statusCode, 409);
    assert.equal((await post(owner, '/quote', { version, selections: [
      { catalogItemId: 'trail', startsAt: '2027-01-03T11:00:00+03:00', endsAt: '2027-01-03T12:00:00+03:00',
        participantIds: [owner.user.id] },
    ] })).statusCode, 409);
  } finally {
    await app.close();
  }
});
