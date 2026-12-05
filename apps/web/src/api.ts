export class ApiError extends Error{constructor(message:string,public status:number,public code?:string){super(message);this.name='ApiError'}}
export async function api<T>(path:string,options:RequestInit={}):Promise<T>{
 const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),25000);
 try{
  const response=await fetch('/api'+path,{credentials:'same-origin',...options,signal:options.signal||controller.signal,headers:{...(options.body?{'Content-Type':'application/json'}:{}),...options.headers}});
  const data=await response.json().catch(()=>null);
  if(!response.ok)throw new ApiError(data?.error?.message||`Не удалось выполнить запрос (${response.status}). Попробуйте позже.`,response.status,data?.error?.code);
  return data as T;
 }catch(e){if(e instanceof DOMException&&e.name==='AbortError')throw new Error('Сервис не ответил вовремя. Проверьте результат операции перед повтором.');throw e}finally{clearTimeout(timeout)}
}
export const json=(method:string,body:unknown={}):RequestInit=>({method,body:JSON.stringify(body)});
