/** The console renders only screenshots and forwards input; remote page code never runs here. */
export function browserConsole(input: {
  previewUrl: string;
  streamUrl: string;
  navigateUrl: string;
  initialUrl?: string;
}) {
  const json = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");
  const preview = json(input.previewUrl);
  const stream = json(input.streamUrl);
  const navigate = json(input.navigateUrl);
  const initialUrl = json(input.initialUrl ?? "");
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>HyperCode Browser</title><style>
:root{color-scheme:light;--bg:#f7f8fa;--panel:#fff;--line:#e3e8ec;--text:#152126;--muted:#67727a;--accent:#0f6fd1;--ok:#1f8a5b;--warn:#9a6a12;--err:#a13c32}
*{box-sizing:border-box}html,body{margin:0;height:100%}body{background:var(--bg);color:var(--text);font:14px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;display:flex;flex-direction:column;min-height:0}
header{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;background:var(--panel);border-bottom:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:8px;font-weight:650;letter-spacing:-.01em}.dot{width:9px;height:9px;border-radius:50%;background:#aab4bb;flex:none}
.brand .dot{background:var(--accent)}.status{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--muted);min-width:0}.status i{width:7px;height:7px;border-radius:50%;background:#aab4bb;flex:none}
.status.live{color:var(--ok)}.status.live i{background:var(--ok);box-shadow:0 0 0 3px rgba(31,138,91,.14)}.status.warn{color:var(--warn)}.status.warn i{background:#d59a26}.status.off{color:var(--err)}.status.off i{background:var(--err)}
.address{display:flex;gap:6px;padding:8px 10px;background:var(--panel);border-bottom:1px solid var(--line)}
input{font:inherit;color:inherit;border:1px solid var(--line);background:#f2f5f7;border-radius:10px;padding:8px 10px;min-height:36px;min-width:0;flex:1;outline:none}
input:focus{border-color:#8dbbe8;background:#fff;box-shadow:0 0 0 3px rgba(15,111,209,.12)}
button{font:inherit;border:1px solid var(--line);background:var(--panel);color:var(--text);border-radius:10px;padding:7px 11px;min-height:36px;cursor:pointer;white-space:nowrap}
button:hover{background:#eef6fd;border-color:#c7dff5}button:active{transform:translateY(1px)}button:disabled{opacity:.5;cursor:default;transform:none}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}button.primary:hover{background:#0c5fb5}
#error{margin:8px 10px 0;padding:9px 11px;border-radius:10px;background:#fdf0ee;color:var(--err);font-size:12px;word-break:break-word}#error:empty{display:none}
#stage{position:relative;margin:8px 10px 0;border-radius:12px;overflow:hidden;background:#0d1014;border:1px solid var(--line);aspect-ratio:16/10;flex:none}
#screen{display:block;width:100%;height:100%;object-fit:contain;cursor:crosshair;user-select:none;-webkit-user-drag:none;touch-action:none;background:#0d1014}
#screen.waiting{opacity:.55}#loading{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#dfe6eb;font-size:12px;gap:8px;pointer-events:none}
.spinner{width:15px;height:15px;border-radius:50%;border:2px solid rgba(255,255,255,.28);border-top-color:#fff;animation:spin .8s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}
.tools{padding:8px 10px 0;display:flex;flex-direction:column;gap:7px}
.typing{display:flex;gap:6px}.typing input{flex:1}
nav{display:flex;gap:6px;flex-wrap:wrap}nav button{font-size:12px;padding:5px 9px;min-height:32px;border-radius:16px;background:#f2f5f7}
footer{padding:8px 12px 12px;color:var(--muted);font-size:11.5px;line-height:1.45}
@media(max-width:420px){.brand span.name{display:none}.address{padding:6px 8px}.tools{padding:7px 8px 0}#stage{margin:7px 8px 0}}
</style>
<header><div class="brand"><span class="dot"></span><span class="name">HyperCode Browser</span></div><span id="status" class="status" role="status"><i></i>Connecting…</span></header>
<form id="address" class="address"><input id="url" aria-label="Browser address" placeholder="https://example.com" autocomplete="off" autocapitalize="none" spellcheck="false"><button id="go" type="submit">Go</button></form>
<div id="error" role="alert"></div>
<div id="stage"><img id="screen" class="waiting" alt="Live browser session. Click or tap to interact." draggable="false"><div id="loading"><span class="spinner"></span>Connecting to browser…</div></div>
<section class="tools">
<form id="typing" class="typing"><input id="text" aria-label="Text to type in browser" placeholder="Click a field, then type here" autocomplete="off" autocapitalize="none" spellcheck="false"><button id="send" class="primary" type="submit">Send</button></form>
<nav aria-label="Browser keyboard"><button type="button" data-key="Enter">Enter ↵</button><button type="button" data-key="Tab">Tab ⇥</button><button type="button" data-key="Escape">Esc</button><button type="button" data-key="Backspace">Delete ⌫</button><button type="button" id="up">Scroll ↑</button><button type="button" id="down">Scroll ↓</button></nav>
</section>
<footer id="hint">Click or tap the page to interact. Use the field above to type into the selected field. Sign-ins stay in this private browser session; HyperCode never sees your password. Close this view and tell HyperCode to continue.</footer>
<script>
const previewUrl=${preview},streamUrl=${stream},navigateUrl=${navigate},consoleUrl=location.href;
const screenEl=document.querySelector('#screen'),stageEl=document.querySelector('#stage'),loadingEl=document.querySelector('#loading'),statusEl=document.querySelector('#status'),errorEl=document.querySelector('#error'),field=document.querySelector('#text'),urlField=document.querySelector('#url'),goButton=document.querySelector('#go');
urlField.value=${initialUrl};
let streamLive=false,streamAttempt=0,streamRetry=0,streamController=null,snapshotUrl=null,disabled=false,chain=Promise.resolve(),wheelDelta=0,wheelTimer=0;
function setStatus(text,kind){statusEl.className='status'+(kind?' '+kind:'');statusEl.lastChild.textContent=text;}
function showError(message){errorEl.textContent=message||'';}
function showFrame(src){screenEl.src=src;screenEl.classList.remove('waiting');loadingEl.style.display='none';}
async function postJson(url,body,timeoutMs){
  const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(timeoutMs||45000)});
  const payload=await response.json().catch(function(){return {};});
  if(!response.ok){const raw=payload&&payload.error;throw new Error(typeof raw==='string'?raw:(raw&&raw.message)||'Browser action failed.');}
  return payload;
}
function act(body){
  chain=chain.then(async function(){
    try{await postJson(consoleUrl,body,45000);}catch(e){showError(e.message||String(e));}
  });
  return chain;
}
function mapPoint(event){
  const r=screenEl.getBoundingClientRect();if(!r.width||!r.height)return null;
  const scale=Math.min(r.width/1280,r.height/800),w=1280*scale,h=800*scale,left=r.left+(r.width-w)/2,top=r.top+(r.height-h)/2;
  const x=Math.floor((event.clientX-left)/w*1280),y=Math.floor((event.clientY-top)/h*800);
  if(x<0||x>=1280||y<0||y>=800)return null;return {x:x,y:y};
}
screenEl.addEventListener('click',function(event){const point=mapPoint(event);if(point){showError('');act({type:'click',x:point.x,y:point.y});}});
function flushWheel(){clearTimeout(wheelTimer);wheelTimer=0;if(Math.abs(wheelDelta)<1)return;const delta=Math.max(-5000,Math.min(5000,Math.round(wheelDelta)));wheelDelta=0;act({type:'scroll',deltaY:delta});}
stageEl.addEventListener('wheel',function(event){event.preventDefault();wheelDelta+=event.deltaY;if(Math.abs(wheelDelta)>=120)flushWheel();else if(!wheelTimer)wheelTimer=setTimeout(flushWheel,120);},{passive:false});
document.querySelector('#typing').addEventListener('submit',function(event){event.preventDefault();const value=field.value;if(!value)return;field.value='';showError('');act({type:'text',text:value});});
document.querySelectorAll('[data-key]').forEach(function(button){button.addEventListener('click',function(){showError('');act({type:'key',key:button.dataset.key});});});
document.querySelector('#up').addEventListener('click',function(){act({type:'scroll',deltaY:-600});});
document.querySelector('#down').addEventListener('click',function(){act({type:'scroll',deltaY:600});});
document.querySelector('#address').addEventListener('submit',async function(event){
  event.preventDefault();if(disabled)return;let target=urlField.value.trim();if(!target)return;
  if(!/^[a-z][a-z0-9+.-]*:/i.test(target))target='https://'+target;
  disabled=true;goButton.disabled=true;showError('');setStatus('Loading page…','warn');
  try{const result=await postJson(navigateUrl,{url:target},90000);if(result&&result.url)urlField.value=result.url;setStatus(streamLive?'Live · click or tap the page':'Connecting…',streamLive?'live':'');if(!streamLive)connectStream();}
  catch(e){showError(e.message||String(e));setStatus(streamLive?'Live':'Reconnecting…',streamLive?'live':'');}
  finally{disabled=false;goButton.disabled=false;}
});
function handleStreamChunk(chunk){
  let event='message',payload='';
  chunk.split(/\\r?\\n/).forEach(function(line){if(line.startsWith('event:'))event=line.slice(6).trim();else if(line.startsWith('data:'))payload+=(payload?'\\n':'')+line.slice(5).trim();});
  if(event==='frame'&&payload){if(snapshotUrl){URL.revokeObjectURL(snapshotUrl);snapshotUrl=null;}streamAttempt=0;setStatus('Live · click or tap the page','live');showFrame('data:image/jpeg;base64,'+payload);}
  else if(event==='error'&&payload){try{const parsed=JSON.parse(payload);if(parsed&&parsed.message)showError(parsed.message);}catch(_e){}}
}
async function connectStream(){
  clearTimeout(streamRetry);if(streamController)streamController.abort();
  const controller=new AbortController();streamController=controller;setStatus('Connecting…');
  try{
    const response=await fetch(streamUrl,{headers:{Accept:'text/event-stream'},cache:'no-store',signal:controller.signal});
    if(!response.ok||!response.body)throw new Error('Stream unavailable');
    streamLive=true;const reader=response.body.getReader(),decoder=new TextDecoder();let buffer='';
    for(;;){const part=await reader.read();if(part.done)break;buffer+=decoder.decode(part.value,{stream:true});let boundary=buffer.indexOf('\\n\\n');while(boundary>=0){handleStreamChunk(buffer.slice(0,boundary));buffer=buffer.slice(boundary+2);boundary=buffer.indexOf('\\n\\n');}}
    throw new Error('Stream ended');
  }catch(_e){
    if(controller.signal.aborted)return;streamLive=false;setStatus('Reconnecting…','warn');
    const delay=Math.min(5000,800*Math.pow(1.6,Math.min(streamAttempt++,4)));
    streamRetry=setTimeout(connectStream,delay);
  }
}
async function pollPreview(){
  if(streamLive||document.hidden)return;
  try{
    const response=await fetch(previewUrl,{cache:'no-store',signal:AbortSignal.timeout(20000)});
    if(!response.ok)throw new Error(response.status===401?'Session access expired. Reopen the browser from HyperCode.':'Browser disconnected. Reopen the session from HyperCode.');
    const blob=await response.blob(),next=URL.createObjectURL(blob);
    await new Promise(function(resolve,reject){const probe=new Image();probe.onload=resolve;probe.onerror=function(){URL.revokeObjectURL(next);reject(new Error('The browser preview could not be displayed.'));};probe.src=next;});
    if(snapshotUrl)URL.revokeObjectURL(snapshotUrl);snapshotUrl=next;showFrame(next);if(!streamLive)setStatus('Preview · reconnecting live view…','warn');
  }catch(e){if(!streamLive)setStatus('Disconnected','off');showError(e.message||String(e));}
}
document.addEventListener('visibilitychange',function(){if(!document.hidden&&!streamLive)connectStream();});
window.addEventListener('pagehide',function(){if(streamController)streamController.abort();clearTimeout(streamRetry);if(snapshotUrl)URL.revokeObjectURL(snapshotUrl);});
pollPreview();connectStream();setInterval(pollPreview,1800);
</script></html>`;
}
