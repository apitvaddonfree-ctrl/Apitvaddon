import { decode, encode, convertIndexedToRgb } from "fast-png";
import {initWasm, Resvg} from "@resvg/resvg-wasm";
import { USER_AGENT } from "./http.mjs";
let wasmModule, wasmReady;
export function configureCardSvgRenderer(module) { wasmModule = module; }

const WIDTH = 480, HEIGHT = 270;
const ALLOWED_LOGO_HOSTS = new Set([
  "imagecache.365scores.com",
  "a.espncdn.com",
  "superflixapi.boats",
  "superflixapi.my",
  "boraflix.rest",
  "reidosembeds.lat",
  "upload.wikimedia.org"
]);
const ALLOWED_POSTER_HOSTS = new Set([
  "superflixapi.boats",
  "superflixapi.my",
  "boraflix.rest",
  "reidosembeds.lat",
  "imagecache.365scores.com",
  "a.espncdn.com",
  "i.imgur.com"
]);

function cardOf(event) {
  const cards = (event?.entries || []).map(e => e?.card).filter(Boolean);
  if (!cards.length) return null;
  const full = cards.find(c => c.homeLogo && c.awayLogo);
  if (full) return full;
  const merged = { ...cards[0] };
  for (const c of cards.slice(1)) {
    if (!merged.homeLogo && c.homeLogo) merged.homeLogo = c.homeLogo;
    if (!merged.awayLogo && c.awayLogo) merged.awayLogo = c.awayLogo;
    if (!merged.homeName && c.homeName) merged.homeName = c.homeName;
    if (!merged.awayName && c.awayName) merged.awayName = c.awayName;
  }
  return merged;
}

export function eventPoster(event, origin = "") {
  return event && origin
    ? `${origin}/event-card/${encodeURIComponent(event.id)}.png?v=7&live=${event.isLive ? 1 : 0}`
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
  9:[14,17,17,15,1,1,14],'-':[0,0,0,31,0,0,0],'.':[0,0,0,0,0,12,12],'(':[2,4,8,8,8,4,2],')':[8,4,2,2,2,4,8],'/':[1,2,2,4,8,8,16]
}));

const CARD_THEMES = {
  football: { center: [14, 134, 238], edge: [5, 36, 108], accent: [74, 198, 255] },
  basketball: { center: [26, 76, 198], edge: [11, 18, 66], accent: [255, 162, 46] },
  volleyball: { center: [12, 124, 194], edge: [9, 31, 84], accent: [64, 224, 208] },
  american: { center: [14, 110, 146], edge: [6, 34, 62], accent: [72, 224, 152] },
  hockey: { center: [18, 114, 206], edge: [7, 29, 76], accent: [130, 226, 255] },
  combat: { center: [164, 26, 52], edge: [34, 7, 20], accent: [255, 110, 110] },
  motorsport: { center: [142, 24, 42], edge: [18, 22, 38], accent: [255, 196, 54] },
  tennis: { center: [18, 124, 92], edge: [8, 38, 34], accent: [192, 244, 76] },
  baseball: { center: [22, 74, 158], edge: [10, 22, 56], accent: [248, 86, 86] },
  golf: { center: [16, 122, 86], edge: [6, 36, 28], accent: [122, 236, 164] }
};

