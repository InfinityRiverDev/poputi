import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Chip, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, MenuItem, Stack, TextField, Typography } from '@mui/material';
import { api, ApiError, json, trustedCheckoutUrl } from './api';
import type { Trip, User } from './types';

type Member = { participantId:string; name:string };
type Share = { participantId:string; amountKopecks:number };
type Selection = { catalogItemId:string; startsAt:string; endsAt:string; participantIds:string[] };
type QuotedSelection = Selection & { priceKopecks:number; pricing:'per_group'|'per_person' };
type Quote = { version:number; totalKopecks:number; shares:Share[]; items:QuotedSelection[] };
type Order = { orderId:string; shares:Share[]; totalKopecks:number };
type Summary = { paidCount:number; expectedCount:number; paidKopecks:number; remainingKopecks:number; readyForBooking:boolean };
type Payment = { status:string; test?:boolean; confirmationUrl?:string|null; amount?:{value:string;currency:string} };
type PaymentResponse = { paymentRequired:boolean; payment:Payment|null; paymentSummary:Summary };
type CatalogService = { id:string; title:string; price:number; pricing?:'per_group'|'per_person' };
export type TripGroup = {
 id:string; version:number; ownerId:string; currentUserId:string; participantIds:string[]; members:Member[];
 quote:Quote|null; approvals:{participantId:string;version:number}[]; order:Order|null; paymentSummary:Summary|null;
};

const rubles = new Intl.NumberFormat('ru-RU', { style:'currency', currency:'RUB', maximumFractionDigits:2 });
const total = (kopecks:number) => rubles.format(kopecks/100);
const tripPath = (id:string) => '/trips/'+encodeURIComponent(id);
const activityTime = new Intl.DateTimeFormat('ru-RU',{dateStyle:'short',timeStyle:'short'});

export function useTripGroup(trip:Trip,onUpdate:(trip:Trip)=>void){
 const [group,setGroup]=useState<TripGroup|null>(null);
 const [error,setError]=useState('');
 const refreshRef=useRef<(()=>void)|null>(null);
 const localChanges=useRef(0);
 useEffect(()=>{
  let request:AbortController|undefined;
  let timer:number|undefined;
  let disposed=false;
  function schedule(delay:number){
   if(!disposed&&!document.hidden)timer=window.setTimeout(()=>void load(),delay);
  }
  async function load(){
   if(request||disposed||document.hidden)return;
   const controller=new AbortController();
   request=controller;
   const revision=localChanges.current;
   let next:number|null=5000;
   try{
    const {group}=await api<{group:TripGroup}>(tripPath(trip.id)+'/group',{signal:controller.signal});
    if(controller.signal.aborted||revision!==localChanges.current)return;
    if(group.version!==trip.version){
     const {trip:updated}=await api<{trip:Trip}>(tripPath(trip.id),{signal:controller.signal});
     if(controller.signal.aborted||revision!==localChanges.current)return;
     onUpdate(updated);
    }
    setGroup(group);setError('');
    if(group.paymentSummary?.readyForBooking)next=null;
   }catch(error){
    if(!controller.signal.aborted){
     setError((error as Error).message);
     next=error instanceof ApiError&&[401,403,404].includes(error.status)?null:15000;
    }
   }finally{
    request=undefined;
    if(controller.signal.aborted)schedule(0);
    else if(next!==null)schedule(next);
   }
  }
  function refresh(){
   window.clearTimeout(timer);
   void load();
  }
  function visibilityChanged(){
   if(document.hidden){window.clearTimeout(timer);request?.abort()}
   else refresh();
  }
  refreshRef.current=refresh;
  document.addEventListener('visibilitychange',visibilityChanged);
  refresh();
  return ()=>{
   disposed=true;
   refreshRef.current=null;
   window.clearTimeout(timer);
   request?.abort();
   document.removeEventListener('visibilitychange',visibilityChanged);
  };
 },[trip.id,trip.version]);
 return {
  group:group?.version===trip.version?group:null,
  setGroup:(updated:TripGroup)=>{localChanges.current++;setGroup(updated)},
  error,refresh:()=>refreshRef.current?.(),
 };
}

