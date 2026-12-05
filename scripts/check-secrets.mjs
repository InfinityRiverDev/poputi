import {execFileSync} from 'node:child_process';
import {readFileSync,existsSync} from 'node:fs';
import {parse} from 'dotenv';
const files=execFileSync('git',['ls-files','--cached','--others','--exclude-standard','-z'],{encoding:'utf8'}).split('\0').filter(Boolean);
const values=existsSync('.env')?parse(readFileSync('.env')):{};
const secrets=Object.entries(values).filter(([key,value])=>/(?:API_KEY|MONGODB_URI|MCP_TOKEN|SESSION_SECRET)/.test(key)&&value.length>=8).map(([,value])=>value);
const problems=[];
for(const f of files){
 if(/(^|\/)\.env(?:\.|$)/.test(f)&&!f.endsWith('.env.example'))problems.push(f);
 let content;try{content=readFileSync(f,'utf8')}catch{continue}
 if(secrets.some(s=>content.includes(s)))problems.push(f);
 if(/mongodb(?:\+srv)?:\/\/[^\s/:]+:[^\s/@]+@/.test(content)&&!f.endsWith('.env.example'))problems.push(f);
 if(/\bsk-[a-zA-Z0-9]{20,}\b/.test(content))problems.push(f);
}
if(problems.length){console.error('Potential secrets in tracked files:',[...new Set(problems)].join(', '));process.exit(1)}
console.log(`Secret scan passed for ${files.length} project files (tracked and non-ignored untracked).`);
