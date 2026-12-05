import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import type { ApiContext } from '../src/app.js';
import { ApiError } from '../src/app.js';
import { z } from 'zod';
import { registerPaymentRoutes, paymentCents, validatedConfirmationUrl, type PaymentClient } from '../src/payments.js';

const val=(d:any,key:string)=>key.split('.').reduce((x,k)=>x?.[k],d);
class Collection {
  docs:any[]=[];
  indexes:any[]=[];
  async createIndex(key:any,options:any){this.indexes.push({key,options});return 'test-index'}
  matches(d:any,q:any):boolean{return Object.entries(q).every(([k,v]:[string,any])=>{const actual=val(d,k);if(v&&typeof v==='object'&&!Array.isArray(v)){if('$in'in v)return v.$in.some((x:any)=>x===actual||(x===null&&actual===undefined));if('$ne'in v)return actual!==v.$ne;}return actual===v})}
  async findOne(q:any){return structuredClone(this.docs.find(x=>this.matches(x,q))??null)}
  async insertOne(d:any){if(this.docs.some(x=>x._id===d._id))throw Object.assign(new Error('duplicate'),{code:11000});this.docs.push(structuredClone(d));return {insertedId:d._id}}
  change(d:any,c:any){for(const[k,v]of Object.entries(c.$set??{}))d[k]=structuredClone(v)}
  async updateOne(q:any,c:any){const d=this.docs.find(x=>this.matches(x,q));if(!d)return {modifiedCount:0};this.change(d,c);return {modifiedCount:1}}
  async findOneAndUpdate(q:any,c:any){const d=this.docs.find(x=>this.matches(x,q));if(!d)return null;this.change(d,c);return structuredClone(d)}
}
class MemoryDb { cols=new Map<string,Collection>();collection(name:string){let c=this.cols.get(name);if(!c){c=new Collection();this.cols.set(name,c)}return c} }
const providerId='32a6175b-000f-5001-8000-1c3fc1d4b040';
const url=`https://yoomoney.ru/checkout/payments/v2/contract?orderId=${providerId}`;
async function setup(options:{mode?:string;failCreate?:boolean;provider?:any;trip?:any}={}) {
  const app=Fastify({ajv:{customOptions:{removeAdditional:false}}});
  const attachErrors=(server:typeof app)=>server.setErrorHandler((e,_req,reply)=>reply.code(e instanceof ApiError?e.status:(e as any).validation||e instanceof z.ZodError?400:500).send({error:{code:e instanceof ApiError?e.code:'VALIDATION_ERROR',message:e instanceof ApiError?e.message:'Invalid request'}}));
  attachErrors(app);
  const db=new MemoryDb(),id=randomUUID();
  const users:any={a:{_id:'owner',agencyId:'agency-a',email:'buyer@example.test'},b:{_id:'other',agencyId:'agency-a',email:'other@example.test'},c:{_id:'third',agencyId:'agency-b',email:'third@example.test'}};
  await db.collection('trips').insertOne({_id:id,userId:'owner',agencyId:'agency-a',title:'Server trip',stage:'agreed',approvedVersion:2,version:2,generationStatus:'ready',total:10,...options.trip});
  for(const agencyId of ['agency-a','agency-b'])await db.collection('agencies').insertOne({_id:agencyId,paymentsMode:'test',shopId:'shop-'+agencyId,mcpTokenEnv:agencyId==='agency-a'?'YOOKASSA_MCP_TOKEN':'YOOKASSA_MCP_TOKEN_B',mcpEndpoint:'https://mcp.yookassa.ru/hackathon'});
  let calls=0,readCalls=0;
  const captures:any[]=[];
  let provider:any=options.provider??{id:providerId,status:'pending',amount:{value:'10.00',currency:'RUB'},confirmation_url:url};
  const client:PaymentClient={createPayment:async args=>{calls++;captures.push(args);await new Promise(resolve=>setTimeout(resolve,10));if(options.failCreate)throw new Error('SECRET-token-uri');return {data:provider}},getPayment:async()=>{readCalls++;return {data:provider}},getReceipts:async()=>({data:{items:[{id:'receipt-own',payment_id:providerId,type:'payment',status:'succeeded',customer:{email:'must-not-leak@example.test'}},{id:'receipt-foreign',payment_id:'foreign',type:'payment',status:'succeeded'}]}}),close:async()=>{}};
  const selected:any[]=[];
  async function requireUser(req:any){const user=users[req.headers['x-user']??'a'];if(!user)throw new ApiError(401,'AUTH_REQUIRED','Login');return user}
  const context:ApiContext={db:db as any,requireUser,scope:async(req:any,id?:string)=>{const u=await requireUser(req);return {agencyId:u.agencyId,userId:u._id,...(id?{_id:id}:{})}},findTrip:async(req:any,tripId:string)=>{const u=await requireUser(req);const t=await db.collection('trips').findOne({_id:tripId,userId:u._id,agencyId:u.agencyId});if(!t)throw new ApiError(404,'NOT_FOUND','Missing');return t},publicTrip:t=>({id:t._id,stage:t.stage,version:t.version,payment:t.payment}),mutationSchema:body=>body?{body:z.toJSONSchema(body,{target:'draft-7'})}: {}};
  const paymentOptions={env:{PAYMENTS_MODE:options.mode??'test',YOOKASSA_MCP_TOKEN:'SECRET-A',YOOKASSA_MCP_TOKEN_B:'SECRET-B'},clientFactory:(config:any)=>{selected.push(config);return client}};
  await registerPaymentRoutes(app,context,paymentOptions);
  await app.ready();
  const create=(payload:any={version:2,confirmTestPayment:true},user='a')=>app.inject({method:'POST',url:`/api/trips/${id}/payments`,headers:{'x-user':user},payload});
  const current=(user='a')=>app.inject({url:`/api/trips/${id}/payments/current`,headers:{'x-user':user}});
  const restart=async()=>{await app.close();const next=Fastify({ajv:{customOptions:{removeAdditional:false}}});attachErrors(next);await registerPaymentRoutes(next,context,paymentOptions);await next.ready();return next};
  return {app,db,id,create,current,captures,selected,restart,get calls(){return calls},get readCalls(){return readCalls},setProvider:(value:any)=>{provider=value}};
}

