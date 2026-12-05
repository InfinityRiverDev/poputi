import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { readFile,writeFile } from 'node:fs/promises';
const file='live-verification.json';
const output=JSON.parse(await readFile(file,'utf8'));
if(output.createInvoice||output.invoiceAttemptStarted)throw new Error('Invoice attempt already recorded; reconcile instead of duplicating');
const client=new Client({name:'poputi-invoice-verification',version:'0.1.0'});
const norm=r=>r.structuredContent??JSON.parse(r.content.find(c=>c.type==='text').text);
try{
 await client.connect(new StreamableHTTPClientTransport(new URL('https://mcp.yookassa.ru/hackathon'),{requestInit:{headers:{Authorization:`Bearer ${process.env.YOOKASSA_MCP_TOKEN}`}}}));
 const amount={value:'10.00',currency:'RUB'};
 const receipt={customer:{email:'poputi-test@example.com'},items:[{description:'Тест счета По пути',amount,quantity:1,vat_code:1,payment_mode:'full_payment',payment_subject:'service',measure:'piece'}],internet:true,tax_system_code:1};
 output.invoiceAttemptStarted=true;
 await writeFile(file,JSON.stringify(output,null,2));
 output.createInvoice=norm(await client.callTool({name:'create_invoice',arguments:{amount,cart:[{description:'Тест счета По пути',price:amount,quantity:1}],expires_at:new Date(Date.now()+3600000).toISOString(),description:'По пути: тест счета 10 RUB',receipt}}));
 delete output.invoiceAttemptStarted;
 await writeFile(file,JSON.stringify(output,null,2));
 console.log('createInvoice',JSON.stringify(output.createInvoice));
 if(output.createInvoice.id)output.getInvoice=norm(await client.callTool({name:'get_invoice',arguments:{id:output.createInvoice.id}}));
 await writeFile(file,JSON.stringify(output,null,2));console.log('getInvoice',JSON.stringify(output.getInvoice));
}catch(e){console.error('Invoice verification failed:',String(e.message).replaceAll(process.env.YOOKASSA_MCP_TOKEN||'__missing__','[REDACTED]'));process.exitCode=1;}finally{await client.close();}