export function InviteToTrip({tripId,user,onSignIn,onJoin}:{tripId:string;user:User|null;onSignIn:()=>void;onJoin:(trip:Trip)=>void}){
 const [token,setToken]=useState('');
 const [joined,setJoined]=useState(false);
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState('');
 async function join(){
  if((!joined&&token.trim().length<20)||busy)return;
  setBusy(true);setError('');
  try{
   if(!joined){
    await api(tripPath(tripId)+'/members/join',json('POST',{token:token.trim()}));
    setToken('');setJoined(true);
   }
   const {trip}=await api<{trip:Trip}>(tripPath(tripId));
   onJoin(trip);
  }catch(error){setError((error as Error).message)}
  finally{setBusy(false)}
 }
 return <section className="surface invitation-panel">
  <h1>Приглашение в поездку</h1>
  {user?<form onSubmit={event=>{event.preventDefault();void join()}}>
   <p>{joined?'Приглашение принято.':'Введите код, который организатор отправил вам отдельно.'}</p>
   {!joined&&<TextField autoComplete="off" type="password" label="Код приглашения" value={token} onChange={event=>setToken(event.target.value)} slotProps={{htmlInput:{maxLength:200}}}/>}
   <Button type="submit" variant="contained" disabled={busy||(!joined&&token.trim().length<20)}>{joined?'Открыть поездку':'Присоединиться'}</Button>
  </form>:<><p>Войдите под адресом, на который выписано приглашение.</p><Button variant="contained" onClick={onSignIn}>Войти в профиль</Button></>}
  {error&&<Alert severity="error">{error}</Alert>}
 </section>;
}

function InviteDialog({tripId,open,onClose}:{tripId:string;open:boolean;onClose:()=>void}){
 const [email,setEmail]=useState('');
 const [token,setToken]=useState('');
 const [expiresAt,setExpiresAt]=useState('');
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState('');
 const link=location.origin+location.pathname+'#invite/'+encodeURIComponent(tripId);
 async function issue(revoke=false){
  if(!email.trim()||busy)return;
  setBusy(true);setError('');setToken('');setExpiresAt('');
  try{
   const response=await api<{token?:string;expiresAt?:string}>(tripPath(tripId)+'/invitations'+(revoke?'/revoke':''),json('POST',{participantEmail:email.trim()}));
   if(response.token){setToken(response.token);setExpiresAt(response.expiresAt??'')}
  }catch(error){setError((error as Error).message)}
  finally{setBusy(false)}
 }
 function close(){setToken('');setExpiresAt('');setError('');onClose()}
 return <Dialog open={open} onClose={close} fullWidth maxWidth="sm">
  <DialogTitle>Пригласить участника</DialogTitle>
  <DialogContent>
   <form onSubmit={event=>{event.preventDefault();void issue()}}>
    <TextField type="email" label="Адрес участника" value={email} onChange={event=>{setEmail(event.target.value);setToken('');setExpiresAt('')}} disabled={busy} required sx={{mt:1}}/>
    <Stack direction="row" spacing={1} sx={{mt:2}}>
     <Button type="submit" variant="contained" disabled={busy}>Создать приглашение</Button>
     <Button disabled={busy||!email.trim()} onClick={()=>void issue(true)}>Отозвать по адресу</Button>
    </Stack>
   </form>
   {token&&<Stack spacing={2} sx={{mt:2}}>
    <Typography>Отправьте ссылку и код отдельными сообщениями. Код действует один раз.</Typography>
    <TextField label="Ссылка на поездку" value={link} slotProps={{input:{readOnly:true}}} onFocus={event=>event.target.select()}/>
    <TextField label="Код для участника" value={token} slotProps={{input:{readOnly:true}}} onFocus={event=>event.target.select()}/>
    {expiresAt&&<Typography variant="caption">Действует до {new Date(expiresAt).toLocaleString('ru-RU')}</Typography>}
   </Stack>}
   {error&&<Alert severity="error" sx={{mt:2}}>{error}</Alert>}
  </DialogContent>
  <DialogActions><Button onClick={close}>Закрыть</Button></DialogActions>
 </Dialog>;
}