test('exact cents and provider URL validation reject rounding, bad protocols and lookalike hosts',()=>{
  assert.equal(paymentCents(10.01),1001);assert.equal(paymentCents('0.10'),10);
  for(const v of [0,-1,1.001,Infinity,NaN,'1e3',{},'10.000'])assert.throws(()=>paymentCents(v));
  assert.equal(validatedConfirmationUrl(url),url);
  for(const u of ['http://yoomoney.ru/pay','https://yoomoney.ru.evil.test/pay','https://evilyookassa.ru/pay','https://user:password@yoomoney.ru/pay','https://yoomoney.ru:444/pay','javascript:alert(1)'])assert.throws(()=>validatedConfirmationUrl(u));
});
test('concurrent creation makes only one MCP call; reload reuses persisted payment and server total',async()=>{
  const f=await setup();try{
    const results=await Promise.all([f.create(),f.create()]);assert.equal(results.filter(r=>r.statusCode===200).length,1,results.map(r=>r.body).join('\n'));assert.equal(f.calls,1);
    const again=await f.create();assert.equal(again.statusCode,200,again.body);assert.equal(f.calls,1);assert.equal(again.json().payment.id,providerId);
    assert.equal(f.captures[0].amount.value,'10.00');assert.equal(f.captures[0].receipt.items[0].amount.value,'10.00');assert.equal(f.captures[0].receipt.customer.email,'buyer@example.test');assert.equal(f.captures[0].payment_method_id,undefined);
    assert(!again.body.includes('SECRET-A'));assert(!again.body.includes('shop-agency'));assert(f.db.collection('payments').indexes.some(x=>x.options.unique));
  }finally{await f.app.close()}
});
test('explicit test acknowledgement, mode, approved version, total and strict body are enforced',async()=>{
  for(const config of [{mode:'live'},{trip:{approvedVersion:1}},{trip:{version:3}},{trip:{stage:'ready'}},{trip:{generationStatus:'running'}},{trip:{total:0}},{trip:{total:1.001}},{trip:{total:10001}}]){
    const f=await setup(config);try{const r=await f.create();assert(r.statusCode>=400,r.body);assert.equal(f.calls,0)}finally{await f.app.close()}
  }
  const f=await setup();try{for(const body of [{version:2},{version:2,confirmTestPayment:false},{version:2,confirmTestPayment:'true'},{version:'2',confirmTestPayment:true},{version:2,confirmTestPayment:true,amount:1},{version:2,confirmTestPayment:true,agencyId:'agency-b'}])assert.equal((await f.create(body)).statusCode,400);assert.equal(f.calls,0)}finally{await f.app.close()}
});
test('ambiguous creation stays unknown and cannot replay after reload or restart-style request',async()=>{
  const f=await setup({failCreate:true});try{const first=await f.create();assert.equal(first.statusCode,502);assert(!first.body.includes('SECRET-token-uri'));const second=await f.create();assert.equal(second.statusCode,409);assert.equal(f.calls,1);const current=await f.current();assert.equal(current.json().payment.status,'unknown');assert.equal(current.json().trip.payment.status,'unknown');assert.equal(current.json().payment.confirmationUrl,null);assert(f.db.collection('trips').docs[0].paymentLock);const restarted=await f.restart();try{const retry=await restarted.inject({method:'POST',url:`/api/trips/${f.id}/payments`,payload:{version:2,confirmTestPayment:true}});assert.equal(retry.statusCode,409);assert.equal(f.calls,1)}finally{await restarted.close()}}finally{await f.app.close()}
});
test('only own trip is accessible; credential follows server agency config, not request',async()=>{
  const f=await setup();try{for(const user of ['b','c']){assert.equal((await f.create(undefined,user)).statusCode,404);assert.equal((await f.current(user)).statusCode,404);assert.equal((await f.app.inject({url:`/api/trips/${f.id}/receipts`,headers:{'x-user':user}})).statusCode,404)}assert.equal(f.calls,0);await f.create();assert.equal(f.selected[0].agencyId,'agency-a');assert.equal(f.selected[0].token,'SECRET-A');await f.db.collection('agencies').updateOne({_id:'agency-a'},{$set:{mcpTokenEnv:'DEEPSEEK_API_KEY'}});assert.equal((await f.current()).statusCode,503)}finally{await f.app.close()}
});
test('second agency uses its own env credential and stored merchant changes are blocked',async()=>{
  const f=await setup();try{await f.create();const id=randomUUID();await f.db.collection('trips').insertOne({_id:id,userId:'third',agencyId:'agency-b',title:'Second agency',stage:'agreed',approvedVersion:2,version:2,generationStatus:'ready',total:10});const second=await f.app.inject({method:'POST',url:`/api/trips/${id}/payments`,headers:{'x-user':'c'},payload:{version:2,confirmTestPayment:true}});assert.equal(second.statusCode,200,second.body);assert.equal(f.selected.at(-1).token,'SECRET-B');assert.equal(f.selected.at(-1).agencyId,'agency-b');assert.equal(f.calls,2);await f.db.collection('agencies').updateOne({_id:'agency-a'},{$set:{shopId:'different-shop'}});assert.equal((await f.current()).statusCode,409)}finally{await f.app.close()}
});
test('success is verified by ID/amount/currency; redirect is not a success signal',async()=>{
  const f=await setup();try{await f.create();assert.equal(f.db.collection('trips').docs[0].stage,'agreed');for(const bad of [{id:randomUUID(),status:'succeeded',amount:{value:'10.00',currency:'RUB'}},{id:providerId,status:'succeeded',amount:{value:'1.00',currency:'RUB'}},{id:providerId,status:'succeeded',amount:{value:'10.00',currency:'USD'}}]){f.setProvider(bad);assert.equal((await f.current()).statusCode,502);assert.equal(f.db.collection('trips').docs[0].stage,'agreed')}
    f.setProvider({id:providerId,status:'succeeded',amount:{value:'10.00',currency:'RUB'}});const current=await f.current();assert.equal(current.statusCode,200,current.body);assert.equal(current.json().trip.stage,'paid');assert.equal(current.json().payment.confirmationUrl,null);
    const receipt=await f.app.inject(`/api/trips/${f.id}/receipts`);assert.equal(receipt.json().receipts.length,1);assert(!receipt.body.includes('must-not-leak'));assert(!receipt.body.includes('foreign'));
  }finally{await f.app.close()}
});
test('untrusted creation URL becomes unknown, canceled is reused without new creation, orphan locks block',async()=>{
  const unsafe=await setup({provider:{id:providerId,status:'pending',amount:{value:'10.00',currency:'RUB'},confirmation_url:'https://evil.test/pay'}});try{assert.equal((await unsafe.create()).statusCode,502);assert.equal((await unsafe.create()).statusCode,409);assert.equal(unsafe.calls,1)}finally{await unsafe.app.close()}
  const f=await setup();try{await f.create();f.setProvider({id:providerId,status:'canceled',amount:{value:'10.00',currency:'RUB'}});assert.equal((await f.current()).json().payment.status,'canceled');assert.equal((await f.create()).json().payment.status,'canceled');assert.equal(f.calls,1)}finally{await f.app.close()}
  const locked=await setup({trip:{paymentLock:{version:2,recordId:'crashed'}}});try{assert.equal((await locked.create()).statusCode,409);assert.equal((await locked.current()).statusCode,409);assert.equal(locked.calls,0)}finally{await locked.app.close()}
});
