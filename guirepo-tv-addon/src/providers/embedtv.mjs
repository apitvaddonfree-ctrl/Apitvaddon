import {
  brtDateKey,
  decodeHtmlEntities,
  fetchText,
  isBlocked,
  makeStream,
  normalizeCategory,
  resolveUrl,
  stripDiacritics,
  stripTags
} from "../http.mjs";

const MAIN_SITE = "https://embedtv.my";
const BASE_URL = "https://w1.ebtv.lat";
const BLOCKED_IDS = new Set(["sexyhot", "playboy"]);

function fixImageUrl(url = "") {
  const raw = String(url || "").trim();
  if (!raw) return `${MAIN_SITE}/assets/icon.png`;
  if (raw.includes("cloudfront.net")) {
    return `${raw.split("?")[0]}?width=300&height=170&fit=crop&format=webp`;
  }
  return resolveUrl(raw, MAIN_SITE);
}

function normalizePlayerUrl(raw, channelId) {
  const trimmed = String(raw || "").trim();
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) return trimmed;
  if (trimmed.startsWith("//")) return `https:${trimmed}`;
  if (trimmed.startsWith("/")) return `${BASE_URL}${trimmed}`;
  if (trimmed) return `https://${trimmed}`;
  return `${BASE_URL}/${channelId}`;
}

// Player frontends only: media CDN URLs must never be rewritten.
const LEGACY_PLAYER_HOST = /^(?:(?:[a-z0-9-]+\.)?embedtv\.(?:cc|lat|cv|my)|delna76eiyecm\.cloudfront\.net)$/i;
export function isEmbedTvPlayerUrl(raw) {
  try {
    const u = new URL(raw);
    return /^https?:$/.test(u.protocol) &&
      (LEGACY_PLAYER_HOST.test(u.hostname) || /^(?:[a-z0-9-]+\.)*ebtv\.lat$/i.test(u.hostname)) &&
      !/\.(?:m3u8|mp4|ts|txt|woff|key)$/i.test(u.pathname);
  } catch { return false; }
}
function currentPlayerUrl(url) {
  try {
    const u = new URL(url);
    return isEmbedTvPlayerUrl(url) && LEGACY_PLAYER_HOST.test(u.hostname) ? `${BASE_URL}${u.pathname}${u.search}${u.hash}` : url;
  } catch { return url; }
}

function extractImgSrc(imgTag = "") {
  const dataSrcM = /\bdata-src=["']([^"']+)["']/i.exec(imgTag);
  const srcM = /\bsrc=["']([^"']+)["']/i.exec(imgTag);
  return (dataSrcM && dataSrcM[1]) || (srcM && srcM[1]) || "";
}

function parseEmbedTvDateKey(plain, isLive, nowMs = Date.now()) {
  const norm = stripDiacritics(String(plain || "").toLowerCase());
  if (/\bhoje\b/.test(norm)) return brtDateKey(nowMs, 0);
  if (/\bamanha\b/.test(norm)) return brtDateKey(nowMs, 1);
  if (/\bontem\b/.test(norm)) return brtDateKey(nowMs, -1);
  const fullM = /\b(\d{2})\/(\d{2})\/(\d{4})\b/.exec(norm);
  if (fullM) return `${fullM[3]}${fullM[2]}${fullM[1]}`;
  const shortM = /\b(\d{2})\/(\d{2})\b/.exec(norm);
  if (shortM) {
    const today = brtDateKey(nowMs, 0);
    let year = Number(today.slice(0, 4));
    const curMonth = Number(today.slice(4, 6));
    const month = Number(shortM[2]);
    if (month < curMonth - 6) year += 1;
    else if (month > curMonth + 6) year -= 1;
    return `${year}${shortM[2]}${shortM[1]}`;
  }
  return isLive ? brtDateKey(nowMs, 0) : "99999999";
}