export function resolveSportMeta(card) {
  const norm = (v) => String(v || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  const explicit = norm(card?.sport);
  const ctx = norm([card?.sport, card?.competition, card?.homeName, card?.awayName, card?.eventTitle].filter(Boolean).join(" "));

  if (/\b(nba|nbb|wnba|euroliga|euroleague|eurocup|acb|ncaab|ncaaw|fiba|lbf|nbl|bcla|basquete|basketball)\b/.test(ctx)) {
    return { label: "BASQUETE", theme: CARD_THEMES.basketball };
  }
  if (/\b(volei|volley|volleyball|superliga|vnl|cev)\b/.test(ctx)) {
    return { label: "VOLEI", theme: CARD_THEMES.volleyball };
  }
  if (/\b(nfl|ncaaf|cfb|xfl|ufl|cfl|super\s*bowl|futebol\s*americano|american[\s_-]*football)\b/.test(ctx)) {
    return { label: "FUT. AMERICANO", theme: CARD_THEMES.american };
  }
  if (/\b(nhl|ahl|khl|iihf|hoquei|ice[\s_-]*hockey|hockey)\b/.test(ctx)) {
    return { label: "HOQUEI", theme: CARD_THEMES.hockey };
  }
  if (/\b(ufc|mma|bellator|pfl|jungle\s*fight)\b/.test(ctx)) {
    return { label: "UFC / MMA", theme: CARD_THEMES.combat };
  }
  if (/\b(boxe|boxing)\b/.test(ctx)) {
    return { label: "BOXE", theme: CARD_THEMES.combat };
  }
  if (/\b(wwe|aew|luta|lutas|combate|kickboxing|muay\s*thai)\b/.test(ctx)) {
    return { label: "LUTAS", theme: CARD_THEMES.combat };
  }
  if (/\b(f1|f2|f3|formula\s*1|motogp|nascar|indycar|stock\s*car|wec|wrc|automobilismo|motorsport)\b/.test(ctx)) {
    return { label: "AUTOMOBILISMO", theme: CARD_THEMES.motorsport };
  }
  if (/\b(atp|wta|grand\s*slam|roland\s*garros|wimbledon|us\s*open|australian\s*open|davis\s*cup|tenis|tennis)\b/.test(ctx)) {
    return { label: "TENIS", theme: CARD_THEMES.tennis };
  }
  if (/\b(mlb|npb|kbo|beisebol|baseball|world\s*series)\b/.test(ctx)) {
    return { label: "BEISEBOL", theme: CARD_THEMES.baseball };
  }
  if (/\b(pga|lpga|liv\s*golf|ryder\s*cup|golfe|golf)\b/.test(ctx)) {
    return { label: "GOLFE", theme: CARD_THEMES.golf };
  }
  if (/\b(futsal|lnf)\b/.test(ctx)) {
    return { label: "FUTSAL", theme: CARD_THEMES.football };
  }
  if (/\b(handebol|handball|ehf)\b/.test(ctx)) {
    return { label: "HANDEBOL", theme: CARD_THEMES.volleyball };
  }
  if (/\b(rugby|six\s*nations)\b/.test(ctx)) {
    return { label: "RUGBY", theme: CARD_THEMES.american };
  }
  if (/\b(futebol|football|soccer|brasileir|serie\s*[abcd]|copa\s*do\s*brasil|libertadores|sul-?americana|champions|europa\s*league|conference\s*league|premier\s*league|la\s*liga|laliga|bundesliga|ligue\s*1|primeira\s*liga|liga\s*portugal|supercopa|copa\s*del\s*rey|fa\s*cup|carabao|efl|eredivisie|mls|liga\s*mx|paulist|carioca|mineiro|gaucho|nordeste|copinha|eliminatorias|eurocopa|copa\s*america|campeonato|taca)\b/.test(ctx)) {
    return { label: "FUTEBOL", theme: CARD_THEMES.football };
  }
  if (explicit && !/^(esporte|esportes|ao vivo|evento|outros?)$/.test(explicit)) {
    return { label: explicit.toUpperCase().slice(0, 18), theme: CARD_THEMES.football };
  }
  return { label: "ESPORTE", theme: CARD_THEMES.football };
}

export function renderEventCard(homeBytes, awayBytes, card, isLive) {
  const data = new Uint8Array(WIDTH * HEIGHT * 4);
  const clamp = v => v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
  function pixel(x,y,color) {
    if (x<0 || y<0 || x>=WIDTH || y>=HEIGHT) return;
    data.set([...color,255],(y*WIDTH+x)*4);
  }
  function blendPixel(x,y,color,alpha) {
    if (x<0 || y<0 || x>=WIDTH || y>=HEIGHT || alpha<=0) return;
    const idx=(y*WIDTH+x)*4;
    const inv=1-alpha;
    data[idx]=clamp(color[0]*alpha+data[idx]*inv);
    data[idx+1]=clamp(color[1]*alpha+data[idx+1]*inv);
    data[idx+2]=clamp(color[2]*alpha+data[idx+2]*inv);
    data[idx+3]=255;
  }

  // Sports broadcast backdrop: radial stadium glow, symmetric geometric ribbons, and subtle top/bottom scrims.
  const { label: sportLabel, theme } = resolveSportMeta(card);
  const { center, edge, accent } = theme;
  for (let y = 0; y < HEIGHT; y++) {
    const ny = (y - 124) / 170;
    const topScrim = y < 58 ? (1 - y / 58) * 0.28 : 0;
    const botScrim = y > 178 ? ((y - 178) / (HEIGHT - 178)) * 0.56 : 0;
    for (let x = 0; x < WIDTH; x++) {
      const nx = (x - 240) / 290;
      const dist = Math.min(1, Math.sqrt(nx * nx + ny * ny));
      const radial = Math.pow(1 - dist, 1.35);

      let r = edge[0] + (center[0] - edge[0]) * radial;
      let g = edge[1] + (center[1] - edge[1]) * radial;
      let b = edge[2] + (center[2] - edge[2]) * radial;

      // Symmetric angled broadcast panels & crisp accent stripes (inspired by TV sports match graphics).
      const mx = Math.abs(x - 240);
      const diag = mx * 0.92 + y * 0.36;
      let lift = 0;
      if (diag > 96 && diag < 146) lift += 0.08;
      else if (diag > 192 && diag < 238) lift -= 0.09;
      else if (diag > 274 && diag < 304) lift += 0.06;

      // Thin glowing diagonal key lines + closed central geometric diamond outline.
      const lineDist = Math.min(Math.abs(diag - 96), Math.abs(diag - 146), Math.abs(diag - 238));
      const chevDist = Math.abs(mx * 0.78 + Math.abs(y - 132) * 0.86 - 86);
      let stripe = 0;
      if (lineDist < 2.2) stripe = (1 - lineDist / 2.2) * 0.24;
      if (chevDist < 2.0) stripe = Math.max(stripe, (1 - chevDist / 2.0) * 0.18);

      // Soft spotlight halos behind the two team crests so dark and light emblems both stand out.
      const hdx = x - 112, hdy = y - 130;
      const adx = x - 368, ady = y - 130;
      const halo = Math.max(
        Math.max(0, 1 - Math.sqrt(hdx * hdx + hdy * hdy) / 86),
        Math.max(0, 1 - Math.sqrt(adx * adx + ady * ady) / 86)
      );
      const glow = halo * halo * 0.17;

      r = r * (1 + lift) + accent[0] * (stripe + glow);
      g = g * (1 + lift) + accent[1] * (stripe + glow);
      b = b * (1 + lift) + accent[2] * (stripe + glow);

      const shade = 1 - Math.max(topScrim, botScrim);
      const idx = (y * WIDTH + x) * 4;
      data[idx] = clamp(r * shade);
      data[idx + 1] = clamp(g * shade);
      data[idx + 2] = clamp(b * shade);
      data[idx + 3] = 255;
    }
  }

  function text(value,cx,y,scale,maxLength) {
    let str=String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toUpperCase().trim();
    if(!str) return;
    if(str.length>maxLength) str=str.slice(0,maxLength-2)+'..';
    const left=Math.round(cx-(str.length*6-1)*scale/2);
    // Subtle dark shadow behind text guarantees legibility over any broadcast backdrop.
    [...str].forEach((ch,i)=>(FONT[ch]||[]).forEach((row,dy)=>{
      for(let dx=0;dx<5;dx++) if(row & (1<<(4-dx))) {
        for(let sy=0;sy<scale;sy++) for(let sx=0;sx<scale;sx++) {
          const px=left+(i*6+dx)*scale+sx, py=y+dy*scale+sy;
          blendPixel(px+1,py+2,[0,0,0],0.68);
        }
      }
    }));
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
    const left=Math.round(cx-w/2),top=Math.round(134-h/2);
    // Soft drop shadow beneath crest alpha so crests feel grounded on the broadcast backdrop.
    for(let y=0;y<h;y++) for(let x=0;x<w;x++) {
      const i=(Math.min(png.height-1,Math.floor(y/factor))*png.width+Math.min(png.width-1,Math.floor(x/factor)))*png.channels;
      const v=c=>png.data[i+c]/(png.depth===16?257:1);
      const alpha=(png.channels===2?v(1):png.channels===4?v(3):255)/255;
      if (alpha > 0.15) blendPixel(left+x+2,top+y+5,[0,0,0],alpha*0.36);
    }
    for(let y=0;y<h;y++) for(let x=0;x<w;x++) {
      const i=(Math.min(png.height-1,Math.floor(y/factor))*png.width+Math.min(png.width-1,Math.floor(x/factor)))*png.channels;
      const v=c=>png.data[i+c]/(png.depth===16?257:1);
      const alpha=(png.channels===2?v(1):png.channels===4?v(3):255)/255;
      const dest=((top+y)*WIDTH+left+x)*4;
      for(let c=0;c<3;c++) data[dest+c]=Math.round((png.channels<3?v(0):v(c))*alpha+data[dest+c]*(1-alpha));
    }
  }
  function sportPill(label) {
    let str=String(label || 'ESPORTE').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toUpperCase().trim();
    if(str.length>18) str=str.slice(0,16)+'..';
    const textW=(str.length*6-1)*2;
    const halfSpan=Math.round(textW/2)+6;
    const cy=18, r=10;
    const minX=Math.max(8,240-halfSpan-r), maxX=Math.min(WIDTH-8,240+halfSpan+r);
    for(let y=cy-r-1;y<=cy+r+2;y++) for(let x=minX;x<=maxX;x++) {
      const dx=Math.max(0,(240-halfSpan)-x,x-(240+halfSpan));
      const dy=y-cy, d2=dx*dx+dy*dy;
      const sdy=y-(cy+2), sd2=dx*dx+sdy*sdy;
      if(sd2<=r*r && d2>r*r) blendPixel(x,y,[0,0,0],0.32);
      if(d2<=r*r && d2>(r-1.5)*(r-1.5)) blendPixel(x,y,accent,0.72);
      else if(d2<=(r-1.5)*(r-1.5)) blendPixel(x,y,[7,15,34],0.78);
    }
    text(str,240,12,2,18);
  }
  sportPill(sportLabel);
  if (card.eventTitle) {
    text(card.competition || 'ESPORTE AO VIVO',240,46,2,34);
    const words=String(card.eventTitle).split(/\s+/), lines=[''];
    for (const word of words) {
      const last=lines.length-1;
      if ((lines[last]+' '+word).trim().length>24 && lines[last]) lines.push(word);
      else lines[last]=(lines[last]+' '+word).trim();
    }
    lines.slice(0,3).forEach((line,i)=>text(line,240,90+i*30,3,24));
    return encode({width:WIDTH,height:HEIGHT,channels:4,data},{zlib:{level:1}});
  }
  // Place team names ABOVE the crests (below the sport pill) so the player's bottom overlay never hides them.
  for (const [bytes,cx,name] of [[homeBytes,112,card.homeName],[awayBytes,368,card.awayName]]) {
    try {
      if (!bytes) throw new Error('Missing logo');
      text(name,cx,40,2,17);
      logo(bytes,cx);
    } catch {
      text(name || 'EVENTO',cx,126,2,16);
    }
  }
  // Center VS pill with subtle shadow and crisp rim for contrast against any palette.
  for(let y=118;y<152;y++) for(let x=210;x<270;x++) {
    const dx=Math.max(0,226-x,x-253),dy=y-134;
    const d2=dx*dx+dy*dy;
    const sdy=y-137, sd2=dx*dx+sdy*sdy;
    if(sd2<=15*15 && d2>14*14) blendPixel(x,y,[0,0,0],0.35);
    if(d2<=15*15 && d2>13*13) blendPixel(x,y,[255,255,255],isLive?0.35:0.45);
    else if(d2<=13*13) pixel(x,y,isLive?[232,42,54]:[12,24,52]);
  }
  text('VS',240,128,2,2);
  return encode({width:WIDTH,height:HEIGHT,channels:4,data},{zlib:{level:1}});
}

async function loadLogo(raw) {
  if (!raw) throw new Error('Missing logo');
  const url=new URL(raw);
  // Only logo CDNs observed in supported agendas. Never offer an arbitrary fetch proxy.
  if(url.protocol!=='https:' || !ALLOWED_LOGO_HOSTS.has(url.hostname)) throw new Error('Unsupported logo host');
  // The site displays small crests; avoid decoding unnecessarily large HD logos.
  url.pathname=url.pathname.replace(/w_\d+,h_\d+/g,"w_108,h_108").replace(/dpr_\d+/g,"dpr_1").replace(/\/\d+px-/g,"/250px-");
  const res=await fetch(url,{redirect:'manual',headers:{'User-Agent':USER_AGENT},signal:AbortSignal.timeout(8000)});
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

function isSingleTeamLogoUrl(url) {
  return /\/img\/team\//i.test(url.pathname) || (url.hostname === "imagecache.365scores.com" && /\/Competitors\//i.test(url.pathname));
}

async function loadPoster(raw) {
  const url=new URL(raw);
  if(url.protocol!=='https:' || !ALLOWED_POSTER_HOSTS.has(url.hostname) || isSingleTeamLogoUrl(url)) throw new Error('Unsupported poster host');
  const res=await fetch(url,{redirect:'manual',headers:{'User-Agent':USER_AGENT},signal:AbortSignal.timeout(8000)});
  if(!res.ok) {
    const err = new Error(`Poster HTTP ${res.status}`);
    err.status = res.status;
    err.hostname = url.hostname;
    throw err;
  }
  const bytes=new Uint8Array(await res.arrayBuffer());
  if(bytes.length>2000000) throw new Error('Poster too large');
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  // Support verified PNG banners (bounding dimensions before decode) and JPEG match banners (e.g. TV a Cabo on i.imgur.com).
  if(bytes.length>=24 && view.getUint32(0)===0x89504e47 && view.getUint32(4)===0x0d0a1a0a) {
    if(view.getUint32(16)>2048 || view.getUint32(20)>2048) throw new Error('Unsupported poster image');
    decode(bytes);
    return { bytes, contentType: 'image/png' };
  }
  if(bytes.length>=4 && bytes[0]===0xff && bytes[1]===0xd8 && bytes[2]===0xff) {
    return { bytes, contentType: 'image/jpeg' };
  }
  throw new Error('Unsupported poster image');
}

export async function eventCardResponse(request,event) {
  if(!event) return new Response('Event card unavailable',{status:404});
  const names=String(event.title || 'Evento esportivo').split(/\s+x\s+/i);
  const teamCard=cardOf(event);
  const card=teamCard
    ? {...teamCard, competition: teamCard.competition || event.competition, sport: teamCard.sport || event.sport}
    : {homeName:names[0],awayName:names[1] || event.competition || 'AO VIVO',eventTitle:names.length===1 ? event.title : null,competition:event.competition,sport:event.sport};
  const edge=globalThis.caches?.default;
  const key=new Request(request.url);
  const cached=await edge?.match(key);
  if(cached) return cached;
  if (!teamCard && event.poster) {
    try {
      const { bytes, contentType } = await loadPoster(event.poster);
      const response=new Response(bytes,{headers:{'Content-Type':contentType,'Cache-Control':'public, max-age=86400','Access-Control-Allow-Origin':'*'}});
      await edge?.put(key,response.clone());
      return response;
    } catch (err) {
      if (err?.hostname === 'i.imgur.com' && (err.status === 403 || err.status === 429)) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: event.poster,
            'Cache-Control': 'public, max-age=300',
            'Access-Control-Allow-Origin': '*'
          }
        });
      }
      /* A failed external poster gets the generated card below. */
    }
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
