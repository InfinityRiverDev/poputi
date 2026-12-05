import {parseArgs} from 'node:util';
import {readFile} from 'node:fs/promises';
import {z} from 'zod';
const id=z.string().regex(/^[a-z][a-z0-9_-]{1,63}$/);
export const McpTokenEnvSchema = z.string().regex(/^YOOKASSA_MCP_TOKEN(?:_[A-Z0-9]+)*$/);

const catalogService = z.object({
  id: z.string().regex(/^[a-z0-9_-]{1,80}$/),
  title: z.string().trim().min(1).max(160),
  description: z.string().max(2500),
  category: z.string().min(1).max(80),
  price: z.number().finite().min(0).max(10000000),
  currency: z.literal('RUB'),
  pricing: z.enum(['per_person', 'per_group']).optional(),
  durationMinutes: z.number().int().min(1).max(10080).optional(),
}).strict();

export const CatalogSchema = z.object({
  services: z.array(catalogService).min(1).max(500),
}).strict().superRefine((catalog, ctx) => {
  const ids = new Set<string>();
  catalog.services.forEach((service, index) => {
    if (ids.has(service.id)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Service IDs must be unique',
        path: ['services', index, 'id'],
      });
    }
    ids.add(service.id);

    const kopecks = service.price * 100;
    if (Math.abs(Math.round(kopecks) - kopecks) > 0.000001) {
      ctx.addIssue({
        code: 'custom',
        message: 'Prices must have at most 2 decimal places',
        path: ['services', index, 'price'],
      });
    }
  });
});
async function main(){
 const {values}=parseArgs({options:{id:{type:'string'},name:{type:'string'},shop:{type:'string'},'token-env':{type:'string'},catalog:{type:'string'},mode:{type:'string',default:'test'},help:{type:'boolean'}}});
 if(values.help){console.log('npm run tenant:onboard -- --id agency-b --name "Agency B" --shop SHOP_ID --token-env YOOKASSA_MCP_TOKEN_AGENCY_B [--catalog path/to/catalog.json]\nExisting tenant catalog: npm run tenant:onboard -- --id agency-b --catalog path/to/catalog.json');return}
 const agencyId=id.parse(values.id);
 if(values.mode!=='test')throw new Error('Only test mode is supported');
 const file=values.catalog?await readFile(values.catalog,'utf8'):undefined;
 if(file&&Buffer.byteLength(file)>2*1024*1024)throw new Error('Catalog file exceeds 2 MiB');
 const catalog=file?CatalogSchema.parse(JSON.parse(file)):undefined;
 const {default:dotenv}=await import('dotenv');
 dotenv.config({path:new URL('../.env',import.meta.url),quiet:true});
 const uri=process.env.MONGODB_URI;if(!uri)throw new Error('MONGODB_URI is required');
 const {MongoClient}=await import('mongodb');
 const mongo=new MongoClient(uri,{serverSelectionTimeoutMS:10000});
 try{await mongo.connect();const db=mongo.db(process.env.MONGODB_DB??'poputi'),agencies=db.collection<any>('agencies');
  const existing=await agencies.findOne({_id:agencyId});
  if(values.name||values.shop||values['token-env']||!existing){
   const config=z.object({name:z.string().trim().min(2).max(120),shopId:z.string().regex(/^\d{3,20}$/),mcpTokenEnv:McpTokenEnvSchema}).parse({name:values.name??existing?.name,shopId:values.shop??existing?.shopId,mcpTokenEnv:values['token-env']??existing?.mcpTokenEnv});
   if(!process.env[config.mcpTokenEnv])throw new Error('Referenced MCP token environment variable is missing');
   await agencies.updateOne({_id:agencyId},{$set:{...config,mcpEndpoint:'https://mcp.yookassa.ru/hackathon',paymentsMode:'test',currency:'RUB',updatedAt:new Date()},$setOnInsert:{createdAt:new Date()}},{upsert:true});
  }
  if(catalog){await db.collection<any>('catalogs').updateOne({_id:agencyId},{$set:{agencyId,services:catalog.services,kind:'merchant-supplied-test-catalog',updatedAt:new Date()},$inc:{version:1}},{upsert:true})}
  console.log(JSON.stringify({ok:true,agencyId,catalogImported:!!catalog,services:catalog?.services.length??null,secretsStored:false}));
 }finally{await mongo.close()}
}
if(process.argv[1]&&import.meta.url.endsWith(process.argv[1].replace(/\\/g,'/').split('/').at(-1)!))main().catch(()=>{console.error('Tenant onboarding failed. Check arguments, catalog validation, database access and required environment references. Secret values are never printed.');process.exitCode=1});
