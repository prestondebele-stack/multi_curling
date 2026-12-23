// Self-play for the bot's position judge (see the network in bot-engine.js).
// 1. node tools/bot-training/selfplay.js "$PWD" none 100 0 g1.json     (seconds, replies)
// 2. python tools/bot-training/train.py net.json g1.json               (needs numpy)
// 3. Repeat 1 with net.json instead of none, train on both files, then paste
//    the result into bot-engine.js as `let net = {...}`.
const {Worker,isMainThread,workerData,parentPort}=require('worker_threads');const fs=require('fs');
if(isMainThread){const [,,repo,net,sec,rep,out]=process.argv;const rows=[];let done=0;const K=8;for(let i=0;i<K;i++){const w=new Worker(__filename,{workerData:{repo,net,sec:+sec,rep:+rep,seed:i}});w.on('message',m=>rows.push(...m));w.on('error',e=>{console.error(e);process.exit(1)});w.on('exit',()=>{if(++done===K){fs.writeFileSync(out,JSON.stringify(rows));const ends=rows.length/15;const h={};for(let i=0;i<rows.length;i+=15)h[rows[i][1]]=(h[rows[i][1]]||0)+1;console.log('ends',ends,'hammer pts %',Object.keys(h).sort((a,b)=>a-b).map(k=>k+':'+(100*h[k]/ends).toFixed(1)).join(' '));}});}}
else{const {repo,net,sec,rep}=workerData;const E=require(repo+'/bot-engine.js');if(net!=='none')E.setNet(JSON.parse(fs.readFileSync(net)));
E.LEVELS.gen={tries:7,finalists:4,replies:rep,pickFrom:1};const t0=Date.now();const sk=[E.SKILL.medium,E.SKILL.hard];
while(Date.now()-t0<sec*1000){const hammer=Math.random()<.5?0:1;const endsLeft=1+Math.floor(Math.random()*6);const d=Math.max(-4,Math.min(4,Math.round((Math.random()+Math.random()+Math.random()-1.5)*4)));const score=[Math.max(0,d),Math.max(0,-d)];const skill=[sk[Math.random()<.5?0:1],sk[Math.random()<.5?0:1]];let b=[];const recs=[];
for(let th=0;th<16;th++){const team=(th%2===0)?1-hammer:hammer;const r=E.thinkNow({board:b,team,hammer,thrown:th,score,endsLeft},{level:'gen',skill:skill[team],oppSkill:skill[1-team]});let s=r.shot;if(Math.random()<.1)s=r.ranked[Math.floor(Math.random()*r.ranked.length)].shot;b=E.play(b,team,th,E.withError(s,E.throwError(skill[team])));if(th<15)recs.push(E.features(b,hammer,th+1).map(v=>+v.toFixed(3)));}
const pts=Math.max(-5,Math.min(5,E.countEnd(b,hammer)));parentPort.postMessage(recs.map(f=>[f,pts]));}}
