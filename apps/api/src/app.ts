import Fastify,{type FastifyInstance,type FastifyRequest,type FastifyReply} from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {MongoClient,type Db,type Document} from 'mongodb';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hashPassword,verifyPassword,tokenHash,randomToken} from './security.js';
import {registerGroupRoutes} from './group.js';
import {registerQuoteRoutes} from './quote.js';

export interface Plan{title:string;destination:string;date:string;people:number;total:number;amount:number;itinerary:{day:number;title:string;description:string}[];pricingNote:string}
export type Generator=(request:string,history:{role:'user'|'guide';text:string}[],current?:unknown)=>Promise<{reply:string;plan?:Plan;action?:'none'|'request_payment'|'check_payment'}>;
export interface Options{db?:Db;mongoUri?:string;databaseName?:string;origin?:string;agencyId?:string;secureCookies?:boolean;logger?:boolean;generate?:Generator;registerExtraRoutes?:(app:FastifyInstance,context:ApiContext)=>Promise<void>}
export interface ApiContext{db:Db;requireUser:(request:FastifyRequest)=>Promise<Document>;scope:(request:FastifyRequest,id?:string)=>Promise<Record<string,string>>;findTrip:(request:FastifyRequest,id:string)=>Promise<Document>;publicTrip:(trip:Document)=>Record<string,unknown>;mutationSchema:(body?:z.ZodType)=>Record<string,unknown>}
export class ApiError extends Error{constructor(public status:number,public code:string,message:string){super(message)}}
const publicUser=(u:Document)=>({id:u._id,name:u.name,email:u.email,interests:u.interests??[]});
export function publicTrip(t:Document){const keys=['title','destination','request','date','people','stage','progress','archived','past','total','amount','version','messages','itinerary','pricingNote','quoteStatus','agentAction','generationStatus','generationError','approvedVersion','payment','createdAt','updatedAt'];return {id:t._id,...Object.fromEntries(keys.filter(k=>t[k]!==undefined).map(k=>[k,t[k]])),...(t.quoteStatus==='catalog'&&t.catalogQuote?.version===t.version?{quote:t.catalogQuote}:{})}}
const defaults={theme:'system',motion:true,notifications:true,emailNotifications:false,publicPreferences:false};
const idSchema=z.string().uuid();
const email=z.string().trim().email().max(254).toLowerCase();
const password=z.string().min(10).max(128);
const preferences=z.object({theme:z.enum(['light','dark','system']).optional(),motion:z.boolean().optional(),notifications:z.boolean().optional(),emailNotifications:z.boolean().optional(),publicPreferences:z.boolean().optional()}).strict();
const errorResponse={type:'object',properties:{error:{type:'object',properties:{code:{type:'string'},message:{type:'string'},requestId:{type:'string'}},required:['code','message','requestId']}},required:['error']};
const json=(schema:z.ZodType)=>z.toJSONSchema(schema,{target:'draft-7'}) as Record<string,unknown>;
const genericResponse={type:'object',additionalProperties:true};

