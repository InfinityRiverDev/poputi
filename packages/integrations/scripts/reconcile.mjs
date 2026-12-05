import {readFile,writeFile} from 'node:fs/promises';
import {YooKassaMcpClient,DEFAULT_ALLOWED_TOOLS} from '../src/index.ts';
const c=new YooKassaMcpClient({token:process.env.YOOKASSA_MCP_TOKEN,allowedTools:[...DEFAULT_ALLOWED_TOOLS,'create_refund']});
try{const p=JSON.parse(await readFile('live-verification.json','utf8'));p.refundsList=(await c.callTool('get_refunds',{payment_id:p.createPayment.id})).data;
p.receipts=(await c.getReceipts({payment_id:p.createPayment.id})).data;
p.refundReceipts=[];for(const r of p.refunds){p.refundReceipts.push((await c.getReceipts({refund_id:r.id})).data);}
p.reconciledAt=new Date().toISOString();await writeFile('live-verification.json',JSON.stringify(p,null,2));console.log(JSON.stringify({refunds:p.refundsList,receipts:p.receipts,refundReceipts:p.refundReceipts}));}finally{await c.close();}