export async function getEmbedTvCatalog({ strict = false, nowMs = Date.now() } = {}) {
  try {
    const res = await fetchText(MAIN_SITE, { timeoutMs: 9000 });
    if (strict && !res.ok) throw new Error(`Catalog HTTP ${res.status}`);
    if (!res.ok) return { channels: [], events: [] };
    const html = res.text;
    if (strict && !/<section\b/i.test(html)) throw new Error("Invalid catalog HTML");

    const channels = [];
    const events = [];
    const sectionRe = /<section\b[^>]*>([\s\S]*?)<\/section>/gi;
    let secM;
    while ((secM = sectionRe.exec(html)) !== null) {
      const secBody = secM[1];
      const h2M = /<h2\b[^>]*>([\s\S]*?)<\/h2>/i.exec(secBody);
      if (!h2M) continue;
      const sectionTitle = decodeHtmlEntities(h2M[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
      const isEvento = sectionTitle.toLowerCase() === "eventos";

      const artRe = /<article\b([^>]*)>([\s\S]*?)<\/article>/gi;
      let artM;
      while ((artM = artRe.exec(secBody)) !== null) {
        const attrs = artM[1];
        const body = artM[2];
        const idM = /data-id=["']([^"']+)["']/i.exec(attrs);
        const channelId = idM ? idM[1].trim() : "";
        if (!channelId || BLOCKED_IDS.has(channelId.toLowerCase())) continue;

        const buscaM = /data-busca=["']([^"']+)["']/i.exec(attrs);
        const imgTagM = /<img\b[^>]*>/i.exec(body);
        const imgTag = imgTagM ? imgTagM[0] : "";
        const altM = /\balt=["']([^"']+)["']/i.exec(imgTag);
        const dataSrcM = /\bdata-src=["']([^"']+)["']/i.exec(imgTag);
        const srcM = /\bsrc=["']([^"']+)["']/i.exec(imgTag);
        const rawImg = (dataSrcM && dataSrcM[1]) || (srcM && srcM[1]) || "";

        const baseTitle = decodeHtmlEntities((buscaM && buscaM[1]) || (altM && altM[1]) || "").trim();
        if (!baseTitle || isBlocked(`${baseTitle} ${channelId}`)) continue;

        const inputM = /<input\b[^>]*readonly[^>]*value=["']([^"']+)["']|<input\b[^>]*value=["']([^"']+)["'][^>]*readonly/i.exec(body);
        const inputVal = (inputM && (inputM[1] || inputM[2])) || "";
        const playerUrl = currentPlayerUrl(normalizePlayerUrl(inputVal, channelId));
        const poster = fixImageUrl(rawImg);

        if (isEvento) {
          const plain = stripTags(body);
          const timeM = /\b(\d{2}:\d{2})\b/.exec(plain);
          const timeStr = timeM ? timeM[1] : "";
          const isLive = /ao\s*vivo|\blive\b/i.test(plain);
          const dateKey = parseEmbedTvDateKey(plain, isLive, nowMs);

          const headerPart = body.split(/<img\b/i)[0] || "";
          const compM = /<span\b[^>]*class=["'][^"']*truncate[^"']*["'][^>]*>([\s\S]*?)<\/span>/i.exec(headerPart);
          const competition = (compM && stripTags(compM[1])) || "EmbedTV";

          const teamBlocks = [...body.matchAll(/<div\b[^>]*>\s*<img\b([^>]*)>\s*<span\b[^>]*>([\s\S]*?)<\/span>\s*<\/div>/gi)];
          let homeLogo = null;
          let awayLogo = null;
          let homeName = "";
          let awayName = "";

          if (teamBlocks.length >= 2) {
            const hSrc = extractImgSrc(teamBlocks[0][1]);
            const aSrc = extractImgSrc(teamBlocks[1][1]);
            homeLogo = hSrc ? fixImageUrl(hSrc) : null;
            awayLogo = aSrc ? fixImageUrl(aSrc) : null;
            homeName = stripTags(teamBlocks[0][2]);
            awayName = stripTags(teamBlocks[1][2]);
          } else {
            const imgs = [...body.matchAll(/<img\b[^>]*>/gi)].map((m) => extractImgSrc(m[0])).filter(Boolean);
            if (imgs.length >= 2) {
              homeLogo = fixImageUrl(imgs[0]);
              awayLogo = fixImageUrl(imgs[1]);
            }
          }

          const title = homeName && awayName ? `${homeName} x ${awayName}` : baseTitle;
          const splitNames = title.split(/\s+(?:x|vs\.?|×)\s+/i);
          const card = (homeLogo || awayLogo) ? {
            homeLogo,
            awayLogo,
            homeName: homeName || splitNames[0] || "",
            awayName: awayName || splitNames[1] || ""
          } : null;

          events.push({
            provider: "embedtv",
            providerLabel: "EmbedTV",
            slug: `embedtv-${channelId}`,
            title,
            competition,
            isLive,
            statusBadge: isLive ? "AO VIVO" : "EM BREVE",
            timeStr,
            sortKey: `${dateKey}${timeStr || "99:99"}`,
            poster: card ? null : poster,
            card,
            playerUrl
          });
        } else {
          channels.push({
            provider: "embedtv",
            providerLabel: "EmbedTV",
            id: channelId,
            name: baseTitle,
            category: normalizeCategory(sectionTitle, "Variedades"),
            poster,
            target: { kind: "embedtv", playerUrl }
          });
        }
      }
    }
    return { channels, events };
  } catch (error) {
    if (strict) throw error;
    return { channels: [], events: [] };
  }
}

const EMBEDTV_SLUG_MAP = {
  cazetv: "caze1",
  "cazetv-2": "caze2",
  "cazetv-3": "caze3",
  "cazetv-4": "caze4",
  "premiere-1": "premiere",
  "paramount-plus": "paramountplus",
  "paramount-plus-2": "paramountplus2"
};

export async function resolveEmbedTvBySlug(rawSlug, label = "EmbedTV") {
  const key = String(rawSlug || "").toLowerCase().trim();
  const mapped = EMBEDTV_SLUG_MAP[key] || key.replace(/[^a-z0-9]/g, "");
  if (!mapped || BLOCKED_IDS.has(mapped)) return [];
  return resolveEmbedTvPlayer(`${BASE_URL}/${mapped}`, label);
}

export async function resolveEmbedTvPlayer(playerUrl, label = "EmbedTV", source = "EmbedTV") {
  try {
    let cleanUrl = normalizePlayerUrl(String(playerUrl || "").split("?")[0], "");
    cleanUrl = currentPlayerUrl(cleanUrl);
    const res = await fetchText(cleanUrl, {
      headers: {
        Referer: `${MAIN_SITE}/`,
        Origin: MAIN_SITE,
        "Sec-Fetch-Dest": "iframe",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "same-site"
      },
      timeoutMs: 7000
    });
    if (!res.ok) { console.warn("[embedtv-resolve]", new URL(cleanUrl).hostname, `HTTP ${res.status}`); return []; }
    const html = res.text;
    if (!html || /Content Removed by DMCA/i.test(html)) return [];
    let streamUrl = null;

    const constM = /const\s+src\s*=\s*["'](https?:\/\/[^"']+)["']/.exec(html);
    if (constM) streamUrl = constM[1].replace(/\\\//g, "/");

    if (!streamUrl) {
      const spRe = /startPlayer\(\s*["'](https?:\/\/[^"']+)["']\s*\)/g;
      let m;
      while ((m = spRe.exec(html)) !== null) {
        const cand = m[1].replace(/\\\//g, "/");
        if (!cand.includes("live-chunks.mediacdn.net")) streamUrl = cand;
      }
    }

    if (!streamUrl) {
      const dsM = /data-stream=["'](https?:\/\/[^"']+)["']/i.exec(html);
      if (dsM) streamUrl = dsM[1].replace(/\\\//g, "/");
    }

    if (!streamUrl) { console.warn("[embedtv-resolve]", new URL(cleanUrl).hostname, "no stream in HTML"); return []; }
    streamUrl = streamUrl.replace("xn--d1ma04s8hp12.cloudfront.lat", "d1ma04s8hp12.cloudfront.lat");

    const st = makeStream({
      source,
      label,
      url: streamUrl,
      referer: `${BASE_URL}/`,
      origin: BASE_URL,
      extraHeaders: {
        "Sec-Fetch-Dest": "empty",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Site": "cross-site"
      }
    });
    return st ? [st] : [];
  } catch (error) {
    console.warn("[embedtv-resolve]", error.name, error.message);
    return [];
  }
}
