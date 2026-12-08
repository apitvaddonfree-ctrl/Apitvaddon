import {resolveStreamsById} from "./aggregator.mjs";
import {extractDataCStreams, fetchJson, fetchText, needsHlsProxy, originOf} from "./http.mjs";

const providers = new Set(["brflixtv", "embedtv", "redecanaistv", "tvacabo", "reidosembeds"]);
const memory = new Map(), pending = new Map();
const hlsHeaders = {"Content-Type":"application/vnd.apple.mpegurl", "Access-Control-Allow-Origin":"*"};

function once(key, work) {
  if (!pending.has(key)) pending.set(key, Promise.resolve().then(work).finally(() => pending.delete(key)));
  return pending.get(key);
}
async function cached(key) {
  const local = memory.get(key);
  if (local?.until > Date.now()) return local.response.clone();
  memory.delete(key);
  try { return await globalThis.caches?.default.match(new Request(key)); } catch { return null; }
}
async function save(key, response, ttl) {
  const stored = new Response(response.body, {status:response.status, headers:response.headers});
  stored.headers.set("Cache-Control", `public, max-age=${ttl}`);
  memory.delete(key);
  memory.set(key, {response:stored.clone(), until:Date.now()+ttl*1000});
  if (memory.size > 256) memory.delete(memory.keys().next().value);
  try { await globalThis.caches?.default.put(new Request(key), stored.clone()); } catch {}
  return stored;
}
function metaKey(id, provider, base) {
  return `${base}/_playback/v1/meta/${encodeURIComponent(id)}/${provider}`;
}
export function playbackUrl(id, stream, base, path = []) {
  const url = new URL("/live.m3u8", base);
  url.searchParams.set("id", id);
  url.searchParams.set("p", stream.providerId);
  url.searchParams.set("label", stream.label);
  if (path.length) url.searchParams.set("path", path.join(","));
  return url.href;
}
export async function seedPlaybackStreams(id, streams, base) {
  const grouped = new Map();
  for (const stream of streams) {
    if (!stream.refresh || !providers.has(stream.providerId)) continue;
    if (!grouped.has(stream.providerId)) grouped.set(stream.providerId, []);
    grouped.get(stream.providerId).push(stream);
  }
  await Promise.all([...grouped].map(async ([provider, list]) => {
    const key = metaKey(id, provider, base);
    await save(key, Response.json(list), 300);
  }));
}
async function streamsFor(id, provider, base) {
  const key = metaKey(id, provider, base);
  return once(`meta:${key}`, async () => {
    const saved = await cached(key);
    if (saved) return saved.json();
    const list = await resolveStreamsById(id, {probe:false, provider});
    await save(key, Response.json(list), list.length ? 300 : 5);
    return list;
  });
}
async function streamFor(id, provider, label, base) {
  const key = `${metaKey(id,provider,base)}?lease=${encodeURIComponent(label)}`;
  const lease = await cached(key);
  if (lease) return lease.json();
  return (await streamsFor(id,provider,base)).find(s => s.label===label);
}
async function renew(id, provider, label, base, failed) {
  const key = metaKey(id, provider, base);
  return once(`renew:${key}:${label}`, async () => {
    const current = await streamFor(id, provider, label, base);
    if (!current?.refresh) return null;
    if (current.url!==failed.url) return current;
    if (Date.now()-(current.refreshedAt||0)<10000) return null;
    const descriptor = current.refresh;
    let url = null;
    try {
      if (descriptor.kind==="json") {
        const data = await fetchJson(descriptor.url, {method:"POST", headers:{...current.headers, Referer:descriptor.referer}, timeoutMs:8000});
        url = data?.src;
      } else if (descriptor.kind==="data-c") {
        const page = await fetchText(descriptor.url, {headers:{Referer:descriptor.referer}, timeoutMs:8000});
        if (page.ok) url = extractDataCStreams(page.text)[descriptor.index||0];
      }
    } catch {}
    const updated = {...current, refreshedAt:Date.now()};
    const valid = typeof url==="string" && /^https?:\/\//.test(url);
    if (valid) updated.url=url.replace(/\\\//g,"/");
    // Separate keys prevent simultaneous renewals of different alternatives losing updates.
    await save(`${key}?lease=${encodeURIComponent(label)}`, Response.json(updated), 300);
    return valid ? updated : null;
  });
}
function playlistRefs(body) {
  return body.split(/\r?\n/).flatMap(raw => {
    const line = raw.trim();
    if (/^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF):/.test(line)) return [...line.matchAll(/URI="([^"]+)"/g)].map(m=>m[1]);
    return line && !line.startsWith("#") ? [line] : [];
  });
}
async function playlist(url, stream, base, fresh) {
  const key = `${base}/_playback/v1/upstream?u=${encodeURIComponent(url)}&h=${encodeURIComponent(JSON.stringify(stream.headers||{}))}`;
  return once(`upstream:${key}`, async () => {
    const hit = !fresh && await cached(key);
    if (hit) return hit.json();
    const response = await fetchText(url, {headers:stream.headers, timeoutMs:10000});
    await save(key, Response.json(response), 2);
    return response;
  });
}
async function walk(stream, path, base, fresh=false) {
  let url = stream.url;
  for (let depth=0; depth<=path.length; depth++) {
    const result = await playlist(url, stream, base, fresh);
    if (!result.ok) return result;
    if (!result.text.trimStart().startsWith("#EXTM3U")) return {...result, ok:false, status:422};
    result.url ||= url;
    if (depth===path.length) return result;
    if (!result.text.includes("#EXT-X-STREAM-INF")) return {...result, ok:false, status:404};
    const child = playlistRefs(result.text)[path[depth]];
    if (!child) return {...result, ok:false, status:404};
    url = new URL(child, result.url).href;
  }
}
export async function handleRenewablePlaylist(request, base) {
  if (!["GET","HEAD"].includes(request.method)) return new Response("Method not allowed", {status:405,headers:hlsHeaders});
  const input = new URL(request.url), id=input.searchParams.get("id")||"", provider=input.searchParams.get("p"), label=input.searchParams.get("label")||"";
  const rawPath=input.searchParams.get("path")||"";
  if (!/^grtv:(?:ch|ev):/.test(id) || id.length>512 || !providers.has(provider) || !label || label.length>512 || /[\r\n]/.test(id+label) || (rawPath && !/^\d{1,3}(,\d{1,3}){0,3}$/.test(rawPath))) {
    return new Response("Invalid playback target", {status:400, headers:hlsHeaders});
  }
  if (request.method==="HEAD") return new Response(null, {headers:{...hlsHeaders,"Cache-Control":"no-store"}});
  const path=rawPath ? rawPath.split(",").map(Number) : [];
  const key=playbackUrl(id,{providerId:provider,label},base,path).replace("/live.m3u8?","/_playback/v1/playlist?");
  const result = await once(`playlist:${key}`, async () => {
    const hit = await cached(key);
    if (hit) return hit;
    let stream = await streamFor(id,provider,label,base);
    if (!stream?.refresh) return save(key,new Response("Source unavailable",{status:404,headers:hlsHeaders}),3);
    try {
      let upstream = await walk(stream,path,base);
      if ([401,403,410].includes(upstream.status)) {
        const updated = await renew(id,provider,label,base,stream);
        if(updated) {stream=updated;upstream=await walk(stream,path,base,true);}
      }
      if (!upstream.ok) return save(key,new Response(`Upstream ${upstream.status}`,{status:upstream.status,headers:hlsHeaders}),3);
      const master=upstream.text.includes("#EXT-X-STREAM-INF"), proxyMedia=needsHlsProxy(stream);
      let index=0;
      const rewrite=(raw, child)=>{
        if(child) return playbackUrl(id,stream,base,[...path,index++]);
        const absolute=new URL(raw,upstream.url).href;
        return proxyMedia ? `${base}/seg.ts?u=${encodeURIComponent(absolute)}&r=${encodeURIComponent(stream.referer||originOf(upstream.url)+"/")}` : absolute;
      };
      const body=upstream.text.split(/\r?\n/).map(raw=>{
        const line=raw.trim();
        if(!line)return raw;
        if(line.startsWith("#"))return raw.replace(/URI="([^"]+)"/g,(_,uri)=>`URI="${rewrite(uri,master && /^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF):/.test(line))}"`);
        return rewrite(line,master);
      }).join("\n");
      return save(key,new Response(body,{headers:hlsHeaders}),2);
    } catch { return save(key,new Response("Playlist unavailable",{status:502,headers:hlsHeaders}),3); }
  });
  const headers=new Headers(result.headers);headers.set("Cache-Control","no-store");
  return new Response(result.clone().body,{status:result.status,headers});
}
