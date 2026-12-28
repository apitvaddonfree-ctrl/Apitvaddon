'use strict';

const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const { XMLParser } = require('fast-xml-parser');
const { configureHttp, clampInt, safeHttpUrl } = require('./http.cjs');
const { createXtreamClient, loadXtreamSources, normalizeXtreamSource } = require('./xtream.cjs');
const guirepo = require('./guirepo.cjs');

const CONFIG_DIR = path.join(__dirname, 'config');
const APP_CONFIG_FILE = path.join(CONFIG_DIR, 'app-config.json');
const EPG_CONFIG_FILE = path.join(CONFIG_DIR, 'epg.json');
const CHANNELS_DEFAULT = path.join(__dirname, 'data', 'embedTV.json');
const EVENTS_DEFAULT = path.join(__dirname, 'data', 'embedTV-events.json');
const EMBED_CANAIS_HOME_DEFAULT = 'https://embedcanais.online/';
const EMBED_CANAIS_FALLBACK_FILE = path.join(__dirname, 'data', 'embedCanais.json');
const XML_PARSER = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', textNodeName: '#text', parseTagValue: false, trimValues: true });

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function readAppConfig(file = APP_CONFIG_FILE) { return readJson(file); }
function readChannelData(filename = CHANNELS_DEFAULT) {
  const parsed = readJson(filename);
  if (!Array.isArray(parsed.channels)) throw new Error('O catálogo de canais precisa conter channels[].');
  return parsed;
}
function resolveChannelsFile(config, explicit) {
  if (explicit) return explicit;
  const configured = String(config.EMBEDTV_FALLBACK_FILE || '').trim();
  if (configured) {
    const candidate = path.resolve(__dirname, configured);
    const relative = path.relative(__dirname, candidate);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative) && fs.existsSync(candidate)) return candidate;
  }
  return CHANNELS_DEFAULT;
}
function resolveEventsFile(config) {
  const configured = String(config.EMBEDTV_EVENTS_FALLBACK_FILE || '').trim();
  if (configured) {
    const candidate = path.resolve(__dirname, configured);
    const relative = path.relative(__dirname, candidate);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative) && fs.existsSync(candidate)) return candidate;
  }
  return EVENTS_DEFAULT;
}
function readEventData(filename = EVENTS_DEFAULT) {
  const parsed = readJson(filename);
  if (!Array.isArray(parsed.events)) throw new Error('O fallback de eventos precisa conter events[].');
  return parsed;
}
function loadEpgSources(file = EPG_CONFIG_FILE) {
  const sources = readJson(file);
  if (!Array.isArray(sources) || sources.length > 10) throw new Error('config/epg.json deve ter no máximo 10 fontes.');
  return sources.map((entry, index) => {
    const url = safeHttpUrl(typeof entry === 'string' ? entry : entry?.url, `fonte EPG ${index + 1}`);
    return { id: String(entry?.id || `epg-${index + 1}`).slice(0, 64), url: url.toString() };
  });
}
function textValue(value) {
  if (Array.isArray(value)) return textValue(value[0]);
  if (value && typeof value === 'object') return String(value['#text'] || value.value || '');
  return String(value || '');
}
function asArray(value) { return value == null ? [] : Array.isArray(value) ? value : [value]; }
function safeSlug(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 120);
}
function isKnownBlockedPlayerUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return /(?:^|\.)ebtv2?\.(?:lat|cc|cv|my)$/i.test(url.hostname)
      || /(?:^|\.)playerembcanais\.com$/i.test(url.hostname)
      || /(?:^|\.)embedcanais(?:detv)?\.(?:xyz|online)$/i.test(url.hostname);
  } catch { return false; }
}
function isDirectMediaUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return /\.(?:m3u8|mpd|mp4)(?:$|[?#])/i.test(url.pathname + url.search);
  } catch { return false; }
}
function extractLiveDirectMedia(html) {
  const text = String(html || '');
  const found = [];
  const encoded = /data-c=["']([^"']+)["']/i.exec(text)?.[1];
  if (encoded) {
    try {
      const payload = Buffer.from(encoded.trim().split('').reverse().join(''), 'base64').toString('utf8');
      const parsed = JSON.parse(payload);
      if (Array.isArray(parsed?.u)) found.push(...parsed.u);
    } catch { /* outras variantes podem publicar o HLS sem data-c */ }
  }
  for (const match of text.matchAll(/https?:\\?\/\\?\/[^\s"'<>]+?\.(?:m3u8|mpd|mp4)(?:\?[^\s"'<>]*)?/gi)) {
    found.push(match[0]);
  }
  return [...new Set(found.map((value) => String(value || '').replace(/\\\//g, '/').trim()))]
    .filter((value) => isDirectMediaUrl(value));
}
function xmltvTime(value) {
  const match = String(value || '').trim().match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\s*([+-])(\d{2})(\d{2}))?$/);
  if (!match) return null;
  const [, y, mo, d, h, mi, s, sign, offH, offM] = match;
  const local = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  const offset = sign ? (+offH * 60 + +offM) * 60000 * (sign === '+' ? 1 : -1) : 0;
  return new Date(local - offset).toISOString();
}
function parseEpgXml(xml, sourceId) {
  const root = XML_PARSER.parse(xml)?.tv || {};
  const channels = asArray(root.channel).map((c) => ({ id: String(c?.['@_id'] || '').slice(0, 200), name: textValue(c?.['display-name']) || String(c?.['@_id'] || '').slice(0, 200), sourceId })).filter((c) => c.id);
  const programmes = asArray(root.programme).map((p) => ({ channel: String(p?.['@_channel'] || '').slice(0, 200), start: xmltvTime(p?.['@_start']), stop: xmltvTime(p?.['@_stop']), title: textValue(p?.title).slice(0, 300), description: textValue(p?.desc).slice(0, 3000), category: textValue(p?.category).slice(0, 120), sourceId })).filter((p) => p.channel && p.start && p.title);
  return { channels, programmes };
}
function mapStaticChannel(channel) {
  let sourceUrl = '';
  try { sourceUrl = safeHttpUrl(channel.url, 'URL do canal').toString(); } catch { /* catálogo ainda pode exibir o canal */ }
  const errorTxt = channel.errorTxt || channel.error_txt || channel.errorTxtUrl || channel.error_txt_url || '';
  let errorTxtUrl = '';
  try { errorTxtUrl = safeHttpUrl(errorTxt, 'URL HLS capturada').toString(); } catch { /* captura ausente ou inválida */ }
  return { id: String(channel.id || ''), name: String(channel.name || '').slice(0, 200), image: String(channel.image || '').slice(0, 2000), preview: String(channel.preview || '').slice(0, 2000), categories: Array.isArray(channel.categories) ? channel.categories : [], categoryNames: Array.isArray(channel.categoryNames) ? channel.categoryNames.map(String) : [], source: 'embedtv', sourceUrl, ...(errorTxtUrl ? { errorTxt: errorTxtUrl, errorTxtUrl } : {}), ...(channel.captureStatus ? { captureStatus: String(channel.captureStatus) } : {}), playbackMode: isDirectMediaUrl(errorTxtUrl) || isDirectMediaUrl(sourceUrl) ? 'hls' : 'external-page', ...(isKnownBlockedPlayerUrl(sourceUrl) ? { sourceStatus: 'blocked-upstream' } : {}) };
}
function arrayPayload(payload, keys = ['channels', 'events', 'sports', 'results', 'items']) {
  if (Array.isArray(payload)) return payload;
  for (const key of keys) if (Array.isArray(payload?.[key])) return payload[key];
  if (Array.isArray(payload?.data)) return payload.data;
  if (payload?.data && typeof payload.data === 'object') return arrayPayload(payload.data, keys);
  return [];
}
function mapEmbedChannels(payload) {
  const categoryNames = new Map((Array.isArray(payload?.categories) ? payload.categories : []).map((item) => [String(item.id), String(item.name || item.title || '')]));
  return arrayPayload(payload).map((channel) => {
    const categories = (Array.isArray(channel.categories) ? channel.categories : []).map((category) => {
      if (category && typeof category === 'object') return String(category.name || category.title || category.id || '');
      return categoryNames.get(String(category)) || String(category || '');
    }).filter(Boolean);
    const mapped = mapStaticChannel({
      id: channel.id,
      name: channel.name || channel.title,
      image: channel.image || channel.logo,
      preview: channel.preview,
      categories,
      categoryNames: categories,
      url: channel.url || channel.sourceUrl || channel.href,
      errorTxt: channel.errorTxt || channel.error_txt,
      errorTxtUrl: channel.errorTxtUrl || channel.error_txt_url,
      captureStatus: channel.captureStatus
    });
    const normalized = `${mapped.id} ${mapped.name}`.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    if (!mapped.id || !mapped.sourceUrl || /\b(playboy|sexyhot)\b/.test(normalized)) return null;
    return { ...mapped, playbackMode: /\.m3u8(?:$|\?)/i.test(mapped.sourceUrl) ? 'hls' : 'external-page' };
  }).filter(Boolean);
}

function extractEmbedCanaisArray(html) {
  const text = String(html || '');
  const marker = /const\s+CHANNELS\s*=/g;
  const found = marker.exec(text);
  if (!found) throw new Error('Catálogo Embed Canais não encontrado');
  const start = text.indexOf('[', found.index + found[0].length);
  if (start < 0) throw new Error('Catálogo Embed Canais sem lista');
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') quoted = false;
      continue;
    }
    if (character === '"') quoted = true;
    else if (character === '[') depth += 1;
    else if (character === ']') {
      depth -= 1;
      if (depth === 0) return JSON.parse(text.slice(start, index + 1));
    }
  }
  throw new Error('Catálogo Embed Canais truncado');
}

function mapEmbedCanaisChannels(payload) {
  const raw = Array.isArray(payload) ? payload : arrayPayload(payload);
  const mapped = raw.map((channel) => {
    const name = String(channel?.name || channel?.title || channel?.slug || '').trim().slice(0, 200);
    const slug = String(channel?.slug || channel?.id || name).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 120);
    let sourceUrl = '';
    try { sourceUrl = safeHttpUrl(channel?.href || channel?.url || channel?.sourceUrl || channel?.source_url || channel?.embed_url, 'URL Embed Canais').toString(); } catch { return null; }
    if (!name || !slug) return null;
    const category = String(channel?.category || channel?.categoryName || 'Outros').trim().slice(0, 120) || 'Outros';
    const image = String(channel?.image || channel?.logo || '').slice(0, 2000);
    return {
      id: `embedcanais-${slug}`, slug, name, title: name, category,
      categories: [category], categoryNames: [category], categoryName: category,
      image, logo_url: image, source: 'embedcanais', source_name: 'Embed Canais',
      sourceUrl, source_url: sourceUrl, url: sourceUrl, href: sourceUrl,
      playbackMode: /\.m3u8(?:$|[?#])/i.test(sourceUrl) ? 'hls' : 'external-page',
      sourceStatus: isKnownBlockedPlayerUrl(sourceUrl) ? 'blocked-upstream' : 'unknown',
      // Consumidores compatíveis podem tentar o player alternativo do Rei.
      fallbackUrl: `https://rdcanais.pro/${safeSlug(channel?.slug || channel?.id || name)}`
    };
  }).filter(Boolean);
  const unique = new Map();
  for (const channel of mapped) if (!unique.has(channel.id)) unique.set(channel.id, channel);
  return [...unique.values()];
}

function createApp({ fetchImpl = globalThis.fetch, appConfigFile = APP_CONFIG_FILE, epgConfigFile = EPG_CONFIG_FILE, channelsFile = null, embedCanaisFallbackFile = EMBED_CANAIS_FALLBACK_FILE, xtreamSources = null, logger = console } = {}) {
  const config = readAppConfig(appConfigFile);
  const localChannelsFile = resolveChannelsFile(config, channelsFile);
  const localEventsFile = resolveEventsFile(config);
  const channelData = readChannelData(localChannelsFile);
  const staticChannels = channelData.channels.map(mapStaticChannel).filter((c) => c.id);
  const staticCategories = Array.isArray(channelData.categories) ? channelData.categories : [];
  const epgSources = loadEpgSources(epgConfigFile);
  const liveBase = safeHttpUrl(config.LIVE_TV_API_BASE, 'LIVE_TV_API_BASE').toString().replace(/\/+$/, '');
  const livePlayerHosts = new Set(String(config.LIVE_TV_PLAYER_HOSTS || 'rdcanais.pro,temperosdatia.site')
    .split(',').map((host) => host.trim().toLowerCase()).filter((host) => /^[a-z0-9.-]+$/.test(host)));
  const embedBase = safeHttpUrl(config.EMBEDTV_API_BASE, 'EMBEDTV_API_BASE').toString().replace(/\/+$/, '');
  const timeoutMs = clampInt(config.DIRECT_PROVIDER_API_TIMEOUT_MS || config.PROVIDER_SOURCE_TIMEOUT_MS, 25000, 1000, 120000);
  const embedCanaisUrl = safeHttpUrl(config.EMBED_CANAIS_HOME || EMBED_CANAIS_HOME_DEFAULT, 'EMBED_CANAIS_HOME').toString();
  const embedCanaisTimeoutMs = clampInt(config.EMBED_CANAIS_TIMEOUT_MS, 25000, 1000, 120000);
  const cacheMs = clampInt(config.LIVE_TV_CACHE_MS, 300000, 0, 3600000);
  const configuredXtreamSources = xtreamSources == null
    ? loadXtreamSources({ appConfig: config })
    : xtreamSources.map(normalizeXtreamSource).filter(Boolean);
  const xtream = createXtreamClient({
    fetchImpl,
    sources: configuredXtreamSources,
    cacheMs,
    concurrency: config.XTREAM_CONCURRENCY || 12,
    logger
  });
  try {
    logger?.info?.(`[xtream] ${JSON.stringify({ event: 'xtream_sources_loaded', count: configuredXtreamSources.length, sourceIds: configuredXtreamSources.map((source) => source.id) })}`);
  } catch { /* Logging must never interrupt startup. */ }
  let liveCache = new Map();
  let embedCache = new Map();
  let epgCache = null;
  let epgInFlight = null;

  const app = express();
  configureHttp(app, 'iracemaflix-tv-api', { rateLimit: 60 });
  app.get('/openapi.json', (_req, res) => res.type('application/json').sendFile(path.join(__dirname, 'openapi.json')));

  async function upstream(base, endpoint, headers = {}) {
    const url = new URL(endpoint, `${base}/`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs); timer.unref?.();
    try {
      const response = await fetchImpl(url, { headers: { accept: 'application/json, text/plain, */*', 'user-agent': 'IracemaTV/1.5.5', ...headers }, signal: controller.signal });
      if (!response.ok) throw new Error(`upstream HTTP ${response.status}`);
      const text = await response.text();
      return JSON.parse(text);
    } finally { clearTimeout(timer); }
  }
  function isAllowedLivePlayerUrl(value) {
    try {
      const url = safeHttpUrl(value, 'URL do player');
      const host = url.hostname.toLowerCase();
      return url.protocol === 'https:' && [...livePlayerHosts].some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
    } catch { return false; }
  }
  async function resolveLivePlayerStream(rawUrl, label = 'Rei dos Canais') {
    if (!isAllowedLivePlayerUrl(rawUrl)) return [];
    let current = String(rawUrl);
    let referer = `${liveBase}/channels`;
    const streams = [];
    for (let hop = 0; hop < 4; hop += 1) {
      if (!isAllowedLivePlayerUrl(current)) break;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref?.();
      let response;
      let html;
      try {
        response = await fetchImpl(current, {
          headers: {
            accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
            'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
            referer,
            ...(hop > 0 ? { origin: new URL(referer).origin } : {})
          },
          redirect: 'follow',
          signal: controller.signal
        });
        if (!response.ok) break;
        const finalUrl = response.url || current;
        if (!isAllowedLivePlayerUrl(finalUrl)) break;
        current = finalUrl;
        html = await response.text();
        if (html.length > 2_000_000) break;
      } catch { break; }
      finally { clearTimeout(timer); }

      const media = extractLiveDirectMedia(html);
      if (media.length) {
        const origin = new URL(current).origin;
        for (let index = 0; index < media.length; index += 1) {
          streams.push({
            url: media[index],
            label: media.length > 1 ? `${label} • Sinal ${index + 1}` : label,
            source: 'Rei dos Canais',
            type: 'hls',
            playbackMode: 'hls',
            referer: current,
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36', Accept: '*/*', Referer: current, Origin: origin }
          });
        }
        return streams;
      }

      const iframe = /<iframe\b[^>]*\bsrc=["']([^"']+)["']/i.exec(html)?.[1];
      if (!iframe) break;
      let next;
      try { next = new URL(iframe.replace(/&amp;/g, '&'), current).toString(); }
      catch { break; }
      referer = current;
      current = next;
    }
    return streams;
  }
  async function cached(key, loader) {
    const hit = liveCache.get(key); if (hit && hit.expires > Date.now()) return hit.value;
    const value = await loader(); if (cacheMs > 0) liveCache.set(key, { value, expires: Date.now() + cacheMs });
    return value;
  }
  async function embed(pathname) {
    const hit = embedCache.get(pathname); if (hit && hit.expires > Date.now()) return hit.value;
    try {
      const value = await upstream(embedBase, pathname, { referer: String(config.EMBEDTV_SOURCE_REFERER || 'https://embedtv.my/') });
      if (cacheMs > 0) embedCache.set(pathname, { value, expires: Date.now() + cacheMs });
      return value;
    } catch (error) {
      if (pathname === '/api/channels') {
        const fallback = readChannelData(localChannelsFile);
        if (cacheMs > 0) embedCache.set(pathname, { value: fallback, expires: Date.now() + cacheMs });
        return fallback;
      }
      if (pathname === '/api/events') {
        const fallback = readEventData(localEventsFile);
        if (cacheMs > 0) embedCache.set(pathname, { value: fallback, expires: Date.now() + cacheMs });
        return fallback;
      }
      throw error;
    }
  }
async function getEmbedChannels() {
    const payload = await embed('/api/channels');
    const fallback = readChannelData(localChannelsFile);
    const fallbackById = new Map(fallback.channels.map((channel) => [String(channel?.id || ''), channel]));
    const channels = arrayPayload(payload).map((channel) => {
      const local = fallbackById.get(String(channel?.id || '')) || {};
      return {
        ...local,
        ...channel,
        errorTxt: channel?.errorTxt || channel?.error_txt || channel?.errorTxtUrl || channel?.error_txt_url || local.errorTxt || '',
        captureStatus: channel?.captureStatus || local.captureStatus || ''
      };
    });
    const categories = Array.isArray(payload?.categories) ? payload.categories : fallback.categories;
    return mapEmbedChannels({ ...payload, categories, channels });
  }
  async function getEmbedCanaisChannels() {
    return cached('embedcanais-channels', async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), embedCanaisTimeoutMs); timer.unref?.();
      try {
        const response = await fetchImpl(embedCanaisUrl, {
          headers: {
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            referer: embedCanaisUrl,
            'user-agent': 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36'
          },
          signal: controller.signal
        });
        if (!response.ok) throw new Error(`Embed Canais upstream HTTP ${response.status}`);
        const html = await response.text();
        if (html.length > 2_000_000) throw new Error('Resposta Embed Canais excedeu o limite');
        const items = mapEmbedCanaisChannels(extractEmbedCanaisArray(html));
        if (!items.length) throw new Error('Catálogo Embed Canais vazio');
        return items;
      } catch (error) {
        let fallback = [];
        try { fallback = mapEmbedCanaisChannels(readJson(embedCanaisFallbackFile)); } catch { /* O snapshot é opcional; propaga a falha original se ausente. */ }
        if (fallback.length) return fallback;
        throw error;
      } finally { clearTimeout(timer); }
    });
  }
  async function fetchEpg(force = false) {
    if (!force && epgCache && epgCache.expires > Date.now()) return epgCache.value;
    if (epgInFlight) return epgInFlight;
    epgInFlight = Promise.all(epgSources.map(async (source) => {
      try { return { id: source.id, data: await upstream(source.url, '', { accept: 'application/xml,text/xml,*/*' }).catch(async () => { throw new Error('EPG upstream'); }) }; } catch { return { id: source.id, failed: true }; }
    })).then((outcomes) => {
      // XMLTV sources are fetched separately because upstream() parses JSON; use the same timeout policy.
      return Promise.all(outcomes.map(async (item) => item));
    }).then((outcomes) => {
      const value = { configured: true, channels: [], programmes: [], failedSources: outcomes.filter((x) => x.failed).map((x) => x.id) };
      if (cacheMs > 0) epgCache = { value, expires: Date.now() + cacheMs }; return value;
    });
    try { return await epgInFlight; } finally { epgInFlight = null; }
  }
  // XMLTV fetcher kept separate from JSON upstreams.
  async function fetchXml(source) {
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeoutMs); timer.unref?.();
    try { const response = await fetchImpl(source.url, { headers: { accept: 'application/xml,text/xml,*/*' }, signal: controller.signal }); if (!response.ok) throw new Error('upstream'); return parseEpgXml(await response.text(), source.id); } finally { clearTimeout(timer); }
  }
  async function loadEpg(force = false) {
    if (!force && epgCache && epgCache.expires > Date.now()) return epgCache.value;
    const results = await Promise.all(epgSources.map(async (s) => { try { return { id: s.id, data: await fetchXml(s) }; } catch { return { id: s.id, failed: true }; } }));
    const seen = new Set(); const value = { configured: true, channels: results.flatMap((r) => r.data?.channels || []), programmes: results.flatMap((r) => r.data?.programmes || []).filter((p) => { const k = `${p.channel}|${p.start}|${p.title}`; if (seen.has(k)) return false; seen.add(k); return true; }), failedSources: results.filter((r) => r.failed).map((r) => r.id) };
    if (cacheMs > 0) epgCache = { value, expires: Date.now() + cacheMs }; return value;
  }

  async function getLiveChannels() {
    return arrayPayload(await cached('channels', () => upstream(liveBase, '/channels')))
      .map((x) => {
        const slug = safeSlug(x.slug || x.id || x.name);
        const embeds = Array.isArray(x.embeds) ? x.embeds.map((embed) => {
          const url = embed?.embed_url || embed?.url || embed?.href || '';
          return { ...embed, ...(isKnownBlockedPlayerUrl(url) ? { sourceStatus: 'blocked-upstream' } : {}) };
        }) : [];
        return {
          ...x,
          embeds,
          source: 'live-tv',
          playbackMode: x.playbackMode || 'external-page',
          fallbackUrl: slug ? `https://rdcanais.pro/${slug}` : ''
        };
      });
  }
  function channelMatchKey(value) {
    return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  }
  function mergeGuiRepoChannels(items, guiChannels) {
    const byName = new Map();
    for (const item of items) {
      const key = channelMatchKey(item.name || item.title || item.id);
      if (key && !byName.has(key)) byName.set(key, item);
    }
    for (const gui of guiChannels) {
      const key = channelMatchKey(gui.name || gui.title || gui.id);
      const existing = key ? byName.get(key) : null;
      if (!existing) {
        items.push(gui);
        if (key) byName.set(key, gui);
        continue;
      }
      Object.assign(existing, {
        guirepoId: gui.guirepoId || gui.id,
        providerSources: gui.providerSources || [],
        providers: gui.providers || []
      });
    }
    return items;
  }
  function xtreamChannelMatchKey(value) {
    return channelMatchKey(String(value || '').replace(/\b(?:4k|uhd|fhd|full\s*hd|hd|sd|h\.?265|h\.?264|sp|rj|mg|pr|sc|rs|ba)\b/gi, ' '));
  }
  function embedCanaisPlayerUrl(value) {
    const playerUrl = safeHttpUrl(value, 'URL de player Embed Canais');
    if (/^(?:www\.)?embedcanaisdetv\.xyz$/i.test(playerUrl.hostname) && /\/e\/index\.php$/i.test(playerUrl.pathname)) {
      const channel = String(playerUrl.searchParams.get('canal') || '').replace(/[^a-z0-9_-]/gi, '');
      if (channel) return `https://2910.playerembcanais.com/${channel}/`;
    }
    return playerUrl.toString();
  }
  function addEmbedCanaisPlayers(channels, embedChannels) {
    const byName = new Map();
    for (const channel of embedChannels) {
      for (const value of [channel.slug, channel.name, channel.title]) {
        const key = channelMatchKey(value);
        if (key && !byName.has(key)) byName.set(key, channel);
      }
    }
    return channels.map((channel) => {
      const matchKey = channelMatchKey(channel.name || channel.title || channel.id);
      const match = byName.get(matchKey);
      if (!match) return channel;
      let playerUrl = '';
      try { playerUrl = embedCanaisPlayerUrl(match.sourceUrl || match.href || match.url || match.source_url); }
      catch { return channel; }
      const embed = { name: 'Embed Canais', provider: 'Embed Canais', source_name: 'Embed Canais', quality: 'FULL HD', embed_url: playerUrl };
      const embeds = Array.isArray(channel.embeds) ? channel.embeds : [];
      const existing = embeds.some((item) => String(typeof item === 'string' ? item : item?.embed_url || item?.url || '') === playerUrl);
      return existing ? channel : { ...channel, embeds: [...embeds, embed] };
    });
  }
  function categoriesFromXtream(catalog) {
    if (Array.isArray(catalog.categories) && catalog.categories.length) return catalog.categories;
    const groups = new Map();
    for (const item of catalog.items || []) {
      const name = String(item.categoryName || item.categoryNames?.[0] || '').trim();
      if (!name) continue;
      const sourceId = String(item.sourceId || '');
      const categoryId = String(item.categoryId || name);
      const id = `xtream-${sourceId}-${categoryId}`;
      const current = groups.get(id) || { id, name, source: 'xtream', sourceId, count: 0 };
      current.count += 1;
      groups.set(id, current);
    }
    return [...groups.values()];
  }
  function categoriesFromEmbedCanais(channels) {
    const groups = new Map();
    for (const channel of channels) {
      const name = String(channel.category || channel.categoryName || 'Outros').trim() || 'Outros';
      const id = `embedcanais-${name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
      const current = groups.get(id) || { id, name, source: 'embedcanais', sourceId: 'embedcanais', count: 0 };
      current.count += 1;
      groups.set(id, current);
    }
    return [...groups.values()];
  }
  app.get('/api/v1/xtream/sources', (_req, res) => res.json({ configured: configuredXtreamSources.length > 0, sources: xtream.listSources() }));
  app.get('/api/v1/categories', async (req, res) => {
    try {
      const source = String(req.query.source || 'all');
      if (!['all', 'embedtv', 'embedcanais', 'guirepo', 'xtream'].includes(source)) return res.status(400).json({ error: 'source inválida', requestId: req.requestId });
      let categories = source === 'xtream' || source === 'embedcanais' || source === 'guirepo' ? [] : staticCategories;
      let failedSources = [];
      let failedSourceDetails = [];
      let xtreamConfigured = configuredXtreamSources.length > 0;
      if (source === 'embedcanais' || source === 'all') {
        try { categories = [...categories, ...categoriesFromEmbedCanais(await getEmbedCanaisChannels())]; }
        catch { if (source === 'embedcanais') throw new Error('Catálogo Embed Canais indisponível'); failedSources.push('embedcanais'); }
      }
      if (source === 'all' || source === 'xtream') {
        const catalog = await xtream.getCatalog({ sourceId: String(req.query.sourceId || '') });
        categories = [...categories, ...categoriesFromXtream(catalog)];
        failedSources = catalog.failedSources;
        failedSourceDetails = catalog.failedSourceDetails || [];
        xtreamConfigured = catalog.configured;
      }
      if (source === 'guirepo' || source === 'all') {
        try { categories = [...categories, ...(await guirepo.getCategories())]; }
        catch { if (source === 'guirepo') throw new Error('Catálogo GuiRepo indisponível'); failedSources.push('guirepo'); }
      }
      const seen = new Set();
      categories = categories.filter((category) => {
        const key = String(category.id || category.name || JSON.stringify(category));
        if (seen.has(key)) return false;
        seen.add(key); return true;
      });
      res.json({ categories, xtreamConfigured, failedSources, failedSourceDetails });
    } catch { res.status(502).json({ error: 'Não foi possível carregar categorias Xtream', requestId: req.requestId }); }
  });
  app.get('/api/v1/channels', async (req, res) => {
    try {
      const source = String(req.query.source || 'all');
      if (!['all', 'embedtv', 'embedcanais', 'guirepo', 'live', 'xtream'].includes(source)) return res.status(400).json({ error: 'source inválida', requestId: req.requestId });
      let items = [];
      let failedSources = [];
      let failedSourceDetails = [];
      let sourceStatus = [];
      let xtreamConfigured = configuredXtreamSources.length > 0;
      if (source === 'embedtv') items = await getEmbedChannels();
      if (source === 'embedcanais') items = await getEmbedCanaisChannels();
      if (source === 'guirepo') items = await guirepo.getChannels();
      if (source === 'live') {
        const [liveResult, embedCanaisResult, guirepoResult] = await Promise.allSettled([getLiveChannels(), getEmbedCanaisChannels(), guirepo.getChannels()]);
        if (liveResult.status === 'rejected') throw liveResult.reason;
        items = liveResult.value;
        if (embedCanaisResult.status === 'fulfilled') items = addEmbedCanaisPlayers(items, embedCanaisResult.value);
        else failedSources.push('embedcanais');
        if (guirepoResult.status === 'fulfilled') {
          items = mergeGuiRepoChannels(items, guirepoResult.value);
        } else failedSources.push('guirepo');
      }
      if (source === 'xtream') {
        const catalog = await xtream.getCatalog({ sourceId: String(req.query.sourceId || '') });
        if (catalog.unknownSource) return res.status(404).json({ error: 'Fonte Xtream não configurada', requestId: req.requestId, items: [], total: 0, failedSources: catalog.failedSources, failedSourceDetails: catalog.failedSourceDetails || [] });
        items = catalog.items;
        failedSources = catalog.failedSources;
        failedSourceDetails = catalog.failedSourceDetails || [];
        sourceStatus = catalog.sources;
        xtreamConfigured = catalog.configured;
      }
      if (source === 'all') {
        const [embedResult, embedCanaisResult, liveResult, xtreamResult, guirepoResult] = await Promise.allSettled([
          getEmbedChannels(), getEmbedCanaisChannels(), getLiveChannels(), xtream.getCatalog(), guirepo.getChannels()
        ]);
        if (embedResult.status === 'fulfilled') items.push(...embedResult.value);
        else failedSources.push('embedtv');
        if (embedCanaisResult.status === 'fulfilled') items.push(...embedCanaisResult.value);
        else failedSources.push('embedcanais');
        if (liveResult.status === 'fulfilled') {
          const liveItems = embedCanaisResult.status === 'fulfilled'
            ? addEmbedCanaisPlayers(liveResult.value, embedCanaisResult.value)
            : liveResult.value;
          items = mergeGuiRepoChannels([...items, ...liveItems], guirepoResult.status === 'fulfilled' ? guirepoResult.value : []);
        } else if (guirepoResult.status === 'fulfilled') {
          items = mergeGuiRepoChannels(items, guirepoResult.value);
        }
        else failedSources.push('live-tv');
        if (xtreamResult.status === 'fulfilled') {
          items.push(...xtreamResult.value.items);
          failedSources.push(...xtreamResult.value.failedSources);
          failedSourceDetails.push(...(xtreamResult.value.failedSourceDetails || []));
          sourceStatus = xtreamResult.value.sources;
          xtreamConfigured = xtreamResult.value.configured;
        } else failedSources.push('xtream');
        if (guirepoResult.status !== 'fulfilled') failedSources.push('guirepo');
      }
      const q = String(req.query.search || '').trim().toLowerCase();
      const category = String(req.query.category || '').trim().toLowerCase();
      if (q) items = items.filter((x) => `${x.name || x.title || ''} ${(x.categories || []).join(' ')} ${(x.categoryNames || []).join(' ')}`.toLowerCase().includes(q));
      if (category) items = items.filter((x) => [...(x.categories || []), ...(x.categoryNames || []), x.categoryName || ''].some((name) => String(name).toLowerCase().includes(category)));
      const unique = new Map();
      for (const item of items) unique.set(String(item.id || `${item.sourceId || item.source || ''}:${item.name || item.title || ''}`), item);
      items = [...unique.values()];
      const limit = clampInt(req.query.limit, 200, 1, 500); const offset = clampInt(req.query.offset, 0, 0, 1000000);
      res.json({ items: items.slice(offset, offset + limit), total: items.length, offset, limit, xtreamConfigured, sources: sourceStatus, failedSources: [...new Set(failedSources)], failedSourceDetails, partial: failedSources.length > 0 });
    } catch { res.status(502).json({ error: 'API de TV ao vivo indisponível', requestId: req.requestId }); }
  });
  app.get('/api/v1/channels/:id/streams', async (req, res) => {
    try {
      const id = String(req.params.id);
      // Canais Xtream são publicados no catálogo como xtream-{sourceId}-{streamId}.
      // Antes, a rota só reconhecia GuiRepo/live/EmbedTV e devolvia 404 para
      // CLBTW, BlackBR, CDN4K, Lotlotdois e demais fontes Xtream.
      if (id.startsWith('xtream-')) {
        const source = [...configuredXtreamSources]
          .sort((a, b) => String(b.id).length - String(a.id).length)
          .find((item) => id.startsWith(`xtream-${item.id}-`));
        if (!source) return res.status(404).json({ error: 'Fonte Xtream não configurada', requestId: req.requestId });
        const streamId = id.slice(`xtream-${source.id}-`.length);
        if (!streamId) return res.status(404).json({ error: 'Stream Xtream inválido', requestId: req.requestId });
        const extension = String(req.query.extension || 'ts').replace(/^\./, '').toLowerCase();
        const safeExtension = /^(?:ts|m3u8|mp4|mkv|avi)$/i.test(extension) ? extension : 'ts';
        const url = `${source.base}/live/${encodeURIComponent(source.username)}/${encodeURIComponent(source.password)}/${encodeURIComponent(streamId)}.${encodeURIComponent(safeExtension)}`;
        const stream = {
          name: `${source.name} • ${streamId}`,
          provider: source.name,
          sourceId: source.id,
          url,
          type: safeExtension === 'm3u8' ? 'hls' : 'url',
          playbackMode: 'xtream'
        };
        return res.json({ items: [stream], streams: [stream], total: 1, source: 'xtream', channelId: id });
      }
      if (id.startsWith('guirepo-') || id.startsWith('grtv:')) {
        const streams = await guirepo.getStreams(id);
        const preserved = [...streams];
        // O alvo TV a Cabo pode ser uma página protegida e não gerar HLS no
        // servidor. Ainda assim, não remova a opção do player: o cliente
        // pode abrir o alvo externo e a fonte permanece selecionável.
        const guiChannels = await guirepo.getChannels().catch(() => []);
        const guiChannel = guiChannels.find((item) => String(item.id) === id) || await guirepo.getChannel(id).catch(() => null);
        const hasTvaCabo = preserved.some((item) => /tv\s*a\s*cabo|tvacabo/i.test(`${item.provider || ''} ${item.source || ''} ${item.label || ''}`));
        if (!hasTvaCabo) {
          const source = (guiChannel?.providerSources || []).find((item) => String(item.provider || '').toLowerCase() === 'tvacabo');
          const targetUrl = source?.target?.url || source?.target?.playerUrl || '';
          if (targetUrl) preserved.push({
            name: source.name || guiChannel.name || 'TV a Cabo',
            label: `TV a Cabo - ${source.name || guiChannel.name || 'Canal'}`,
            provider: 'TV a Cabo',
            source: 'TV a Cabo',
            url: targetUrl,
            type: 'url',
            playbackMode: 'external-page',
            external: true
          });
        }
        return res.json({ items: preserved, streams: preserved, total: preserved.length, source: 'guirepo' });
      }
      const live = await getLiveChannels().catch(() => []);
      let channel = live.find((item) => String(item.id) === id);
      let source = 'live-tv';
      if (channel) {
        // O catálogo live é a experiência principal. Mesmo quando o cliente
        // chama esta rota diretamente, anexar aqui os providers GuiRepo pelo
        // nome evita perder BRFlix, EmbedTV, RedeCanais, TV a Cabo e Rei.
        const guiChannels = await guirepo.getChannels().catch(() => []);
        const guiKey = channelMatchKey(channel.name || channel.title || channel.id);
        const gui = guiChannels.find((item) => channelMatchKey(item.name || item.title || item.id) === guiKey);
        if (gui) channel = { ...channel, guirepoId: gui.guirepoId || gui.id, providerSources: gui.providerSources || [], providers: gui.providers || [] };
        const embedCanais = await getEmbedCanaisChannels().catch(() => []);
        channel = addEmbedCanaisPlayers([channel], embedCanais)[0];
      }
      if (!channel) {
        channel = (await getEmbedChannels()).find((item) => String(item.id) === id);
        source = 'embedtv';
      }
      if (!channel) {
        channel = (await getEmbedCanaisChannels()).find((item) => String(item.id) === id);
        source = 'embedcanais';
      }
      if (!channel) return res.status(404).json({ error: 'Canal não encontrado', requestId: req.requestId });
      const streams = [];
      for (const field of [channel.errorTxtUrl, channel.errorTxt, channel.error_txt_url, channel.error_txt]) {
        if (!field || !isDirectMediaUrl(field) && !/\/error\.txt(?:$|[?#])/i.test(String(field))) continue;
        streams.push({ name: channel.source_name || 'EmbedTV', provider: source === 'embedtv' ? 'EmbedTV' : 'APITV', url: String(field), type: 'hls', referer: channel.sourceUrl || '' });
      }
      for (const embed of Array.isArray(channel.embeds) ? channel.embeds : []) {
        const url = typeof embed === 'string' ? embed : embed?.embed_url || embed?.url || embed?.href;
        if (!url) continue;
        if (isDirectMediaUrl(url) || /\/error\.txt(?:$|[?#])/i.test(String(url))) {
          streams.push({ name: embed.provider || embed.name || 'Player', provider: embed.provider || embed.name || source, url: String(url), type: 'hls', playbackMode: 'hls' });
        } else if (source === 'live-tv') {
          const resolved = await resolveLivePlayerStream(String(url), embed.provider || embed.name || channel.name || 'Rei dos Canais');
          for (const stream of resolved) streams.push({ ...stream, provider: 'Rei dos Canais' });
        }
      }
      if (channel.guirepoId) {
        const gui = await guirepo.getStreams(String(channel.guirepoId)).catch(() => []);
        for (const stream of gui) streams.push({ ...stream, provider: stream.source || stream.provider || 'GuiRepo', type: 'hls', playbackMode: 'hls' });
      }
      if (source === 'live-tv') {
        const liveName = xtreamChannelMatchKey(channel.name || channel.title || '');
        const extraSourceIds = ['cdn4k', 'blackbr', 'teleflixhd', 'lotlotdois'];
        for (const sourceId of extraSourceIds) {
          const xtreamSource = configuredXtreamSources.find((item) => item.id === sourceId);
          if (!xtreamSource || !liveName) continue;
          try {
            const catalog = await xtream.getCatalog({ sourceId });
            const matches = (catalog.items || []).filter((item) => xtreamChannelMatchKey(item.name) === liveName).slice(0, 3);
            for (const item of matches) {
              const extension = String(item.extension || 'ts').replace(/^\./, '').toLowerCase();
              const streamUrl = `${xtreamSource.base}/live/${encodeURIComponent(xtreamSource.username)}/${encodeURIComponent(xtreamSource.password)}/${encodeURIComponent(item.streamId)}.${encodeURIComponent(extension)}`;
              streams.push({
                name: `${xtreamSource.name} • ${item.name}`,
                provider: xtreamSource.name,
                sourceId,
                url: streamUrl,
                type: extension === 'm3u8' ? 'hls' : 'url',
                playbackMode: 'xtream'
              });
            }
          } catch { /* fontes Xtream opcionais não devem derrubar os players existentes */ }
        }
      }
      const unique = [...new Map(streams.map((item) => [`${item.url}|${item.provider}`, item])).values()];
      return res.json({ items: unique, streams: unique, total: unique.length, source, channelId: id });
    } catch { res.status(502).json({ error: 'Streams de canal indisponíveis', requestId: req.requestId }); }
  });
  app.get('/api/v1/channels/:id', async (req, res) => {
    try {
      const id = String(req.params.id);
      if (id.startsWith('guirepo-')) {
        const item = await guirepo.getChannel(id);
        return item ? res.json(item) : res.status(404).json({ error: 'Canal GuiRepo não encontrado', requestId: req.requestId });
      }
      if (id.startsWith('embedcanais-')) {
        const item = (await getEmbedCanaisChannels()).find((channel) => channel.id === id);
        return item ? res.json(item) : res.status(404).json({ error: 'Canal não encontrado', requestId: req.requestId });
      }
      const liveChannels = await getLiveChannels().catch(() => []);
      const liveItem = liveChannels.find((channel) => channel.id === id);
      if (liveItem) {
        const embedCanais = await getEmbedCanaisChannels().catch(() => []);
        return res.json(addEmbedCanaisPlayers([liveItem], embedCanais)[0]);
      }
      const [embedChannels, embedCanais] = await Promise.all([getEmbedChannels(), getEmbedCanaisChannels().catch(() => [])]);
      const embedItem = embedChannels.find((channel) => channel.id === id);
      return embedItem ? res.json(addEmbedCanaisPlayers([embedItem], embedCanais)[0]) : res.status(404).json({ error: 'Canal não encontrado', requestId: req.requestId });
    } catch { return res.status(502).json({ error: 'Catálogo de canais indisponível', requestId: req.requestId }); }
  });
  app.get('/api/v1/sports', async (req, res) => {
    try {
      const source = String(req.query.source || 'all');
      if (!['all', 'live', 'guirepo'].includes(source)) return res.status(400).json({ error: 'source inválida', requestId: req.requestId });
      const items = [];
      const failedSources = [];
      if (source === 'all' || source === 'live') {
        try {
          const raw = arrayPayload(await cached('sports', () => upstream(liveBase, '/sports')), ['data', 'sports', 'events', 'items']);
          const seen = new Set();
          for (const item of raw) {
            const title = String(item?.title || item?.name || item?.id || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
            const start = String(item?.start_timestamp || item?.start_time || item?.starts_at || '').slice(0, 32);
            const key = `${String(item?.id || '')}|${title}|${start}`;
            if (!title || seen.has(key)) continue;
            seen.add(key);
            items.push({ ...item, source: 'live-tv', source_name: item.source_name || 'Rei dos Canais' });
          }
        }
        catch { failedSources.push('live-tv'); }
      }
      // /sports é o catálogo de eventos ao vivo do Rei dos Canais. O GuiRepo
      // permanece disponível somente em /api/v1/guirepo/events, para não criar
      // uma segunda cópia do mesmo jogo no catálogo principal.
      if (source === 'guirepo') {
        try { items.push(...await guirepo.getEvents()); }
        catch { failedSources.push('guirepo'); }
      }
      res.json({ items, total: items.length, failedSources, partial: failedSources.length > 0, source: source === 'guirepo' ? 'guirepo' : 'Rei dos Canais' });
    } catch { res.status(502).json({ error: 'Eventos esportivos indisponíveis' }); }
  });
  app.get('/api/v1/guirepo/events', async (_req, res) => { try { const items = await guirepo.getEvents(); res.json({ items, total: items.length, source: 'guirepo' }); } catch { res.status(502).json({ error: 'Eventos GuiRepo indisponíveis' }); } });
  app.get('/api/v1/sports/:id/streams', async (req, res) => {
    try {
      const id = String(req.params.id);
      if (id.startsWith('guirepo-')) {
        const streams = await guirepo.getStreams(id);
        return res.json({ items: streams, streams, total: streams.length, source: 'guirepo' });
      }
      const direct = [];
      const valid = (value) => /^https?:\/\//i.test(String(value || '')) && /\.(?:m3u8|mpd|mp4)(?:$|[?#])/i.test(String(value)) || /(?:error\.txt|__index\.txt)(?:$|[?#])/i.test(String(value || ''));
      try {
        const item = await upstream(liveBase, `/sports/${encodeURIComponent(id)}`);
        const embeds = arrayPayload(item, ['embeds', 'streams', 'players', 'data']);
        for (const embed of embeds) {
          for (const key of ['url', 'stream_url', 'hls_url', 'm3u8', 'playback_url']) if (valid(embed?.[key])) direct.push({ url: embed[key], label: embed.label || embed.provider || 'Rei dos Canais', source: 'Rei dos Canais', type: 'hls' });
        }
        const resolved = await Promise.all(embeds.map(async (embed) => {
          const playerUrl = embed?.embed_url || embed?.url || embed?.href;
          if (!playerUrl || isDirectMediaUrl(playerUrl)) return [];
          return resolveLivePlayerStream(String(playerUrl), embed.provider || embed.label || 'Rei dos Canais');
        }));
        for (const stream of resolved.flat()) direct.push({ ...stream, provider: 'Rei dos Canais' });
      } catch { /* usa o snapshot abaixo */ }
      const fallback = readEventData(localEventsFile).events.find((event) => String(event.id) === id || String(event.slug) === id);
      if (fallback) {
        const values = [];
        for (const value of [fallback.errorTxt, ...(fallback.players || []), ...(fallback.streams || []).flatMap((stream) => [stream.errorTxt, stream.hlsUrl, stream.hls_url, stream.stream_url])]) if (valid(value)) values.push(value);
        for (const url of values) direct.push({ url, label: 'EmbedTV (fallback)', source: 'EmbedTV', type: 'hls' });
      }
      const unique = [...new Map(direct.map((stream) => [stream.url, stream])).values()];
      return res.json({ items: unique, streams: unique, total: unique.length, source: unique.length ? 'Rei dos Canais' : 'EmbedTV fallback' });
    } catch { res.status(502).json({ error: 'Streams do evento GuiRepo indisponíveis', requestId: req.requestId }); }
  });
  app.get('/api/v1/embedtv/events', async (_req, res) => { try { res.json({ items: arrayPayload(await embed('/api/events'), ['events', 'items', 'data']), source: 'EmbedTV API/fallback' }); } catch { res.status(502).json({ error: 'Eventos EmbedTV indisponíveis' }); } });
  app.get('/api/v1/embedtv/epg', async (_req, res) => { try { res.json({ items: arrayPayload(await embed('/api/epg_all'), ['channels', 'data', 'items']) }); } catch { res.status(502).json({ error: 'EPG EmbedTV indisponível' }); } });
  app.get('/api/v1/epg', async (req, res) => { try { const epg = await loadEpg(String(req.query.refresh || '') === '1'); const id = String(req.query.channelId || ''); res.json({ ...epg, channels: id ? epg.channels.filter((x) => x.id === id) : epg.channels, programmes: id ? epg.programmes.filter((x) => x.channel === id) : epg.programmes }); } catch { res.status(502).json({ error: 'Não foi possível carregar o EPG', channels: [], programmes: [] }); } });
  app.get('/api/v1/live-tv/health', async (_req, res) => {
    const guirepoHealth = await guirepo.health().catch((error) => ({ configured: true, channels: 0, events: 0, channelError: String(error?.message || error) }));
    res.json({ ok: true, staticChannels: staticChannels.length, categories: staticCategories.length, epgConfigured: epgSources.length > 0, liveTvConfigured: true, embedTvConfigured: true, embedCanaisConfigured: true, guirepoConfigured: true, guirepo: guirepoHealth, xtreamConfigured: configuredXtreamSources.length > 0, xtreamSources: xtream.listSources().map((source) => source.id) });
  });
  app.use((_req, res) => res.status(404).json({ error: 'Rota não encontrada' }));
  return app;
}

if (require.main === module) {
  const port = clampInt(readAppConfig().PORT, 7000, 1, 65535);
  createApp().listen(port, '0.0.0.0', () => console.log(`[tv-api] listening on ${port}`));
}
module.exports = { createApp, readChannelData, readAppConfig, loadEpgSources, parseEpgXml, xmltvTime, mapStaticChannel };