function CatalogQuoteDialog({trip,group,open,onClose,onUpdate}:{trip:Trip;group:TripGroup;open:boolean;onClose:()=>void;onUpdate:(trip:Trip)=>void}){
 const [services,setServices]=useState<CatalogService[]|null>(null);
 const [items,setItems]=useState<Selection[]>([]);
 const [chosen,setChosen]=useState('');
 const [starts,setStarts]=useState('');
 const [ends,setEnds]=useState('');
 const [participants,setParticipants]=useState<string[]>([]);
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState('');
 useEffect(()=>{
  if(!open)return;
  const controller=new AbortController();
  setError('');setServices(null);setItems(group.quote?.items??[]);setParticipants(group.participantIds);
  api<{services:CatalogService[]}>('/catalog',{signal:controller.signal})
   .then(({services})=>{if(!controller.signal.aborted)setServices(services)})
   .catch(error=>{if(!controller.signal.aborted)setError((error as Error).message)});
  return ()=>controller.abort();
 },[open,group.id,group.version]);
 function addItem(){
  const startsAt=new Date(starts),endsAt=new Date(ends);
  if(!chosen||!participants.length||!(startsAt.getTime()<endsAt.getTime())){
   setError('Выберите услугу, участников и корректный интервал.');return;
  }
  setItems(previous=>[...previous,{catalogItemId:chosen,startsAt:startsAt.toISOString(),endsAt:endsAt.toISOString(),participantIds:participants}]);
  setError('');setChosen('');setStarts('');setEnds('');
 }
 async function quote(){
  if(busy||!items.length)return;
  setBusy(true);setError('');
  try{
   const selections=items.map(({catalogItemId,startsAt,endsAt,participantIds})=>({catalogItemId,startsAt,endsAt,participantIds}));
   const {trip:updated}=await api<{trip:Trip}>(tripPath(trip.id)+'/quote',json('POST',{version:trip.version,selections}));
   onUpdate(updated);onClose();
  }catch(error){setError((error as Error).message)}
  finally{setBusy(false)}
 }
 return <Dialog open={open} onClose={onClose} fullWidth maxWidth="sm">
  <DialogTitle>Рассчитать по каталогу</DialogTitle>
  <DialogContent>
   {services===null&&!error?<Typography>Загружаем каталог…</Typography>:null}
   {services?.length===0&&<Typography>У турфирмы пока нет услуг в каталоге.</Typography>}
   {!!services?.length&&<Stack spacing={2} sx={{mt:1}}>
    <TextField select label="Услуга" value={chosen} onChange={event=>setChosen(event.target.value)}>
     {services.map(service=><MenuItem key={service.id} value={service.id}>
      {service.title} · {rubles.format(service.price)} {service.pricing==='per_group'?'за группу':'за человека'}
     </MenuItem>)}
    </TextField>
    <Typography variant="caption">Время указывается в часовом поясе устройства.</Typography>
    <TextField type="datetime-local" label="Начало" value={starts} onChange={event=>setStarts(event.target.value)} slotProps={{inputLabel:{shrink:true}}}/>
    <TextField type="datetime-local" label="Окончание" value={ends} onChange={event=>setEnds(event.target.value)} slotProps={{inputLabel:{shrink:true}}}/>
    <div>{group.members.map(member=><FormControlLabel key={member.participantId} label={member.name}
     control={<Checkbox checked={participants.includes(member.participantId)} onChange={(_,checked)=>setParticipants(ids=>checked?[...ids,member.participantId]:ids.filter(id=>id!==member.participantId))}/>}/>)}</div>
    <Button variant="outlined" disabled={items.length>=60||busy} onClick={addItem}>Добавить в смету</Button>
    {items.map((item,index)=><Stack key={index} direction="row" alignItems="center" justifyContent="space-between">
     <Typography>{services.find(service=>service.id===item.catalogItemId)?.title??item.catalogItemId} · {item.participantIds.length} чел.</Typography>
     <Button onClick={()=>setItems(previous=>previous.filter((_,position)=>position!==index))}>Убрать</Button>
    </Stack>)}
   </Stack>}
   {error&&<Alert severity="error" sx={{mt:2}}>{error}</Alert>}
  </DialogContent>
  <DialogActions><Button onClick={onClose}>Закрыть</Button><Button variant="contained" onClick={()=>void quote()} disabled={busy||!items.length}>Рассчитать смету</Button></DialogActions>
 </Dialog>;
}

