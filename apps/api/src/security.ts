import {randomBytes,scrypt as scryptCallback,timingSafeEqual,createHash} from 'node:crypto';
const scrypt=(password:string,salt:string,keylen:number,options:{N:number;r:number;p:number;maxmem:number})=>new Promise<Buffer>((resolve,reject)=>scryptCallback(password,salt,keylen,options,(error,key)=>error?reject(error):resolve(key)));
export async function hashPassword(password:string){const salt=randomBytes(16).toString('hex');const hash=await scrypt(password,salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024}) as Buffer;return `scrypt:32768:8:1:${salt}:${hash.toString('hex')}`}
export async function verifyPassword(password:string,encoded:string){try{const [algorithm,n,r,p,salt,expected]=encoded.split(':');if(algorithm!=='scrypt'||n!=='32768'||r!=='8'||p!=='1'||!salt||!expected)return false;const actual=await scrypt(password,salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024}) as Buffer;const target=Buffer.from(expected,'hex');return target.length===actual.length&&timingSafeEqual(target,actual)}catch{return false}}
export const tokenHash=(value:string)=>createHash('sha256').update(value).digest('hex');
export const randomToken=()=>randomBytes(32).toString('base64url');
