/** Synthetic HTTP integration checks, no browser automation and no payment creation. */
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import assert from 'node:assert/strict';

const base = process.env.E2E_API_URL || 'http://127.0.0.1:3001';
const origin = process.env.WEB_ORIGIN || 'http://127.0.0.1:4180';
const reportPath = process.env.E2E_REPORT_PATH || 'docs/verification/frontend-http.json';
const environment = process.env.E2E_PROVIDER_MODE === 'injected' ? 'isolated injected services' : 'configured API';
const checks: { name: string; result: 'passed'|'failed'; detail?: string }[] = [];
class Client {
  cookies = new Map<string,string>();
  async request(path: string, method = 'GET', body?: unknown, sendOrigin = true) {
    const response = await fetch(base + '/api' + path, {
      method, headers: { ...(sendOrigin ? { Origin: origin } : {}), ...(method !== 'GET' ? {'Content-Type':'application/json'} : {}), Cookie: [...this.cookies].map(([k,v])=>`${k}=${v}`).join('; ') },
      ...(method !== 'GET' ? {body:JSON.stringify(body || {})} : {}), signal: AbortSignal.timeout(30000),
    });
    for (const cookie of response.headers.getSetCookie()) { const [pair]=cookie.split(';'); const i=pair.indexOf('='); this.cookies.set(pair.slice(0,i),pair.slice(i+1)); }
    const data = await response.json().catch(()=>null);
    return {status:response.status,data};
  }
}
async function check(name:string, run:()=>Promise<void>){try{await run();checks.push({name,result:'passed'});console.log('PASS '+name)}catch(e){checks.push({name,result:'failed',detail:(e as Error).message});console.log('FAIL '+name);throw e}}
const client=new Client(), stranger=new Client();
const syntheticEmail=`qa-http-${Date.now()}-${randomBytes(3).toString('hex')}@example.com`;
const syntheticPassword=randomBytes(22).toString('base64url');
let tripId='', version=0;
async function waitForGeneration(){for(let i=0;i<60;i++){const res=await client.request('/trips/'+tripId);assert.equal(res.status,200);if(!['queued','running'].includes(res.data.trip.generationStatus))return res.data.trip;await new Promise(r=>setTimeout(r,2000));}throw new Error('Generation timeout after 120s');}
try {
  await check('anonymous session',async()=>{const r=await client.request('/auth/me');assert.equal(r.status,200);assert.equal(r.data.user,null)});
  await check('register synthetic user',async()=>{const r=await client.request('/auth/register','POST',{name:'HTTP QA',email:syntheticEmail,password:syntheticPassword});assert.ok([200,201].includes(r.status));assert.ok(r.data.user.id);assert.equal(r.data.user.password,undefined)});
  await check('cookie authenticated session',async()=>{const r=await client.request('/auth/me');assert.equal(r.status,200);assert.equal(r.data.user.email,syntheticEmail)});
  await check('preferences round trip',async()=>{const r=await client.request('/preferences','PATCH',{theme:'dark',motion:false});assert.equal(r.status,200);const get=await client.request('/preferences');assert.equal(get.data.preferences.theme,'dark');assert.equal(get.data.preferences.motion,false)});
  await check('profile interests saved',async()=>{const r=await client.request('/profile','PATCH',{interests:['Природа']});assert.equal(r.status,200);assert.deepEqual(r.data.user.interests,['Природа'])});
  await check('favorite create/list/delete',async()=>{const id='qa-http-'+Date.now();const r=await client.request('/favorites','POST',{id,title:'QA прогулка',region:'Казань',image:'forest',price:600});assert.ok([200,201].includes(r.status));const get=await client.request('/favorites');assert.ok(get.data.favorites.some((x:{id:string})=>x.id===id));const del=await client.request('/favorites/'+id,'DELETE');assert.ok([200,204].includes(del.status))});
  await check('CSRF origin protection',async()=>{const r=await client.request('/preferences','PATCH',{motion:true},false);assert.equal(r.status,403)});
  await check('create persisted trip',async()=>{const r=await client.request('/trips','POST',{request:'Хочу куда-нибудь поехать'});assert.ok([200,201,202].includes(r.status));tripId=r.data.trip.id;assert.ok(tripId);const list=await client.request('/trips');assert.ok(list.data.trips.some((x:{id:string})=>x.id===tripId))});
  await check('other session cannot read trip',async()=>{const r=await stranger.request('/trips/'+tripId);assert.ok([401,403,404].includes(r.status))});
  await check('guide returns clarification or a ready result',async()=>{const t=await waitForGeneration();assert.ok(['needs_input','ready'].includes(t.generationStatus));assert.ok(t.messages.some((m:{role:string;text:string})=>m.role==='guide'&&m.text.length>0))});
  await check('detailed model request produces itinerary',async()=>{const r=await client.request('/trips/'+tripId+'/messages','POST',{text:'Казань, выезд из Казани, 2 человека, 19–20 июня 2027 года, бюджет до 5000 рублей на человека. Прогулки, природа и история. Без отеля, экскурсии по городу, пожалуйста составь программу.'});assert.equal(r.status,200);const t=await waitForGeneration();assert.equal(t.generationStatus,'ready');assert.ok(t.itinerary.length>0);assert.equal(t.quoteStatus,'estimate');version=t.version});
  await check('approve current server version',async()=>{const r=await client.request('/trips/'+tripId+'/approve','POST',{version});assert.equal(r.status,200);assert.equal(r.data.trip.stage,'agreed')});
  await check('a revised route clears approval and rejects the old version',async()=>{
    const previousVersion=version;
    const revised=await client.request('/trips/'+tripId+'/messages','POST',{text:'Уменьши бюджет до 4000 рублей на человека. Обнови программу в Казани, сохрани даты и состав группы.'});
    assert.equal(revised.status,200);
    const current=await waitForGeneration();
    assert.equal(current.generationStatus,'ready');
    assert.ok(current.version>previousVersion);
    assert.equal(current.approvedVersion,null);
    assert.equal(current.quoteStatus,'estimate');
    const stale=await client.request('/trips/'+tripId+'/approve','POST',{version:previousVersion});
    assert.equal(stale.status,409);
    version=current.version;
  });
  await check('copy starts separate and unapproved',async()=>{
    const copied=await client.request('/trips/'+tripId+'/copy','POST',{});
    assert.ok([200,201,202].includes(copied.status));
    assert.notEqual(copied.data.trip.id,tripId);
    assert.equal(copied.data.trip.approvedVersion,null);
    assert.equal(copied.data.trip.payment,null);
  });
  await check('archive round trip',async()=>{const r=await client.request('/trips/'+tripId,'PATCH',{archived:true});assert.equal(r.status,200);assert.equal(r.data.trip.archived,true)});
  await check('logout invalidates session',async()=>{const out=await client.request('/auth/logout','POST');assert.equal(out.status,200);const r=await client.request('/auth/me');assert.equal(r.data.user,null)});
  await check('existing synthetic user can log back in',async()=>{
    assert.equal((await client.request('/auth/login','POST',{email:syntheticEmail,password:syntheticPassword})).status,200);
    assert.equal((await client.request('/auth/me')).data.user.email,syntheticEmail);
    assert.equal((await client.request('/auth/logout','POST')).status,200);
  });
} catch { process.exitCode=1; }
finally {
  await mkdir(dirname(reportPath),{recursive:true});
  await writeFile(reportPath,JSON.stringify({time:new Date().toISOString(),environment,checks,notes:['Synthetic user/trip records retained for reproducibility.','No real booking or payment creation is performed by this script.','Credentials and session cookies are not written to this report.']},null,2));
}