function QuoteContents({quote,members}:{quote:Quote;members:Member[]}){
 const [titles,setTitles]=useState<Map<string,string>>(new Map());
 useEffect(()=>{
  const controller=new AbortController();
  api<{services:CatalogService[]}>('/catalog',{signal:controller.signal})
   .then(({services})=>{if(!controller.signal.aborted)setTitles(new Map(services.map(service=>[service.id,service.title])))})
   .catch(()=>{/* The priced snapshot remains readable by its catalogue IDs. */});
  return ()=>controller.abort();
 },[quote.version]);
 const memberNames=new Map(members.map(member=>[member.participantId,member.name]));
 return <Stack spacing={1.5} sx={{mt:2}}>
  <Typography variant="subtitle2">Смета · версия {quote.version}</Typography>
  {quote.items.map((item,index)=><div key={index}>
   <Typography variant="body2">{titles.get(item.catalogItemId)??item.catalogItemId} · {total(item.priceKopecks)} {item.pricing==='per_group'?'за группу':'за человека'}</Typography>
   <Typography variant="caption" component="p">{activityTime.format(new Date(item.startsAt))} – {activityTime.format(new Date(item.endsAt))}</Typography>
   <Typography variant="caption" component="p">{item.participantIds.map(id=>memberNames.get(id)??'Участник').join(', ')}</Typography>
  </div>)}
  <Typography>Сумма по каталогу {total(quote.totalKopecks)}</Typography>
 </Stack>;
}