export async function createApp(options:Options={}){
 const origin=options.origin??process.env.APP_ORIGIN??process.env.WEB_ORIGIN??'http://127.0.0.1:4180';
 const agencyId=options.agencyId??process.env.DEFAULT_AGENCY_ID??'hackathon-default';
 const secure=options.secureCookies??origin.startsWith('https:');
 const app=Fastify({logger:options.logger?{redact:['req.headers.authorization','req.headers.cookie','res.headers.set-cookie','password','token','mongoUri']}:false,bodyLimit:32*1024,trustProxy:false,ajv:{customOptions:{removeAdditional:false}}});
 let client:MongoClient|undefined;let db=options.db;
 if(!db){const uri=options.mongoUri??process.env.MONGODB_URI;if(!uri)throw new Error('MONGODB_URI is required');client=new MongoClient(uri,{serverSelectionTimeoutMS:10000});await client.connect();db=client.db(options.databaseName??process.env.MONGODB_DB??'poputi')}
 const database=db;
 const users=db.collection<any>('users'),sessions=db.collection<any>('sessions'),trips=db.collection<any>('trips'),favorites=db.collection<any>('favorites'),notices=db.collection<any>('notices');
 await Promise.all([users.createIndex({agencyId:1,email:1},{unique:true}),sessions.createIndex({tokenHash:1},{unique:true}),sessions.createIndex({expiresAt:1},{expireAfterSeconds:0}),trips.createIndex({agencyId:1,userId:1,updatedAt:-1}),favorites.createIndex({userId:1,agencyId:1,id:1},{unique:true}),notices.createIndex({agencyId:1,userId:1,createdAt:-1})]);
 if(typeof users.listIndexes==='function'){const oldIndexes=await users.listIndexes().toArray();if(oldIndexes.some(i=>i.name==='email_1'&&i.key?.email===1&&!i.key?.agencyId))await users.dropIndex('email_1').catch((error:{code?:number})=>{if(error.code!==27)throw error})}
 await trips.updateMany({agencyId,generationStatus:{$in:['queued','running']}},{$set:{generationStatus:'error',generationError:'Подготовка была прервана перезапуском сервера. Отправьте уточнение гиду, чтобы повторить.',progress:0,updatedAt:new Date()},$unset:{generationToken:'',generationBaseStage:'',generationBaseApprovedVersion:'',generationBaseVersion:'',generationBasePayment:''}});
 const dummy=await hashPassword(randomToken());
 await app.register(cookie);
 await app.register(cors,{origin,credentials:true,methods:['GET','POST','PATCH','DELETE','OPTIONS']});
 await app.register(helmet,{contentSecurityPolicy:{directives:{defaultSrc:["'self'"],scriptSrc:["'self'"],styleSrc:["'self'","'unsafe-inline'"],imgSrc:["'self'",'data:'],connectSrc:["'self'"]}}});
 await app.register(rateLimit,{max:120,timeWindow:'1 minute'});
 await app.register(swagger,{openapi:{info:{title:'По пути API',description:'Real sessions, user-scoped travel planning. Model prices are estimates, not confirmed bookings.',version:'0.1.0'},components:{securitySchemes:{session:{type:'apiKey',in:'cookie',name:'poputi_session'}}}}});
 await app.register(swaggerUi,{routePrefix:'/docs',uiConfig:{persistAuthorization:false},staticCSP:true});
 const authenticated=new WeakMap<FastifyRequest,Document>();
 async function requireUser(req:FastifyRequest){const cached=authenticated.get(req);if(cached)return cached;const token=req.cookies.poputi_session;if(!token||token.length>200)throw new ApiError(401,'AUTH_REQUIRED','Войдите в аккаунт');const session=await sessions.findOne({tokenHash:tokenHash(token),agencyId,expiresAt:{$gt:new Date()}});if(!session)throw new ApiError(401,'AUTH_REQUIRED','Сессия завершена. Войдите снова');const user=await users.findOne({_id:session.userId as never,agencyId:session.agencyId});if(!user)throw new ApiError(401,'AUTH_REQUIRED','Сессия недействительна');authenticated.set(req,user);return user}
 async function scope(req:FastifyRequest,id?:string){const u=await requireUser(req);return {...(id?{_id:idSchema.parse(id)}:{}),userId:String(u._id),agencyId:String(u.agencyId)}}
 async function findTrip(req:FastifyRequest,id:string){const found=await trips.findOne(await scope(req,id));if(!found)throw new ApiError(404,'NOT_FOUND','Поездка не найдена');return found}
 async function readableTrips(req:FastifyRequest) {
  const user=await requireUser(req);
  const userId=String(user._id);
  return {
   userId,
   filter:{agencyId:user.agencyId,$or:[{userId},{['groupMembers.'+userId+'.joinedAt']:{$exists:true}}]}
  };
 }
 function readableTrip(trip:Document,userId:string) {
  const view:Record<string,unknown>=publicTrip(trip);
  if(String(trip.userId)===userId)return view;
  const keys=['title','destination','date','people','stage','progress','archived','past','total','version','itinerary','pricingNote','quoteStatus','generationStatus','createdAt','updatedAt','quote'];
  const quote=trip.quoteStatus==='catalog'&&trip.catalogQuote?.version===trip.version?trip.catalogQuote:null;
  const ownShare=quote?.shares?.find((share:{participantId:string;amountKopecks:number})=>share.participantId===userId);
  return {
   id:trip._id,groupRole:'member',canEdit:false,messages:[],
   amount:ownShare?ownShare.amountKopecks/100:0,
   approvedVersion:trip.groupApprovals?.[userId]?.version===trip.version?trip.version:null,
   ...Object.fromEntries(keys.filter(key=>view[key]!==undefined).map(key=>[key,view[key]]))
  };
 }
 function mutationSchema(body?:z.ZodType){return {security:[{session:[]}],...(body?{body:json(body)}:{}),response:{200:genericResponse,400:errorResponse,401:errorResponse,403:errorResponse,409:errorResponse,429:errorResponse}}}
 function schema(tag:string,body?:z.ZodType,auth=true){return {...mutationSchema(body),tags:[tag],security:auth?[{session:[]}]:[]}}
 app.addHook('onRequest',async(req)=>{if(['POST','PATCH','PUT','DELETE'].includes(req.method)){if(req.headers.origin!==origin)throw new ApiError(403,'ORIGIN_REJECTED','Источник запроса не разрешён');if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']??''))throw new ApiError(415,'JSON_REQUIRED','Используйте application/json')}});
 app.addHook('onSend',async(_req,reply)=>{reply.header('Cache-Control','no-store')});
 app.setErrorHandler((error,req,reply)=>{const failure=error as {validation?:unknown;statusCode?:number};const own=error instanceof ApiError;const validation=error instanceof z.ZodError||!!failure.validation;const status=own?error.status:validation?400:(typeof failure.statusCode==='number'&&failure.statusCode>=400&&failure.statusCode<500?failure.statusCode:500);const code=own?error.code:validation?'VALIDATION_ERROR':status===429?'RATE_LIMITED':status===500?'INTERNAL_ERROR':'REQUEST_ERROR';const message=own?error.message:validation?'Проверьте формат и обязательные поля':status===429?'Слишком много запросов. Попробуйте позже':status===500?'Не удалось выполнить запрос':'Запрос не может быть выполнен';reply.status(status).send({error:{code,message,requestId:req.id}})});
 async function newSession(user:Document,req:FastifyRequest,reply:FastifyReply){const old=req.cookies.poputi_session;if(old)await sessions.deleteOne({tokenHash:tokenHash(old),agencyId});const token=randomToken(),expiresAt=new Date(Date.now()+7*86400000);await sessions.insertOne({_id:randomUUID() as never,userId:user._id,agencyId:user.agencyId,tokenHash:tokenHash(token),expiresAt,createdAt:new Date()});reply.setCookie('poputi_session',token,{path:'/',httpOnly:true,sameSite:'lax',secure,maxAge:7*86400});return {user:publicUser(user)}}
 const unlocked={stage:{$nin:['paid']},groupPaymentLock:{$in:[null,false]},paymentLock:{$in:[null,false]},'payment.status':{$nin:['creating','pending','unknown','waiting_for_capture','succeeded']}};
 function assertEditable(t:Document){if(t.groupPaymentLock)throw new ApiError(409,'GROUP_ORDER_LOCKED','Сначала дождитесь проверки оплаты группы');if(t.stage==='paid')throw new ApiError(409,'PAID_ORDER_LOCKED','Оплаченная программа зафиксирована');if(t.paymentLock||['creating','pending','unknown','waiting_for_capture','succeeded'].includes(t.payment?.status))throw new ApiError(409,'PAYMENT_IN_PROGRESS','Сначала дождитесь проверки текущего платежа. Изменения временно недоступны')}
 const jobs=new Map<string,Promise<void>>();
 const generate:Generator=options.generate??(async(...args)=>{const module=await import('@poputi/agent');return module.generateTrip(...args)});
 async function runGeneration(id:string,token:string){let current:Document|null=null;try{current=await trips.findOne({_id:id as never,generationToken:token});if(!current)return;await trips.updateOne({_id:id as never,generationToken:token},{$set:{generationStatus:'running',progress:15}});const catalog=await database.collection<any>('catalogs').findOne({_id:current.agencyId});const modelCurrent={...publicTrip(current),stage:current.generationBaseStage??current.stage,version:current.generationBaseVersion??current.version,approvedVersion:current.generationBaseApprovedVersion??current.approvedVersion,...(catalog?{catalog:{services:catalog.services,kind:catalog.kind}}:{})};const result=await generate(current.request,current.messages,modelCurrent);const update:Record<string,unknown>={agentAction:result.action??'none',generationStatus:'ready',generationError:null,progress:100,updatedAt:new Date(),messages:[...current.messages,{role:'guide',text:result.reply}]};if(result.plan){const p=z.object({title:z.string().min(1).max(150),destination:z.string().min(1).max(150),date:z.string().min(1).max(100),people:z.number().int().min(1).max(20),total:z.number().finite().min(0).max(10000000),amount:z.number().finite().min(0).max(10000000),itinerary:z.array(z.object({day:z.number().int().min(1).max(60),title:z.string().max(200),description:z.string().max(3000)})).max(60),pricingNote:z.string().max(3000)}).parse(result.plan);Object.assign(update,p,{stage:'ready',total:Math.round(p.total*100)/100,amount:Math.round((p.people===1?p.total:Math.min(p.amount,p.total))*100)/100,pricingNote:'Предварительная оценка ИИ, не подтверждённая цена и не бронирование. '+p.pricingNote,quoteStatus:'estimate'})}else if(result.action==='request_payment'||result.action==='check_payment'){update.stage=current.generationBaseStage??(current.itinerary?.length?'ready':'draft');update.approvedVersion=current.generationBaseApprovedVersion??null;update.version=current.generationBaseVersion??current.version;if(current.catalogQuote?.version===update.version)update.quoteStatus='catalog';update.payment=current.generationBasePayment??null;update.generationStatus=current.itinerary?.length?'ready':'needs_input';update.progress=current.itinerary?.length?100:0}else{update.stage=current.itinerary?.length?'ready':'draft';update.generationStatus=current.itinerary?.length?'ready':'needs_input';update.progress=current.itinerary?.length?100:0}const changed=await trips.updateOne({_id:id as never,generationToken:token},{$set:update,$unset:{generationToken:'',generationBaseStage:'',generationBaseApprovedVersion:'',generationBaseVersion:'',generationBasePayment:''}});if(changed.modifiedCount&&update.stage==='ready')await notices.insertOne({_id:randomUUID() as never,userId:current.userId,agencyId:current.agencyId,title:'Программа поездки готова',body:'Проверьте маршрут и предварительную оценку стоимости.',tripId:id,read:false,createdAt:new Date()})}catch{await trips.updateOne({_id:id as never,generationToken:token},{$set:{generationStatus:'error',generationError:'Не удалось подготовить программу. Проверьте доступность сервиса и попробуйте снова.',progress:0,stage:'draft',updatedAt:new Date()},$unset:{generationToken:'',generationBaseStage:'',generationBaseApprovedVersion:'',generationBaseVersion:'',generationBasePayment:''}})} }
 function queueGeneration(id:string,token:string){const job=runGeneration(id,token).finally(()=>jobs.delete(token));jobs.set(token,job)}
 async function beginGeneration(t:Document,request:string,messages:unknown[],extra:Record<string,unknown>={}){assertEditable(t);if(['queued','running'].includes(t.generationStatus))throw new ApiError(409,'GENERATION_RUNNING','Программа уже создаётся');const token=randomUUID();const next=await trips.findOneAndUpdate({_id:t._id,userId:t.userId,agencyId:t.agencyId,version:t.version,...unlocked},{$set:{...extra,request,messages,stage:'draft',progress:0,generationStatus:'queued',generationError:null,generationToken:token,generationBaseStage:t.stage,generationBaseApprovedVersion:t.approvedVersion??null,generationBaseVersion:t.version,generationBasePayment:t.payment??null,approvedVersion:null,payment:null,quoteStatus:'estimate',updatedAt:new Date()},$unset:{groupApprovals:'',groupOrder:'',groupPaymentSummary:''},$inc:{version:1}},{returnDocument:'after'});if(!next)throw new ApiError(409,'VERSION_CONFLICT','Поездка уже изменена. Обновите страницу');queueGeneration(String(t._id),token);return {trip:publicTrip(next)}}

 app.get('/api/health',{schema:{tags:['System'],response:{200:genericResponse}}},async()=>{await database.command({ping:1});return {ok:true}});
 const register=z.object({name:z.string().trim().min(2).max(80),email,password}).strict();
 app.post('/api/auth/register',{schema:schema('Auth',register,false),config:{rateLimit:{max:5,timeWindow:'1 minute'}}},async(req,reply)=>{const data=register.parse(req.body);const user={_id:randomUUID(),name:data.name,email:data.email,passwordHash:await hashPassword(data.password),agencyId,interests:[],preferences:{...defaults},createdAt:new Date()};try{await users.insertOne(user as never)}catch(e){if((e as {code?:number}).code===11000)throw new ApiError(409,'EMAIL_EXISTS','Аккаунт с такой почтой уже существует');throw e}return newSession(user,req,reply)});
 const login=z.object({email,password:z.string().min(1).max(128)}).strict();
 app.post('/api/auth/login',{schema:schema('Auth',login,false),config:{rateLimit:{max:10,timeWindow:'1 minute'}}},async(req,reply)=>{const data=login.parse(req.body);const user=await users.findOne({email:data.email,agencyId});const valid=await verifyPassword(data.password,user?.passwordHash??dummy);if(!user||!valid)throw new ApiError(401,'INVALID_CREDENTIALS','Неверная почта или пароль');return newSession(user,req,reply)});
 app.post('/api/auth/logout',{schema:schema('Auth',z.object({}).strict(),false)},async(req,reply)=>{const token=req.cookies.poputi_session;if(token)await sessions.deleteOne({tokenHash:tokenHash(token),agencyId});reply.clearCookie('poputi_session',{path:'/',secure,httpOnly:true,sameSite:'lax'});return {ok:true}});
 app.get('/api/auth/me',{schema:schema('Auth',undefined,false)},async req=>{try{return {user:publicUser(await requireUser(req))}}catch(e){if(e instanceof ApiError&&e.status===401)return {user:null};throw e}});
 app.get('/api/profile',{schema:schema('Profile')},async req=>({user:publicUser(await requireUser(req))}));
 const profile=z.object({name:z.string().trim().min(2).max(80).optional(),interests:z.array(z.string().trim().min(1).max(60)).max(20).optional()}).strict();
 app.patch('/api/profile',{schema:schema('Profile',profile)},async req=>{const data=profile.parse(req.body),u=await requireUser(req);const user=await users.findOneAndUpdate({_id:u._id,agencyId:u.agencyId},{$set:data},{returnDocument:'after'});return {user:publicUser(user!)}});
 app.get('/api/preferences',{schema:schema('Profile')},async req=>{const u=await requireUser(req);return {preferences:{...defaults,...u.preferences}}});
 app.patch('/api/preferences',{schema:schema('Profile',preferences)},async req=>{const data=preferences.parse(req.body),u=await requireUser(req);const set=Object.fromEntries(Object.entries(data).map(([k,v])=>['preferences.'+k,v]));const user=await users.findOneAndUpdate({_id:u._id,agencyId:u.agencyId},{$set:set},{returnDocument:'after'});return {preferences:{...defaults,...user!.preferences}}});
 app.get('/api/catalog',{schema:schema('Catalog')},async req=>{const u=await requireUser(req);const catalog=await database.collection<any>('catalogs').findOne({_id:u.agencyId});return {services:catalog?.services??[],version:catalog?.version??0,kind:catalog?.kind??'not-configured'}});
 app.get('/api/trips',{schema:schema('Trips')},async req=>{
  const {filter,userId}=await readableTrips(req);
  const records=await trips.find(filter).sort({updatedAt:-1}).limit(100).toArray();
  return {trips:records.map(trip=>readableTrip(trip,userId))};
 });
 const create=z.object({request:z.string().trim().min(3).max(5000)}).strict();
 app.post('/api/trips',{schema:schema('Trips',create),config:{rateLimit:{max:10,timeWindow:'1 minute'}}},async req=>{const {request}=create.parse(req.body),s=await scope(req),id=randomUUID(),token=randomUUID();const trip={_id:id,...s,title:'Новая поездка',destination:'Уточняется',request,date:'Уточняются',people:1,stage:'draft',progress:0,archived:false,past:false,total:0,amount:0,version:1,messages:[{role:'user',text:request}],itinerary:[],pricingNote:'Предварительная оценка ещё не рассчитана',quoteStatus:'estimate',generationStatus:'queued',generationError:null,generationToken:token,approvedVersion:null,payment:null,createdAt:new Date(),updatedAt:new Date()};await trips.insertOne(trip as never);queueGeneration(id,token);return {trip:publicTrip(trip)}});
 app.get('/api/trips/:id',{schema:{...schema('Trips'),params:json(z.object({id:idSchema}))}},async req=>{
  const {filter,userId}=await readableTrips(req);
  const trip=await trips.findOne({...filter,_id:idSchema.parse((req.params as {id:string}).id)});
  if(!trip)throw new ApiError(404,'NOT_FOUND','Поездка не найдена');
  return {trip:readableTrip(trip,userId)};
 });
 const patchTrip=z.object({title:z.string().trim().min(1).max(150).optional(),date:z.string().trim().min(1).max(100).optional(),request:z.string().trim().min(3).max(5000).optional(),archived:z.boolean().optional(),stage:z.literal('canceled').optional(),version:z.number().int().min(1).optional()}).strict();
 app.patch('/api/trips/:id',{schema:{...schema('Trips',patchTrip),params:json(z.object({id:idSchema}))}},async req=>{const data=patchTrip.parse(req.body),t=await findTrip(req,(req.params as {id:string}).id);if(data.version&&data.version!==t.version)throw new ApiError(409,'VERSION_CONFLICT','Поездка уже изменена');const editsProgram=data.title!==undefined||data.date!==undefined||data.request!==undefined||data.stage!==undefined;if(editsProgram)assertEditable(t);if(data.request||data.date)return beginGeneration(t,data.request??`${t.request}\nНовые даты: ${data.date}`,t.messages,{...(data.date?{date:data.date}:{}),...(data.title?{title:data.title}:{}),...(data.archived!==undefined?{archived:data.archived}:{})});const set:Record<string,unknown>={updatedAt:new Date()};if(data.title!==undefined)set.title=data.title;if(data.archived!==undefined)set.archived=data.archived;if(data.stage==='canceled'){set.stage='canceled';set.generationStatus='canceled';set.generationToken=null}const next=await trips.findOneAndUpdate({_id:t._id,userId:t.userId,agencyId:t.agencyId,version:t.version,...(editsProgram?unlocked:{})},{$set:set},{returnDocument:'after'});if(!next)throw new ApiError(409,'VERSION_CONFLICT','Поездка уже изменена');return {trip:publicTrip(next)}});
 const message=z.object({text:z.string().trim().min(1).max(3000)}).strict();
 app.post('/api/trips/:id/messages',{schema:{...schema('Guide',message),params:json(z.object({id:idSchema}))},config:{rateLimit:{max:15,timeWindow:'1 minute'}}},async req=>{const data=message.parse(req.body),t=await findTrip(req,(req.params as {id:string}).id);if(t.stage==='paid'){const result=await generate(data.text,[...t.messages,{role:'user',text:data.text}],publicTrip(t));if(result.plan)throw new ApiError(409,'PAID_ORDER_LOCKED','Оплаченная программа зафиксирована');const next=await trips.findOneAndUpdate({_id:t._id,userId:t.userId,agencyId:t.agencyId,version:t.version,stage:'paid'},{$set:{messages:[...t.messages,{role:'user',text:data.text},{role:'guide',text:result.reply}],agentAction:result.action??'none',updatedAt:new Date()}},{returnDocument:'after'});if(!next)throw new ApiError(409,'VERSION_CONFLICT','Поездка уже изменена');return {trip:publicTrip(next)}}return beginGeneration(t,`${t.request}\nУточнение пользователя: ${data.text}`,[...t.messages,{role:'user',text:data.text}])});
 const approve=z.object({version:z.number().int().min(1)}).strict();
 app.post('/api/trips/:id/approve',{schema:{...schema('Trips',approve),params:json(z.object({id:idSchema}))}},async req=>{const data=approve.parse(req.body),t=await findTrip(req,(req.params as {id:string}).id);if(t.version!==data.version)throw new ApiError(409,'VERSION_CONFLICT','Согласуйте актуальную версию программы');assertEditable(t);if(Object.keys(t.groupMembers??{}).length)throw new ApiError(409,'GROUP_APPROVAL_REQUIRED','Групповая поездка требует согласия всех участников');if(t.stage==='agreed')return {trip:publicTrip(t)};if(t.stage!=='ready'||t.generationStatus!=='ready')throw new ApiError(409,'NOT_READY','Программа ещё не готова к согласованию');const next=await trips.findOneAndUpdate({_id:t._id,userId:t.userId,agencyId:t.agencyId,version:data.version,...unlocked,stage:'ready'},{$set:{stage:'agreed',approvedVersion:data.version,updatedAt:new Date()}},{returnDocument:'after'});if(!next)throw new ApiError(409,'VERSION_CONFLICT','Поездка уже изменена');return {trip:publicTrip(next)}});
 const copy=z.object({date:z.string().trim().min(1).max(100).optional()}).strict();
 app.post('/api/trips/:id/copy',{schema:{...schema('Trips',copy),params:json(z.object({id:idSchema}))}},async req=>{
  const data=copy.parse(req.body);
  const source=await findTrip(req,(req.params as {id:string}).id);
  const id=randomUUID(),token=randomUUID(),now=new Date();
  const next={
   _id:id,userId:source.userId,agencyId:source.agencyId,
   title:source.title+' · новая поездка',destination:source.destination,
   request:source.request+(data.date?`\nНовые даты: ${data.date}`:''),date:data.date??source.date,
   people:source.people,total:source.total,amount:source.amount,itinerary:source.itinerary,
   pricingNote:source.pricingNote,quoteStatus:'estimate',agentAction:'none',
   stage:'draft',progress:0,version:1,archived:false,past:false,
   payment:null,paymentLock:null,approvedVersion:null,
   generationStatus:'queued',generationError:null,generationToken:token,
   messages:[],createdAt:now,updatedAt:now
  };
  await trips.insertOne(next);
  queueGeneration(id,token);
  return {trip:publicTrip(next)};
 });
 const favorite=z.object({id:z.string().min(1).max(100),title:z.string().min(1).max(150),region:z.string().max(150),image:z.string().max(300),price:z.number().finite().min(0).max(10000000)}).strict();
 app.get('/api/favorites',{schema:schema('Favorites')},async req=>({favorites:(await favorites.find(await scope(req)).limit(100).toArray()).map(({_id,userId,agencyId,...f})=>f)}));
 app.post('/api/favorites',{schema:schema('Favorites',favorite)},async req=>{const f=favorite.parse(req.body),s=await scope(req);await favorites.updateOne({...s,id:f.id},{$set:f,$setOnInsert:{...s,createdAt:new Date()}},{upsert:true});return {favorite:f}});
 app.delete('/api/favorites/:id',{schema:{...schema('Favorites',z.object({}).strict()),params:json(z.object({id:z.string().min(1).max(100)}))}},async req=>{const id=(req.params as {id:string}).id;await favorites.deleteOne({...await scope(req),id});return {ok:true}});
 app.get('/api/notices',{schema:schema('Notices')},async req=>({notices:(await notices.find(await scope(req)).sort({createdAt:-1}).limit(100).toArray()).map(n=>({id:n._id,title:n.title,body:n.body,tripId:n.tripId,read:n.read}))}));
 app.patch('/api/notices/:id',{schema:{...schema('Notices',z.object({read:z.boolean()}).strict()),params:json(z.object({id:idSchema}))}},async req=>{const id=(req.params as {id:string}).id,{read}=z.object({read:z.boolean()}).strict().parse(req.body);await notices.updateOne(await scope(req,id),{$set:{read}});return {ok:true}});
 app.post('/api/notices/read-all',{schema:schema('Notices',z.object({}).strict())},async req=>{await notices.updateMany(await scope(req),{$set:{read:true}});return {ok:true}});
 const context:ApiContext={db:database,requireUser,scope,findTrip,publicTrip,mutationSchema};
 app.decorate('apiContext',context);
 registerGroupRoutes(app,context,unlocked);
 registerQuoteRoutes(app,context,unlocked);
 if(options.registerExtraRoutes)await options.registerExtraRoutes(app,context);
 app.addHook('onClose',async()=>{await Promise.allSettled(jobs.values());if(client)await client.close()});
 return app;
}
