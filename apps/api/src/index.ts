import dotenv from 'dotenv';
import {createApp} from './app.js';
import {registerPaymentRoutes} from './payments.js';
dotenv.config({path:new URL('../../../.env',import.meta.url)});
const app=await createApp({logger:true,registerExtraRoutes:registerPaymentRoutes});
try{await app.listen({port:Number(process.env.PORT??process.env.API_PORT??3001),host:'127.0.0.1'})}catch{process.stderr.write('API startup failed. Check configuration and database connectivity.\n');await app.close();process.exitCode=1}
for(const signal of ['SIGINT','SIGTERM'] as const)process.on(signal,()=>{void app.close().then(()=>process.exit(0))});