export function TripGroupPanel({trip,group,onGroup,onUpdate,onRefresh}:{trip:Trip;group:TripGroup;onGroup:(group:TripGroup)=>void;onUpdate:(trip:Trip)=>void;onRefresh:()=>void}){
 const [inviteOpen,setInviteOpen]=useState(false);
 const [quoteOpen,setQuoteOpen]=useState(false);
 const [checkoutOpen,setCheckoutOpen]=useState(false);
 const [error,setError]=useState('');
 const [busy,setBusy]=useState(false);
 const [payment,setPayment]=useState<Payment|null>(null);
 const [unknown,setUnknown]=useState(false);
 const owner=group.ownerId===group.currentUserId;
 const isGroup=group.participantIds.length>1;
 const ownShare=(group.order?.shares??group.quote?.shares)?.find(share=>share.participantId===group.currentUserId);
 const approved=group.approvals.some(item=>item.participantId===group.currentUserId&&item.version===group.version);
 const allApproved=group.participantIds.every(id=>group.approvals.some(item=>item.participantId===id&&item.version===group.version));
 const drafting=trip.generationStatus==='queued'||trip.generationStatus==='running';
 const personalPaymentLocked=['creating','pending','unknown','waiting_for_capture','succeeded'].includes(trip.payment?.status??'');
 const canInvite=owner&&!drafting&&!group.order&&!personalPaymentLocked&&(trip.stage==='ready'||trip.stage==='agreed'||trip.stage==='draft');
 const canQuote=owner&&!group.order&&!personalPaymentLocked&&trip.generationStatus==='ready'&&(trip.stage==='ready'||trip.stage==='agreed');
 const orderId=group.order?.orderId;
 const paymentHref=payment?.test?trustedCheckoutUrl(payment.confirmationUrl):null;

 async function run(action:()=>Promise<void>){
  if(busy)return;
  setBusy(true);setError('');
  try{await action()}catch(error){setError((error as Error).message)}finally{setBusy(false)}
 }
 function approve(){return run(async()=>{
  const response=await api<{group:TripGroup}>(tripPath(trip.id)+'/group/approve',json('POST',{version:group.version}));
  onGroup(response.group);
 })}
 function sealOrder(){return run(async()=>{
  const {order,paymentSummary}=await api<{order:Order;paymentSummary:Summary}>(tripPath(trip.id)+'/orders',json('POST',{version:group.version}));
  onGroup({...group,order,paymentSummary});
 })}
 function checkPayment(create=false){
  if(!orderId||create&&(unknown||payment||!ownShare?.amountKopecks))return;
  const path='/orders/'+encodeURIComponent(orderId)+'/payments/me';
  return run(async()=>{
   try{
    const result=await api<PaymentResponse>(path,create?json('POST',{confirmTestPayment:true}):undefined);
    setPayment(result.payment);
    setUnknown(result.payment?.status==='unknown'||result.payment?.status==='creating');
    onGroup({...group,paymentSummary:result.paymentSummary});
   }catch(error){
    if(create)setUnknown(true);
    throw error;
   }
  });
 }

 return <section className="surface">
  <Typography variant="h6">Участники поездки</Typography>
  <Stack spacing={1} sx={{my:2}}>{group.members.map(member=>{
   const share=group.quote?.shares.find(item=>item.participantId===member.participantId);
   const agreed=group.approvals.some(item=>item.participantId===member.participantId&&item.version===group.version);
   return <Stack key={member.participantId} direction="row" gap={1} flexWrap="wrap">
    <Typography>{member.name}{member.participantId===group.currentUserId?' · вы':''}</Typography>
    {share&&<Chip size="small" label={total(share.amountKopecks)}/>}
    {isGroup&&group.quote&&<Chip size="small" label={agreed?'Согласовано':'Ждёт согласия'}/>}
   </Stack>;
  })}</Stack>
  {group.quote&&<QuoteContents quote={group.quote} members={group.members}/>}
  {group.paymentSummary&&<Typography>
   {group.paymentSummary.readyForBooking?'Готово к бронированию. ':'Завершено оплат: '}
   {group.paymentSummary.paidCount} из {group.paymentSummary.expectedCount}. Осталось {total(group.paymentSummary.remainingKopecks)}.
  </Typography>}
  <Stack spacing={1} sx={{mt:2}}>
   {canInvite&&<Button variant="outlined" onClick={()=>setInviteOpen(true)}>Пригласить участника</Button>}
   {canQuote&&<Button variant="outlined" onClick={()=>setQuoteOpen(true)}>Выбрать услуги из каталога</Button>}
   {isGroup&&group.quote&&!group.order&&<Button variant="contained" disabled={approved||busy} onClick={()=>void approve()}>
    {approved?'Вы согласовали свою долю':'Согласовать свою долю'}
   </Button>}
   {owner&&isGroup&&allApproved&&group.quote&&!group.order&&<Button variant="outlined" disabled={busy} onClick={()=>void sealOrder()}>Зафиксировать групповой заказ</Button>}
   {isGroup&&ownShare?.amountKopecks===0&&<Typography>Оплата не требуется</Typography>}
   {isGroup&&orderId&&ownShare&&ownShare.amountKopecks>0&&<Button variant="outlined" onClick={()=>{setCheckoutOpen(true);void checkPayment()}}>Тестовая оплата моей доли</Button>}
   <Button disabled={busy} onClick={onRefresh}>Обновить группу</Button>
  </Stack>
  {error&&!checkoutOpen&&<Alert severity="error" sx={{mt:2}}>{error}</Alert>}
  <InviteDialog tripId={trip.id} open={inviteOpen} onClose={()=>setInviteOpen(false)}/>
  <CatalogQuoteDialog trip={trip} group={group} open={quoteOpen} onClose={()=>setQuoteOpen(false)} onUpdate={onUpdate}/>
  <Dialog open={checkoutOpen} onClose={()=>setCheckoutOpen(false)} fullWidth maxWidth="sm">
   <DialogTitle>Тестовая оплата моей доли</DialogTitle>
   <DialogContent>
    <Typography>Ваша доля {total(ownShare?.amountKopecks??0)}. Бронирование этим действием не выполняется.</Typography>
    {unknown&&<Alert severity="warning">Требуется сверка результата. Повторное создание недоступно.</Alert>}
    {payment?.status==='succeeded'&&<Alert severity="success">Платёж подтверждён сервером</Alert>}
    {payment?.status==='canceled'&&<Alert severity="warning">Платёж отменён</Alert>}
    {error&&<Alert severity="error">{error}</Alert>}
    <Stack spacing={1} sx={{mt:2}}>
     {!unknown&&!payment&&<Button variant="contained" disabled={busy} onClick={()=>void checkPayment(true)}>Подтверждаю создание тестового платежа</Button>}
     {paymentHref&&payment?.status==='pending'&&<Button component="a" href={paymentHref} target="_blank" rel="noopener noreferrer">Открыть страницу тестовой оплаты</Button>}
     <Button aria-disabled={busy} onClick={()=>void checkPayment()}>Сверить оплату</Button>
    </Stack>
   </DialogContent>
   <DialogActions><Button onClick={()=>setCheckoutOpen(false)}>Закрыть</Button></DialogActions>
  </Dialog>
 </section>;
}
