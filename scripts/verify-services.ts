import {MongoClient} from 'mongodb';
import {generateTrip} from '../packages/agent/src/index.js';
import {writeFile,mkdir} from 'node:fs/promises';
const results:Record<string,unknown>={checkedAt:new Date().toISOString()};
const mongo=new MongoClient(process.env.MONGODB_URI!,{serverSelectionTimeoutMS:10000});
try{
 await mongo.connect();const db=mongo.db(process.env.MONGODB_DB??'poputi');await db.command({ping:1});
 await db.collection('agencies').updateOne({_id:(process.env.DEFAULT_AGENCY_ID??'poputi') as never},{$setOnInsert:{name:'По пути',shopId:process.env.YOOKASSA_SHOP_ID,paymentsMode:'test',createdAt:new Date(),currency:'RUB',mcpTokenEnv:'YOOKASSA_MCP_TOKEN',mcpEndpoint:process.env.YOOKASSA_MCP_URL}},{upsert:true});
 results.mongodb={ok:true,database:db.databaseName,writeVerified:true};
}catch(e){results.mongodb={ok:false,error:e instanceof Error?e.name:'ConnectionError'}}finally{await mongo.close()}
try{const result=await generateTrip('План поездки на два дня в Казань, один человек, бюджет до 15000 рублей, интересуют архитектура и татарская кухня.',[]);results.deepseek={ok:true,replyPresent:!!result.reply,planPresent:!!result.plan,destination:result.plan?.destination,model:process.env.DEEPSEEK_MODEL??'deepseek-chat'}}catch(e){results.deepseek={ok:false,error:(e as any)?.code??'MODEL_ERROR'}}
await mkdir('docs/verification',{recursive:true});await writeFile('docs/verification/services.json',JSON.stringify(results,null,2)+'\n');
console.log(JSON.stringify(results,null,2));
if(Object.values(results).some(v=>typeof v==='object'&&v!==null&&(v as any).ok===false))process.exitCode=1;
