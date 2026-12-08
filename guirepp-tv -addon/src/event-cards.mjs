import { decode, encode, convertIndexedToRgb } from "fast-png";
import {initWasm, Resvg} from "@resvg/resvg-wasm";
let wasmModule, wasmReady;
export function configureCardSvgRenderer(module) { wasmModule = module; }

const WIDTH = 480, HEIGHT = 270;
const cardOf = event => event?.entries?.find(e => e.provider === "brflixtv" && e.card)?.card;
export function eventPoster(event, origin = "") {
  return event && origin
    ? `${origin}/event-card/${encodeURIComponent(event.id)}.png?v=4&live=${event.isLive ? 1 : 0}`
    : event?.poster;
}

// Small bitmap font keeps PNG generation portable in Workers, without browser/fonts.
const FONT = Object.fromEntries(Object.entries({
  A:[14,17,17,31,17,17,17],B:[30,17,17,30,17,17,30],C:[15,16,16,16,16,16,15],
  D:[30,17,17,17,17,17,30],E:[31,16,16,30,16,16,31],F:[31,16,16,30,16,16,16],
  G:[15,16,16,23,17,17,15],H:[17,17,17,31,17,17,17],I:[31,4,4,4,4,4,31],
  J:[7,2,2,2,18,18,12],K:[17,18,20,24,20,18,17],L:[16,16,16,16,16,16,31],
  M:[17,27,21,21,17,17,17],N:[17,25,21,19,17,17,17],O:[14,17,17,17,17,17,14],
  P:[30,17,17,30,16,16,16],Q:[14,17,17,17,21,18,13],R:[30,17,17,30,20,18,17],
  S:[15,16,16,14,1,1,30],T:[31,4,4,4,4,4,4],U:[17,17,17,17,17,17,14],
  V:[17,17,17,17,17,10,4],W:[17,17,17,21,21,21,10],X:[17,17,10,4,10,17,17],
  Y:[17,17,10,4,4,4,4],Z:[31,1,2,4,8,16,31],
  0:[14,17,19,21,25,17,14],1:[4,12,4,4,4,4,14],2:[14,17,1,2,4,8,31],
  3:[30,1,1,14,1,1,30],4:[2,6,10,18,31,2,2],5:[31,16,16,30,1,1,30],
  6:[14,16,16,30,17,17,14],7:[31,1,2,4,8,8,8],8:[14,17,17,14,17,17,14],
  9:[14,17,17,15,1,1,14],'-':[0,0,0,31,0,0,0],'.':[0,0,0,0,0,12,12]
}));

export function renderEventCard(homeBytes, awayBytes, card, isLive) {
  const data = new Uint8Array(WIDTH * HEIGHT * 4);
  function pixel(x,y,color) {
    if (x<0 || y<0 || x>=WIDTH || y>=HEIGHT) return;
    data.set([...color,255],(y*WIDTH+x)*4);
  }
  // Opaque dark background, shared by all cards.
  new Uint32Array(data.buffer).fill(0xff101010);
  function text(value,cx,y,scale,maxLength) {
    let str=String(value).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toUpperCase();
    if(str.length>maxLength) str=str.slice(0,maxLength-2)+'..';
    const left=Math.round(cx-(str.length*6-1)*scale/2);
    [...str].forEach((ch,i)=>(FONT[ch]||[]).forEach((row,dy)=>{
      for(let dx=0;dx<5;dx++) if(row & (1<<(4-dx))) {
        for(let sy=0;sy<scale;sy++) for(let sx=0;sx<scale;sx++) pixel(left+(i*6+dx)*scale+sx,y+dy*scale+sy,[255,255,255]);
      }
    }));
  }
  function logo(bytes,cx) {
    let png=decode(bytes);
    if(png.palette) png={...png,data:convertIndexedToRgb(png),channels:png.palette[0].length,depth:8};
    if(png.width>1024 || png.height>1024) throw new Error('Logo too large');
    const factor=108/Math.max(png.width,png.height);
    const w=Math.round(png.width*factor),h=Math.round(png.height*factor);
    const left=Math.round(cx-w/2),top=Math.round(126-h/2);
    for(let y=0;y<h;y++) for(let x=0;x<w;x++) {
      const i=(Math.min(png.height-1,Math.floor(y/factor))*png.width+Math.min(png.width-1,Math.floor(x/factor)))*png.channels;
      const v=c=>png.data[i+c]/(png.depth===16?257:1);
      const alpha=(png.channels===2?v(1):png.channels===4?v(3):255)/255;
      const dest=((top+y)*WIDTH+left+x)*4;
      for(let c=0;c<3;c++) data[dest+c]=Math.round((png.channels<3?v(0):v(c))*alpha+data[dest+c]*(1-alpha));
    }
  }
  if (card.eventTitle) {
    text(card.competition || 'ESPORTE AO VIVO',240,48,2,34);
    const words=String(card.eventTitle).split(/\s+/), lines=[''];
    for (const word of words) {
      const last=lines.length-1;
      if ((lines[last]+' '+word).trim().length>24 && lines[last]) lines.push(word);
      else lines[last]=(lines[last]+' '+word).trim();
    }
    lines.slice(0,3).forEach((line,i)=>text(line,240,96+i*30,3,24));
    return encode({width:WIDTH,height:HEIGHT,channels:4,data},{zlib:{level:1}});
  }
  for (const [bytes,cx,name] of [[homeBytes,112,card.homeName],[awayBytes,368,card.awayName]]) {
    try { if (!bytes) throw new Error('Missing logo'); logo(bytes,cx); }
    catch { text(name || 'EVENTO',cx,112,3,11); }
  }
  for(let y=116;y<143;y++) for(let x=213;x<267;x++) {
    const dx=Math.max(0,226-x,x-253),dy=y-129;
    if(dx*dx+dy*dy<=14*14) pixel(x,y,isLive?[239,52,52]:[43,157,234]);
  }
  text('VS',240,123,2,2);
  text(card.homeName,112,195,2,17); text(card.awayName,368,195,2,17);
  return encode({width:WIDTH,height:HEIGHT,channels:4,data},{zlib:{level:1}});
}

