import { test } from 'node:test';
import assert from 'node:assert/strict';
import { YooKassaMcpClient, McpIntegrationError, normalizeToolResult, type McpSession } from '../src/index.ts';
const baseSession = (call: McpSession['callTool']): McpSession => ({ listTools: async () => ({tools:[{name:'create_payment',inputSchema:{}},{name:'forbidden_tool',inputSchema:{}}]}), callTool: call, close: async () => {} });
test('normalizes structured and JSON text responses without losing content', () => {
 assert.deepEqual(normalizeToolResult({structuredContent:{id:'a'},content:[]}).data,{id:'a'});
 assert.deepEqual(normalizeToolResult({content:[{type:'text',text:'{"id":"b"}'}]}).data,{id:'b'});
 assert.equal(normalizeToolResult({content:[{type:'text',text:'plain'}]}).data,'plain');
});
test('blocks unavailable tools and autocharge parameters before connecting',async()=>{
 let connects=0;
 const client=new YooKassaMcpClient({token:'test',sessionFactory:async()=>{connects++;return baseSession(async()=>({content:[]}));}});
 await assert.rejects(client.callTool('create_refund',{}),(e:any)=>e.code==='TOOL_BLOCKED');
 await assert.rejects(client.createPayment({payment_method_id:'stored'}),(e:any)=>e.code==='AUTOPAYMENT_BLOCKED');
 assert.equal(connects,0);
});
test('mutation timeout is unknown and never replays; subsequent explicit read reconnects',async()=>{
 let calls=0,connects=0;
 const client=new YooKassaMcpClient({token:'test',timeoutMs:20,sessionFactory:async()=>{connects++;return baseSession(async(request)=>{calls++;if(request.name==='create_payment')return new Promise(()=>{});return {content:[{type:'text',text:'{"status":"pending"}'}]};});}});
 await assert.rejects(client.createPayment({amount:{value:'10.00',currency:'RUB'}}),(e:any)=>e instanceof McpIntegrationError && e.outcomeUnknown && e.code==='TIMEOUT');
 assert.equal(calls,1);
 const result=await client.getPayment<{status:string}>('id');
 assert.equal(result.data.status,'pending');assert.equal(calls,2);assert.equal(connects,2);
});
test('listTools filters dangerous schemas and credentials are isolated per instance',async()=>{
 const a=new YooKassaMcpClient({token:'merchant-a',sessionFactory:async()=>baseSession(async()=>({structuredContent:{id:'a'}}))});
 const b=new YooKassaMcpClient({token:'merchant-b',sessionFactory:async()=>baseSession(async()=>({structuredContent:{id:'b'}}))});
 assert.deepEqual((await a.listTools()).map(t=>t.name),['create_payment']);
 assert.deepEqual((await a.getPayment('x')).data,{id:'a'});assert.deepEqual((await b.getPayment('x')).data,{id:'b'});
 await a.close();await b.close();
});
test('tool rejection is distinct from payment success',async()=>{
 const client=new YooKassaMcpClient({token:'test',sessionFactory:async()=>baseSession(async()=>({isError:true,content:[{type:'text',text:'rejected'}]}))});
 await assert.rejects(client.createInvoice({}),(e:any)=>e.code==='TOOL_FAILED');
});
