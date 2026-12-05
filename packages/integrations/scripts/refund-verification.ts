import { readFile, writeFile } from 'node:fs/promises';
import { YooKassaMcpClient, DEFAULT_ALLOWED_TOOLS } from '../src/index.ts';
const file='live-verification.json';
const out=JSON.parse(await readFile(file,'utf8'));
const id=out.createPayment.id;
const client=new YooKassaMcpClient({token:process.env.YOOKASSA_MCP_TOKEN??'',allowedTools:[...DEFAULT_ALLOWED_TOOLS,'create_refund']});
const save=()=>writeFile(file,JSON.stringify(out,null,2));
try {
 const payment=(await client.getPayment<any>(id)).data;
 if(payment.status!=='succeeded'||payment.amount.value!=='10.00')throw new Error('Expected own succeeded 10 RUB payment');
 out.getPayment=payment;
 out.refunds??=[];
 if(out.refundAttemptStarted)throw new Error('Previous refund attempt recorded; reconcile, do not blindly retry');
 for(const value of ['3.00','7.00']){
  const existing=(await client.callTool<any>('get_refunds',{payment_id:id})).data;
  const returned=(existing.items??[]).filter((x:any)=>x.status!=='canceled').reduce((sum:number,x:any)=>sum+Math.round(Number(x.amount.value)*100),0);
  if(returned+Math.round(Number(value)*100)>1000)throw new Error('Refund exceeds verified remaining balance');
  out.refundAttemptStarted={amount:value,at:new Date().toISOString()};await save();
  const amount={value,currency:'RUB'};
  const receipt={customer:{email:'poputi-test@example.com'},items:[{description:'Тест интеграции По пути',amount,quantity:1,vat_code:1,payment_mode:'full_payment',payment_subject:'service',measure:'piece'}],internet:true,tax_system_code:1};
  const created=(await client.createRefund<any>({payment_id:id,amount,description:`Авторизованный тестовый возврат ${value} RUB`,receipt})).data;
  out.refunds.push(created);delete out.refundAttemptStarted;await save();
  console.log('refund',JSON.stringify(created));
  const verified=(await client.getRefund<any>(created.id)).data;
  out.refunds[out.refunds.length-1]=verified;await save();
  if(verified.status!=='succeeded')throw new Error('Refund not succeeded; stop subsequent refund');
 }
 out.refundsList=(await client.callTool('get_refunds',{payment_id:id})).data;
 out.receipts=(await client.getReceipts({payment_id:id})).data;
 try{await client.getPayment('00000000-0000-0000-0000-000000000000');out.unknownPayment='unexpected success';}catch(e:any){out.unknownPayment={code:e.code,readOnly:true};}
 await save();console.log(JSON.stringify({refunds:out.refundsList,receipts:out.receipts,unknownPayment:out.unknownPayment}));
}catch(e){console.error(e instanceof Error?e.message:'Verification failed');process.exitCode=1;}finally{await client.close();}