async function loadLogo(raw) {
  const url=new URL(raw);
  // Only logo CDNs observed in BRFlix's agenda. Never offer an arbitrary fetch proxy.
  if(url.protocol!=='https:' || !['imagecache.365scores.com','a.espncdn.com','superflixapi.boats','upload.wikimedia.org'].includes(url.hostname)) throw new Error('Unsupported logo host');
  // The site displays small crests; avoid decoding unnecessarily large HD logos.
  url.pathname=url.pathname.replace(/w_\d+,h_\d+/g,"w_108,h_108").replace(/dpr_\d+/g,"dpr_1").replace(/\/\d+px-/g,"/250px-");
  const res=await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(8000)});
  if(!res.ok) throw new Error(`Logo HTTP ${res.status}`);
  const bytes=new Uint8Array(await res.arrayBuffer());
  if(bytes.length>512000) throw new Error('Logo too large');
  if (/\.svg$/i.test(url.pathname) || /image\/svg/i.test(res.headers.get('content-type') || '')) {
    if (!wasmModule) throw new Error('SVG renderer unavailable');
    await (wasmReady ||= initWasm(wasmModule));
    const svg = new Resvg(bytes, {fitTo:{mode:'width',value:108},font:{loadSystemFonts:false}});
    let rendered;
    try {
      if (!svg.width || !svg.height || svg.width>4096 || svg.height>4096 || svg.height/svg.width>4) throw new Error('Logo too large');
      rendered=svg.render();
      return rendered.asPng();
    } finally { rendered?.free(); svg.free(); }
  }
  const png=decode(bytes);
  if(png.width>1024 || png.height>1024) throw new Error("Logo too large");
  return bytes;
}

async function loadPoster(raw) {
  const url=new URL(raw);
  if(url.protocol!=='https:' || !['superflixapi.boats','boraflix.rest','reidosembeds.lat','imagecache.365scores.com','a.espncdn.com'].includes(url.hostname)) throw new Error('Unsupported poster host');
  const res=await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(8000)});
  if(!res.ok) throw new Error(`Poster HTTP ${res.status}`);
  const bytes=new Uint8Array(await res.arrayBuffer());
  if(bytes.length>2000000) throw new Error('Poster too large');
  // Bound PNG dimensions before decoding; reject HTML error pages even if marked image/png.
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if(bytes.length<24 || view.getUint32(0)!==0x89504e47 || view.getUint32(4)!==0x0d0a1a0a || view.getUint32(16)>2048 || view.getUint32(20)>2048) throw new Error('Unsupported poster image');
  decode(bytes);
  return bytes;
}

export async function eventCardResponse(request,event) {
  if(!event) return new Response('Event card unavailable',{status:404});
  const names=String(event.title || 'Evento esportivo').split(/\s+x\s+/i);
  const teamCard=cardOf(event);
  const card=teamCard || {homeName:names[0],awayName:names[1] || event.competition || 'AO VIVO',eventTitle:names.length===1 ? event.title : null,competition:event.competition};
  const edge=globalThis.caches?.default;
  const key=new Request(request.url);
  const cached=await edge?.match(key);
  if(cached) return cached;
  if (!teamCard && event.poster) {
    try {
      const bytes=await loadPoster(event.poster);
      const response=new Response(bytes,{headers:{'Content-Type':'image/png','Cache-Control':'public, max-age=86400','Access-Control-Allow-Origin':'*'}});
      await edge?.put(key,response.clone());
      return response;
    } catch { /* A failed external poster gets the generated card below. */ }
  }
  const logos=await Promise.allSettled([card.homeLogo,card.awayLogo].map(loadLogo));
  const [home,away]=logos.map(r=>r.status==='fulfilled' ? r.value : null);
  const png=renderEventCard(home,away,card,event.isLive);
  // Failed upstream images get a readable card and a short cache, allowing recovery.
  const ttl=home && away ? 86400 : 300;
  const response=new Response(png,{headers:{'Content-Type':'image/png','Cache-Control':`public, max-age=${ttl}`,'Access-Control-Allow-Origin':'*'}});
  await edge?.put(key,response.clone());
  return response;
}
