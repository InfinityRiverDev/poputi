import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { writeFile, access } from 'node:fs/promises';
try { await access('live-verification.json'); throw new Error('Verification already exists. Use npm run smoke for read-only reconciliation.'); } catch(e) { if(e.code!=='ENOENT') throw e; }
const client = new Client({name:'poputi-live-verification',version:'0.1.0'});
const output={checkedAt:new Date().toISOString(),endpoint:'https://mcp.yookassa.ru/hackathon'};
function normalize(r){if(r.structuredContent)return r.structuredContent;for(const c of r.content||[])if(c.type==='text'){try{return JSON.parse(c.text)}catch{}}return r;}
try {
 await client.connect(new StreamableHTTPClientTransport(new URL(output.endpoint),{requestInit:{headers:{Authorization:`Bearer ${process.env.YOOKASSA_MCP_TOKEN}`}}}));
 const list=await client.listTools(); output.tools=list.tools.map(t=>t.name);
 const amount={value:'10.00',currency:'RUB'};
 const receipt={customer:{email:'poputi-test@example.com'},items:[{description:'Тест интеграции По пути',amount,quantity:1,vat_code:1,payment_mode:'full_payment',payment_subject:'service',measure:'piece'}],internet:true,tax_system_code:1};
 output.paymentAttemptStarted=true;
 await writeFile('live-verification.json',JSON.stringify(output,null,2),{flag:'wx'});
 output.createPayment=normalize(await client.callTool({name:'create_payment',arguments:{amount,description:'По пути: проверка интеграции 10 RUB',receipt}}));
 delete output.paymentAttemptStarted;
 await writeFile('live-verification.json',JSON.stringify(output,null,2));
 console.log('createPayment',JSON.stringify(output.createPayment));
 const id=output.createPayment.id||output.createPayment.payment?.id;
 if(id){ output.getPayment=normalize(await client.callTool({name:'get_payment',arguments:{id}})); output.receipts=normalize(await client.callTool({name:'get_receipts',arguments:{payment_id:id}})); }
 await writeFile('live-verification.json',JSON.stringify(output,null,2));
 console.log('readResults',JSON.stringify({payment:output.getPayment,receipts:output.receipts}));
} catch(e){console.error(String(e.message).replaceAll(process.env.YOOKASSA_MCP_TOKEN||'__missing__','[REDACTED]'));process.exitCode=1;}
finally{await client.close();}
