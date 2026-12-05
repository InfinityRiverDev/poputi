import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { writeFile } from 'node:fs/promises';
const client = new Client({name:'poputi-verification',version:'0.1.0'});
try {
 const transport = new StreamableHTTPClientTransport(new URL('https://mcp.yookassa.ru/hackathon'),{requestInit:{headers:{Authorization:`Bearer ${process.env.YOOKASSA_MCP_TOKEN}`}}});
 await client.connect(transport);
 const result = await client.listTools();
 await writeFile('schemas.json',JSON.stringify(result,null,2));
 console.log(JSON.stringify(result,null,2));
} catch(e) { console.error(e.name, String(e.message).replaceAll(process.env.YOOKASSA_MCP_TOKEN||'__missing__','[REDACTED]')); process.exitCode=1; }
finally { await client.close(); }
