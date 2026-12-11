import { fetchJson } from "../http.mjs";
import { isEmbedTvPlayerUrl, resolveEmbedTvPlayer } from "./embedtv.mjs";
import {
  decodeHtmlEntities,
  extractDataCStreams,
  fetchText,
  isBlocked,
  makeStream,
  resolveUrl
} from "../http.mjs";

const MAIN_URL = "https://www10.redecanaistv.in";
const GA_URL = "https://redecanais.ga";
const PLAYER_IFRAME_RE = /<iframe[^>]+src=["']([^"']*(?:player\d*\/live\.php|player\d*\/server\.php)[^"']*)["']/i;
const SRC_VAR_RE = /var\s+SRC\s*=\s*["']([^"']+)["']/;
const M3U8_RE = /https?:\/\/[^\s"'<>\\]+\.m3u8(?:\?[^\s"'<>\\]*)?/i;

function categorize(name) {
  const n = name.toLowerCase();
  if (["sportv", "espn", "premiere", "combate", "band sports", "bandsports", "cazé", "caze", "nosso futebol", "fox sports", "paramount", "tnt sports", "ufc", "nba", "nfl", "dazn", "futebol", "esporte", "sport"].some((k) => n.includes(k))) {
    return "Esportes";
  }
  if (["globo", "sbt", "record", "band", "redetv", "cultura", "aparecida", "canção nova", "cancao nova", "gazeta", "tv brasil", "futura"].some((k) => n.includes(k)) && !n.includes("news") && !n.includes("sports")) {
    return "TV Aberta";
  }
  if (["hbo", "telecine", "megapix", "tnt", "space", "warner", "sony", "axn", "amc", "cinemax", "universal", "studio universal", "syfy", "star channel", "fx", "paramount network", "usa", "a&e", "aie", "tcm", "film&arts", "canal brasil"].some((k) => n.includes(k))) {
    return "Filmes e Séries";
  }
  if (["cartoon", "disney", "nickelodeon", "nick", "gloob", "discovery kids", "tooncast", "adult swim", "boomerang", "cartoonito", "dreamworks", "infantil"].some((k) => n.includes(k))) {
    return "Infantil";
  }
  if (["news", "cnn", "jovem pan", "globonews", "bandnews", "record news", "bbc", "bloomberg"].some((k) => n.includes(k))) {
    return "Notícias";
  }
  if (["discovery", "history", "national geographic", "natgeo", "animal planet", "h2", "tlc", "hgtv", "id ", "investigação", "curta"].some((k) => n.includes(k))) {
    return "Documentários";
  }
  return "Variedades";
}

async function getInPages() {
  const channels = [], seen = new Set(), visited = new Set();
  let next = `${MAIN_URL}/`;
  while (next && !visited.has(next)) {
    visited.add(next);
    try {
      const page = await fetchText(next, { timeoutMs: 9000 });
      if (!page.ok) break;
      for (const card of page.text.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)) {
        const h = /<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(card[1]);
        const link = /href=["']([^"']+)["']/i.exec(h?.[1] || "");
        if (!link) continue;
        const url = new URL(decodeHtmlEntities(link[1]), MAIN_URL).href;
        const name = decodeHtmlEntities(h[1].replace(/<[^>]+>/g, " ")).trim();
        if (!url.includes("/ao-vivo/") || seen.has(url) || isBlocked(name)) continue;
        seen.add(url);
        const img = /<img[^>]+src=["']([^"']+)["']/i.exec(card[1]);
        channels.push({ provider: "redecanaistv", providerLabel: "RedeCanais TV", id: encodeURIComponent(url), name,
          category: categorize(name), poster: img ? resolveUrl(img[1], MAIN_URL) : null,
          target: {kind: "redecanaistv", url} });
      }
      const link = /<a\b(?=[^>]*class=["'][^"']*next[^"']*["'])[^>]*href=["']([^"']+)["']/i.exec(page.text);
      next = link ? new URL(decodeHtmlEntities(link[1]), MAIN_URL).href : "";
    } catch (error) { console.warn("[redecanais-catalog]", error.name); break; }
  }
  return channels;
}

function decodeRdcHtml(html) {
  const m = /var\s+\w+=(\[.*?\]),\w+=(\[[\d,]+\]),\w+='([^']+)'/.exec(html);
  if (!m) return html;
  try {
    const chunks = JSON.parse(m[1].replace(/'/g, '"'));
    const order = JSON.parse(m[2]);
    const payload = atob(order.map(i => chunks[i]).join(""));
    const key = atob(m[3].split("").reverse().join(""));
    return Array.from(payload, (c,i) => String.fromCharCode(c.charCodeAt(0) ^ key.charCodeAt(i % key.length))).join("");
  } catch { return html; }
}

async function resolveInEmbed(startUrl) {
  let url = startUrl, referer = `${MAIN_URL}/`;
  for (let hop = 0; hop < 4; hop++) {
    if (isEmbedTvPlayerUrl(url)) return resolveEmbedTvPlayer(url, "RedeCanais TV", "RedeCanais TV");
    const res = await fetchText(url, {headers:{Referer:referer}, timeoutMs:9000});
    if (!res.ok) return [];
    const html = decodeRdcHtml(res.text);
    const configured = extractDataCStreams(html);
    if (configured.length) return configured.map((media,index) => makeStream({
      source:"RedeCanais TV",label:configured.length>1 ? `RedeCanais TV - Sinal ${index+1}` : "RedeCanais TV",
      url:media,referer:url,origin:new URL(url).origin,refresh:{kind:"data-c",url,referer,index}
    })).filter(Boolean);
    const media = /https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*/i.exec(html);
    if (media) {
      const direct = media[0].replace(/\\u0026/g,"&").replace(/\\\//g,"/");
      return [makeStream({source:"RedeCanais TV", label:"RedeCanais TV", url:direct, referer:url, origin:new URL(url).origin})].filter(Boolean);
    }
    let next = /<iframe[^>]+src=["']([^"']+)["']/i.exec(html)?.[1];
    if (!next) {
      const parts = [...html.matchAll(/atob\('([^']+)'\)/g)];
      if (parts.length === 2 && html.includes(".reverse()")) {
        const payload = atob(parts[0][1]), key = atob(parts[1][1]);
        next = Array.from(payload,(c,i)=>String.fromCharCode(c.charCodeAt(0)^key.charCodeAt(i%key.length))).reverse().join("");
      }
    }
    if (!next || !/^https?:/.test(next)) return [];
    referer=url; url=decodeHtmlEntities(next);
  }
  return [];
}

export async function resolveRedeCanaisTvChannel(target) {
  const channelUrl = typeof target === "string" ? target : target.url;
  if (new URL(channelUrl).origin === GA_URL) return resolveGaChannel(channelUrl);
  try {
    const page = await fetchText(channelUrl, { headers: {Referer: `${MAIN_URL}/`}, timeoutMs: 9000 });
    if (!page.ok) return [];
    const config = /var\s+dtAjax\s*=\s*(\{[^;]+\});/.exec(page.text);
    const api = config ? JSON.parse(config[1]).player_api : null;
    if (!api || new URL(api).origin !== MAIN_URL) return [];
    const options = [...page.text.matchAll(/<li\b[^>]*data-post=["']([^"']+)["'][^>]*>/gi)].filter(o => typeof target === "string" || !target.option || /data-nume=["']([^"']+)["']/.exec(o[0])?.[1] === target.option);
    const results = await Promise.allSettled(options.map(async (option) => {
      const num = /data-nume=["']([^"']+)["']/.exec(option[0])?.[1];
      const type = /data-type=["']([^"']+)["']/.exec(option[0])?.[1];
      if (!num || !type) return [];
      const data = await fetchJson(`${api}${encodeURIComponent(option[1])}/${encodeURIComponent(type)}/${encodeURIComponent(num)}`, {headers:{Referer:channelUrl}, timeoutMs:9000});
      const url = data?.embed_url;
      if (!url || !/^https?:/.test(url)) return [];
      const streams = await resolveInEmbed(url);
      return streams.map(s => ({...s, source:"RedeCanais TV", label:`RedeCanais TV - Opcao ${num}`}));
    }));
    return results.flatMap(r => r.status === "fulfilled" ? r.value : []);
  } catch(error) {console.warn("[redecanais-player]", error.name);return [];}
}

async function getGaChannels() {
  try {
    const res = await fetchText(`${GA_URL}/canais-de-tv/`, {
      headers: { Referer: `${GA_URL}/canais-de-tv/` },
      timeoutMs: 9000
    });
    if (!res.ok) return [];
    const html = res.text;

    const channels = [];
    const seen = new Set();
    const cardRe = /<div\b[^>]*class=["'][^"']*\bchannel\b[^"']*["'][^>]*>([\s\S]*?)<\/div>\s*(?=<div\b|<\/section|<\/div)/gi;
    // Simpler robust match: every <a ...> inside list-channels
    const listM = /class=["'][^"']*list-channels[^"']*["'][^>]*>([\s\S]*?)<\/section>/i.exec(html);
    const scope = listM ? listM[1] : html;
    const linkRe = /<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = linkRe.exec(scope)) !== null) {
      const href = resolveUrl(m[1], GA_URL);
      const inner = m[2];
      if (!href || seen.has(href) || !inner.includes("<img")) continue;

      const imgM = /<img\b[^>]*>/i.exec(inner);
      const imgTag = imgM ? imgM[0] : "";
      const dataSrcM = /\bdata-src=["']([^"']+)["']/i.exec(imgTag);
      const srcM = /\bsrc=["']([^"']+)["']/i.exec(imgTag);
      const altM = /\balt=["']([^"']+)["']/i.exec(imgTag);

      // Extract non-badge span inside .name
      const spans = [...inner.matchAll(/<span\b([^>]*)>([\s\S]*?)<\/span>/gi)]
        .filter((s) => !/\bbadge\b/i.test(s[1]))
        .map((s) => decodeHtmlEntities(s[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim())
        .filter(Boolean);

      const name = spans[spans.length - 1] || decodeHtmlEntities((altM && altM[1]) || "").trim();
      if (!name || isBlocked(`${name} ${href}`)) continue;
      seen.add(href);

      const rawLogo = (dataSrcM && dataSrcM[1]) || (srcM && srcM[1]) || "";
      channels.push({
        provider: "redecanaistv",
        providerLabel: "RedeCanais TV",
        id: encodeURIComponent(href),
        name,
        category: categorize(name),
        poster: resolveUrl(rawLogo, GA_URL) || null,
        target: { kind: "redecanaistv", url: href }
      });
    }
    return channels;
  } catch {
    return [];
  }
}

async function resolveGaChannel(channelUrl) {
  try {
    const fullUrl = resolveUrl(channelUrl, GA_URL);
    if (!fullUrl) return [];
    const page = await fetchText(fullUrl, { headers: { Referer: `${GA_URL}/canais-de-tv/` }, timeoutMs: 8000 });
    const ifrM = PLAYER_IFRAME_RE.exec(page.text || "") ||
      [...(page.text || "").matchAll(/<iframe[^>]+src=["']([^"']+)["']/gi)]
        .find(m => isEmbedTvPlayerUrl(resolveUrl(decodeHtmlEntities(m[1]), GA_URL)));
    if (!ifrM) return [];
    const iframeUrl = resolveUrl(ifrM[1], GA_URL);
    if (isEmbedTvPlayerUrl(iframeUrl)) return resolveEmbedTvPlayer(iframeUrl, "RedeCanais TV", "RedeCanais TV");
    const player = await fetchText(iframeUrl, { headers: { Referer: fullUrl }, timeoutMs: 8000 });
    const playerHtml = player.text || "";
    const srcM = SRC_VAR_RE.exec(playerHtml);
    const streamUrl = (srcM && srcM[1].replace(/\\\//g, "/").trim()) || (M3U8_RE.exec(playerHtml) || [])[0];
    if (!streamUrl) {
      const nested = /<iframe[^>]+src=["']([^"']+)["']/i.exec(playerHtml);
      return nested ? await resolveInEmbed(resolveUrl(decodeHtmlEntities(nested[1]), iframeUrl)) : [];
    }
    const st = makeStream({
      source: "RedeCanais TV",
      label: "RedeCanais TV",
      url: streamUrl,
      referer: `${GA_URL}/`,
      origin: GA_URL
    });
    return st ? [st] : [];
  } catch {
    return [];
  }
}

export async function getRedeCanaisTvChannels() {
  const [primary, pages] = await Promise.all([getGaChannels(), getInPages()]);
  const supplemental = [];
  // Limit concurrency while expanding grouped pages into individual channels.
  for (let offset = 0; offset < pages.length; offset += 4) {
    const batch = await Promise.allSettled(pages.slice(offset, offset + 4).map(async page => {
      const res = await fetchText(page.target.url, {timeoutMs:9000});
      if (!res.ok) return [];
      return [...res.text.matchAll(/<li\b([^>]*data-post=["']([^"']+)["'][^>]*)>([\s\S]*?)<\/li>/gi)].flatMap(m => {
        const option = /data-nume=["']([^"']+)["']/.exec(m[1])?.[1];
        const title = /<span[^>]*class=["'][^"']*title[^"']*["'][^>]*>([\s\S]*?)<\/span>/i.exec(m[3]);
        const name = decodeHtmlEntities((title?.[1] || "").replace(/<[^>]+>/g," ")).trim();
        if (!option || !name || isBlocked(name)) return [];
        return [{...page, id:`${page.id}:${option}`, name, category:categorize(name),
          target:{...page.target, option}}];
      });
    }));
    supplemental.push(...batch.flatMap(r => r.status === "fulfilled" ? r.value.flat() : []));
  }
  console.info("[redecanais-catalog]", "ga", primary.length, "in", supplemental.length);
  return [...primary, ...supplemental];
}
