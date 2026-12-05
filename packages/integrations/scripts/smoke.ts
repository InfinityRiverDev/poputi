import { readFile, writeFile } from 'node:fs/promises';
import { YooKassaMcpClient } from '../src/index.ts';
const client = new YooKassaMcpClient({ token: process.env.YOOKASSA_MCP_TOKEN ?? '', endpoint: process.env.YOOKASSA_MCP_URL });
try {
  const schemas = await client.listTools();
  console.log('MCP authenticated; allowed schemas:', schemas.map(t=>t.name).join(', '));
  const verification = JSON.parse(await readFile('live-verification.json','utf8'));
  const id = process.argv[2] ?? verification.createPayment?.id;
  if(id) {
    verification.getPayment=(await client.getPayment(id)).data;
    verification.receipts=(await client.getReceipts({payment_id:id})).data;
    verification.lastReadAt=new Date().toISOString();
    await writeFile('live-verification.json',JSON.stringify(verification,null,2));
    console.log(JSON.stringify({payment:verification.getPayment,receipts:verification.receipts}));
  }
} catch(e) { console.error('Verification failed:', e instanceof Error ? e.message : 'Unknown error'); process.exitCode=1; }
finally { await client.close(); }
