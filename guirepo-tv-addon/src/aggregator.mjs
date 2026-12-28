import { eventPoster } from "./event-cards.mjs";
import { USER_AGENT, fetchText, formatEventDateLabel, normalizeChannelKey, originOf, stripDiacritics } from "./http.mjs";
import { getBrFlixChannels, getBrFlixEvents, resolveBrFlixChannel, resolveBrFlixEvent } from "./providers/brflixtv.mjs";
import { getEmbedTvCatalog, resolveEmbedTvBySlug, resolveEmbedTvPlayer } from "./providers/embedtv.mjs";
import { getTvaCaboChannels, getTvaCaboEvents, resolveTvaCaboTarget } from "./providers/tvacabo.mjs";
import { getRedeCanaisTvChannels, resolveRedeCanaisTvChannel } from "./providers/redecanaistv.mjs";
import { getReiDosEmbedsChannels, getReiDosEmbedsEvents, resolveReiDosEmbedsUrl } from "./providers/reidosembeds.mjs";
import catalogSnapshot from "./catalog-snapshot.mjs";
import { hasCatalogStorage, readCatalog } from "./catalog-store.mjs";

const CHANNELS_TTL_MS = 2 * 60 * 1000;
const EVENTS_TTL_MS = 5 * 60 * 1000;

export const GENRES = [
  "Esportes",
  "TV Aberta",
  "Filmes e Séries",
  "Infantil",
  "Notícias",
  "Documentários",
  "Variedades",
  "Religiosos",
  "Músicas"
];

const PROVIDER_PRIORITY = {
  brflixtv: 1,
  embedtv: 2,
  redecanaistv: 3,
  tvacabo: 4,
  reidosembeds: 5
};

const lastGoodCatalogs = [];

let cache = {
  channels: catalogSnapshot.length ? catalogSnapshot : null,
  channelsMap: new Map(catalogSnapshot.map(channel => [channel.id, channel])),
  channelsAt: catalogSnapshot.length ? Date.now() : 0,
  events: null,
  eventsMap: new Map(),
  eventsAt: 0
};

function isGenericPoster(url) {
  if (!url) return true;
  return /favicon\.png|assets\/icon\.png|\/bg-post-event\.png$/i.test(url);
}

function posterQualityRank(url) {
  if (!url || isGenericPoster(url)) return 0;
  // Priority 1: Custom match banners (e.g. TV a Cabo / imgur match art like São Paulo x Remo)
  if (/i\.imgur\.com|esportesembed|reidoscanais/i.test(url)) return 5;
  // Priority 2: Specific team crests or competition logos (365scores HD / Rei dos Embeds team badges)
  if (/imagecache\.365scores\.com|\/img\/team\//i.test(url)) return 4;
  // Priority 3: Sport-specific themed banners (basketball, mma, american-football, etc.)
  if (/bg-post-event-[a-z]/i.test(url)) return 2;
  // Priority 4: Channel logo / other real image
  return 3;
}

function fallbackEventPoster(ev, channelsByKey) {
  for (const entry of ev.entries || []) {
    if (entry.provider === "brflixtv") {
      for (const t of entry.targets || []) {
        const key = normalizeChannelKey(t.slug || t.label || "");
        const ch = channelsByKey.get(key) || channelsByKey.get(key.replace(/1$/, ""));
        if (ch?.poster && !isGenericPoster(ch.poster)) return ch.poster;
      }
    }
  }
  return null;
}

function chooseBetterCategory(current, candidate) {
  if (!current || current === "Variedades") return candidate || "Variedades";
  return current;
}

export async function loadUnifiedChannels(force = false, suppliedLists = null) {
  const now = Date.now();
  if (!force && cache.channels && now - cache.channelsAt < CHANNELS_TTL_MS) {
    return cache.channels;
  }

  const [brRes, emRes, rcRes, tvRes, rdeRes] = suppliedLists ? suppliedLists.map((value, i) => ({status:"fulfilled", value:i === 1 ? {channels:value} : value})) : await Promise.allSettled([
    getBrFlixChannels(),
    getEmbedTvCatalog(),
    getRedeCanaisTvChannels(),
    getTvaCaboChannels(),
    getReiDosEmbedsChannels()
  ]);

  const rawLists = [
    brRes.status === "fulfilled" ? brRes.value : [],
    emRes.status === "fulfilled" ? emRes.value.channels : [],
    rcRes.status === "fulfilled" ? rcRes.value : [],
    tvRes.status === "fulfilled" ? tvRes.value : [],
    rdeRes.status === "fulfilled" ? rdeRes.value : []
  ];

  rawLists.forEach((list, i) => {
    if (list.length) lastGoodCatalogs[i] = list;
    else if (lastGoodCatalogs[i]) {
      console.warn("[catalog-stale-fallback]", i);
      rawLists[i] = lastGoodCatalogs[i];
    }
  });
  rawLists.forEach((list, i) => console.info("[catalog]", ["brflixtv", "embedtv", "redecanaistv", "tvacabo", "reidosembeds"][i], list.length));
  const byKey = new Map();
  for (const list of rawLists) {
    for (const item of list) {
      const key = normalizeChannelKey(item.name);
      if (!key) continue;
      let group = byKey.get(key);
      if (!group) {
        group = {
          id: `grtv:ch:${key}`,
          key,
          name: item.name,
          category: item.category || "Variedades",
          poster: item.poster || null,
          sources: []
        };
        byKey.set(key, group);
      } else {
        // Upgrade poster if current one is missing or generic favicon
        if (isGenericPoster(group.poster) && item.poster && !isGenericPoster(item.poster)) {
          group.poster = item.poster;
        }
        // Prefer cleaner shorter display name without FHD/HD noise if from higher-priority source
        group.category = chooseBetterCategory(group.category, item.category);
      }
      // Preserve distinct upstream options, even when a provider supplies several.
      if (!group.sources.some(s => s.provider === item.provider && JSON.stringify(s.target) === JSON.stringify(item.target))) {
        group.sources.push({
          provider: item.provider,
          providerLabel: item.providerLabel,
          name: item.name,
          target: item.target
        });
      }
    }
  }

  const unified = [...byKey.values()].map((ch) => {
    ch.sources.sort((a, b) => (PROVIDER_PRIORITY[a.provider] || 99) - (PROVIDER_PRIORITY[b.provider] || 99));
    return ch;
  });

  // A lista automática do TV a Cabo pode omitir temporariamente os canais
  // premium, embora o GuiRepo ainda tenha a página correspondente. Preserve
  // a fonte no canal unificado para que a rota /streams possa resolvê-la.
  const tvacaboFallbacks = new Map([
    ["hbo", "https://rdcanais.cc/hbo"],
    ["hbo 2", "https://rdcanais.cc/hbo2"],
    ["hbo family", "https://rdcanais.cc/hbofamily"],
    ["hbo mundi", "https://rdcanais.cc/hbomundi"],
    ["hbo pop", "https://rdcanais.cc/hbopop"],
    ["hbo signature", "https://rdcanais.cc/hbosignature"],
    ["hbo xtreme", "https://rdcanais.cc/hboxtreme"],
    ["hbo plus", "https://rdcanais.cc/hboplus"]
  ]);
  for (const channel of unified) {
    const fallbackUrl = tvacaboFallbacks.get(normalizeChannelKey(channel.name));
    if (!fallbackUrl || channel.sources.some((source) => source.provider === "tvacabo")) continue;
    channel.sources.push({
      provider: "tvacabo",
      providerLabel: "TV a Cabo",
      name: channel.name,
      target: { kind: "tvacabo", url: fallbackUrl }
    });
    channel.sources.sort((a, b) => (PROVIDER_PRIORITY[a.provider] || 99) - (PROVIDER_PRIORITY[b.provider] || 99));
  }

  // Sort: multi-source channels first within category order, then alphabetically
  const catRank = new Map(GENRES.map((g, i) => [g, i]));
  unified.sort((a, b) => {
    const ca = catRank.has(a.category) ? catRank.get(a.category) : 99;
    const cb = catRank.has(b.category) ? catRank.get(b.category) : 99;
    if (ca !== cb) return ca - cb;
    if (b.sources.length !== a.sources.length) return b.sources.length - a.sources.length;
    return a.name.localeCompare(b.name, "pt-BR");
  });

  if (unified.length > 0) {
    cache.channels = unified;
    cache.channelsMap = new Map(unified.map((c) => [c.id, c]));
    cache.channelsAt = now;
  }
  return unified;
}

function normalizeTeamName(raw) {
  return stripDiacritics(String(raw || "").toLowerCase())
    .replace(/\bolympiakos\b/g, "olympiacos")
    .replace(/\brb bragantino\b/g, "bragantino")
    .replace(/\bathletico\b/g, "atletico")
    .replace(/\b(fc|cf|ac|sc|ec|afc|sfc|cp|cd|ud|sd|ca|se|cr|club|clube|de|do|da)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function teamNamesMatch(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const ta = a.split(" ").filter(Boolean);
  const tb = b.split(" ").filter(Boolean);
  const [shorter, longer] = ta.length <= tb.length ? [ta, new Set(tb)] : [tb, new Set(ta)];
  return shorter.some((w) => w.length >= 4) && shorter.every((w) => longer.has(w));
}

function normalizeEventKey(title) {
  const cleaned = stripDiacritics(String(title || "").toLowerCase())
    .replace(/\s+(?:vs\.?|v\.|×)\s+/g, " x ");
  const parts = cleaned.split(/\s+x\s+/);
  if (parts.length === 2) {
    const a = normalizeTeamName(parts[0]).replace(/\s+/g, "-");
    const b = normalizeTeamName(parts[1]).replace(/\s+/g, "-");
    if (a && b) return [a, b].sort().join("-x-");
  }
  return cleaned.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function eventMatchKey(event, events) {
  const own = normalizeEventKey(event.title);
  const ownTeams = String(event.title).split(/\s+(?:x|vs\.?|v\.|\u00d7)\s+/i);
  const day = String(event.sortKey || "99999999").slice(0, 8);
  if (ownTeams.length === 2) {
    const a1 = normalizeTeamName(ownTeams[0]);
    const a2 = normalizeTeamName(ownTeams[1]);
    const matches = new Set([own]);
    for (const candidate of events) {
      const cTeams = String(candidate.title).split(/\s+(?:x|vs\.?|v\.|\u00d7)\s+/i);
      if (cTeams.length !== 2) continue;
      const otherDay = String(candidate.sortKey || "99999999").slice(0, 8);
      if (day !== "99999999" && otherDay !== "99999999" && day !== otherDay) continue;
      if (!event.timeStr || !candidate.timeStr || event.timeStr !== candidate.timeStr) continue;
      const b1 = normalizeTeamName(cTeams[0]);
      const b2 = normalizeTeamName(cTeams[1]);
      if ((teamNamesMatch(a1, b1) && teamNamesMatch(a2, b2)) || (teamNamesMatch(a1, b2) && teamNamesMatch(a2, b1))) {
        matches.add(normalizeEventKey(candidate.title));
      }
    }
    return matches.size <= 2 ? [...matches].sort()[0] : own;
  }
  const text = ` ${normalizeTeamName(event.title)} `;
  const matches = new Set();
  for (const candidate of events) {
    const teams = String(candidate.title).split(/\s+(?:x|vs\.?|v\.|\u00d7)\s+/i);
    if (teams.length !== 2) continue;
    const otherDay = String(candidate.sortKey || "99999999").slice(0,8);
    if (day !== "99999999" && otherDay !== "99999999" && day !== otherDay) continue;
    if (event.timeStr && candidate.timeStr && event.timeStr !== candidate.timeStr) continue;
    if (teams.every(t => text.includes(` ${normalizeTeamName(t)} `))) matches.add(normalizeEventKey(candidate.title));
  }
  return matches.size === 1 ? [...matches][0] : own;
}

export async function loadUnifiedEvents(force = false, suppliedLists = null) {
  const now = Date.now();
  if (!force && cache.events && now - cache.eventsAt < EVENTS_TTL_MS) {
    return cache.events;
  }

  const [brRes, tvRes, emRes, rdeRes] = suppliedLists ? suppliedLists.map((value, i) => ({status:"fulfilled", value:i === 2 ? {events:value} : value})) : await Promise.allSettled([
    getBrFlixEvents(),
    getTvaCaboEvents(),
    getEmbedTvCatalog(),
    getReiDosEmbedsEvents()
  ]);

  const rawEvents = [
    ...(brRes.status === "fulfilled" ? brRes.value : []),
    ...(tvRes.status === "fulfilled" ? tvRes.value : []),
    ...(emRes.status === "fulfilled" ? emRes.value.events : []),
    ...(rdeRes.status === "fulfilled" ? rdeRes.value : [])
  ];

  // Deduplicate similar events across providers by normalized team/title key
  const byKey = new Map();
  for (const ev of rawEvents) {
    const normTitle = eventMatchKey(ev, rawEvents);
    const day = String(ev.sortKey || "99999999").slice(0, 8);
    const eventKey = `${normTitle}:${day}`;
    if (!normTitle) continue;

    let group = byKey.get(eventKey) || [...byKey.values()].find(g => g.titleKey === normTitle && (g.day === "99999999" || day === "99999999"));
    if (!group) {
      group = {
        id: `grtv:ev:${eventKey}`,
        titleKey: normTitle,
        day,
        title: ev.title,
        competition: ev.competition || "",
        sport: ev.sport || "",
        isLive: ev.isLive,
        statusBadge: ev.statusBadge,
        timeStr: ev.timeStr || "",
        sortKey: ev.sortKey || "9999999999:99",
        poster: ev.poster || null,
        entries: []
      };
      byKey.set(eventKey, group);
    } else {
      if (ev.isLive && !group.isLive) {
        group.isLive = true;
        group.statusBadge = "AO VIVO";
      }
      if (group.day === "99999999" && day !== "99999999") {
        group.day = day;
        group.sortKey = ev.sortKey || group.sortKey;
      }
      if (!group.timeStr && ev.timeStr) group.timeStr = ev.timeStr;
      if (!/\s+x\s+/i.test(group.title) && /\s+x\s+/i.test(ev.title)) {
        group.title = ev.title;
      }
      if (!group.sport && ev.sport) {
        group.sport = ev.sport;
      }
      const genericComp = (c) => !c || c === "Rei dos Embeds" || c === "EmbedTV";
      if (genericComp(group.competition) && !genericComp(ev.competition)) {
        group.competition = ev.competition;
      }
      if (posterQualityRank(ev.poster) > posterQualityRank(group.poster)) {
        group.poster = ev.poster;
      }
    }
    group.entries.push(ev);
  }

  const channels = cache.channels || await getUnifiedChannels();
  const channelsByKey = new Map(channels.map((c) => [c.key, c]));

  const unified = [...byKey.values()].map((ev) => {
    if (isGenericPoster(ev.poster)) {
      ev.poster = fallbackEventPoster(ev, channelsByKey);
    }
    return ev;
  }).sort((a, b) => {
    if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
    return String(a.sortKey).localeCompare(String(b.sortKey));
  });

  cache.events = unified;
  cache.eventsMap = new Map(unified.map((e) => [e.id, e]));
  cache.eventsAt = now;
  return unified;
}

export function formatEventTitle(ev, nowMs = Date.now()) {
  const dayKey = ev.day || String(ev.sortKey || "").slice(0, 8);
  const dateLabel = formatEventDateLabel(dayKey, nowMs);
  const when = [dateLabel, ev.timeStr].filter(Boolean).join(" ");
  const prefix = when ? `[${ev.statusBadge} - ${when}]` : `[${ev.statusBadge}]`;
  const comp = ev.competition ? ` (${ev.competition})` : "";
  return `${prefix} ${ev.title}${comp}`;
}

export async function getMetaById(id, baseOrigin = "") {
  if (id.startsWith("grtv:ev:")) {
    await getUnifiedEvents();
    const ev = cache.eventsMap.get(id);
    if (!ev) return null;
    const providers = [...new Set(ev.entries.map((e) => e.providerLabel))].join(", ");
    return {
      id: ev.id,
      type: "channel",
      name: formatEventTitle(ev),
      poster: eventPoster(ev, baseOrigin) || undefined,
      background: eventPoster(ev, baseOrigin) || undefined,
      posterShape: "landscape",
      genres: ["Esportes", ev.statusBadge],
      description: `${ev.competition ? `${ev.competition} • ` : ""}Agendas: ${providers}. Fontes de reproducao consultadas ao abrir.`
    };
  }

  if (id.startsWith("grtv:ch:")) {
    await getUnifiedChannels();
    const ch = cache.channelsMap.get(id);
    if (!ch) return null;
    const providers = [...new Set(ch.sources.map((s) => s.providerLabel))].join(", ");
    return {
      id: ch.id,
      type: "channel",
      name: ch.name,
      poster: ch.poster || undefined,
      background: ch.poster || undefined,
      posterShape: "landscape",
      genres: [ch.category],
      description: `Canal ao vivo (${ch.category}) • Fontes disponíveis: ${providers}`
    };
  }
  return null;
}

async function resolveSingleChannelSource(src) {
  return (await resolveSingleChannelTarget(src)).map(stream => ({...stream, providerId:src.provider}));
}

async function resolveSingleEventEntry(entry) {
  return (await resolveSingleEventTarget(entry)).map(stream => ({...stream, providerId:entry.provider}));
}

async function resolveSingleChannelTarget(src) {
  const t = src.target;
  if (!t) return [];
  switch (t.kind) {
    case "channel":
      return resolveBrFlixChannel(t.slug);
    case "embedtv":
      return resolveEmbedTvPlayer(t.playerUrl, `EmbedTV • ${src.name}`);
    case "redecanaistv":
      return resolveRedeCanaisTvChannel(t);
    case "tvacabo":
      return resolveTvaCaboTarget(t.url, `TV a Cabo • ${src.name}`);
    case "reidosembeds":
      return resolveReiDosEmbedsUrl(t.url);
    default:
      return [];
  }
}

async function resolveSingleEventTarget(ev) {
  switch (ev.provider) {
    case "brflixtv":
      return resolveBrFlixEvent(ev);
    case "embedtv":
      return resolveEmbedTvPlayer(ev.playerUrl, "EmbedTV");
    case "tvacabo": {
      const settled = await Promise.allSettled(
        (ev.embeds || []).slice(0, 4).map((em) => resolveTvaCaboTarget(em.url, `TV a Cabo • ${em.provider}`))
      );
      return settled.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
    }
    case "reidosembeds":
      return resolveReiDosEmbedsUrl(ev.eventUrl);
    default:
      return [];
  }
}

async function resolveCrossProviderChannelsForEvent(ev, provider = null) {
  const channelCandidates = [];
  const seenKeys = new Set();

  for (const entry of ev.entries || []) {
    const targets = entry.targets || (entry.embeds || []).map(em => ({ label: em.provider }));
    for (const t of targets) {
      const raw = t.slug || t.label || "";
      const key = normalizeChannelKey(raw);
      if (!key || key.length < 3 || seenKeys.has(key)) continue;
      // Also normalize cazetv1 -> cazetv, sportv1 -> sportv, espn1 -> espn
      const altKey = key.replace(/1$/, "");
      if (seenKeys.has(altKey)) continue;
      seenKeys.add(key);
      channelCandidates.push({ key, altKey, label: t.label || raw });

    }
  }
  if (channelCandidates.length === 0) return [];

  const channels = cache.channels || await getUnifiedChannels();
  const byKey = new Map(channels.map((c) => [c.key, c]));
  const tasks = [];

  for (const cand of channelCandidates) {
    const matched = byKey.get(cand.key) || byKey.get(cand.altKey);
    if (matched) {
      const hasEmbedTv = matched.sources.some((s) => s.provider === "embedtv");
      for (const src of matched.sources) {
        if (src.provider === "brflixtv" || (provider && src.provider !== provider)) continue;
        tasks.push(
          resolveSingleChannelSource(src).then((list) =>
            list.map((st) => ({ ...st, label: `${st.label} (${matched.name})` }))
          )
        );
      }
      if (!hasEmbedTv && (!provider || provider === "embedtv")) {
        tasks.push(resolveEmbedTvBySlug(matched.key, `EmbedTV • ${matched.name}`));
      }
    } else if (!provider || provider === "embedtv") {
      tasks.push(resolveEmbedTvBySlug(cand.altKey || cand.key, `EmbedTV • ${cand.label}`));
    }
  }

  const settled = await Promise.allSettled(tasks);
  return settled.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
}

async function probeStreamLive(stream) {
  try {
    const hdrs = { "User-Agent": USER_AGENT, Accept: "*/*", ...(stream.headers || {}) };
    const pl = await fetchText(stream.url, { headers: hdrs, timeoutMs: 5000 });
    if (!pl.ok || !pl.text || !pl.text.trimStart().startsWith("#EXTM3U")) {
      return false;
    }
    const base = pl.url || stream.url;
    const firstUriLine = pl.text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("#"));
    if (!firstUriLine) return false;

    const firstAbs = new URL(firstUriLine, base).toString();
    const isVariant = /\.m3u8(\?|$)|__index\.txt|error\.txt/i.test(firstAbs) || pl.text.includes("#EXT-X-STREAM-INF");
    const segRef = stream.referer || `${originOf(base)}/`;
    const segHdrs = { "User-Agent": USER_AGENT, Accept: "*/*" };
    if (segRef) {
      segHdrs.Referer = segRef;
      const o = originOf(segRef);
      if (o) segHdrs.Origin = o;
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4500);
    const resp = await fetch(firstAbs, {
      method: "GET",
      headers: isVariant ? segHdrs : { ...segHdrs, Range: "bytes=0-63" },
      redirect: "follow",
      signal: ctrl.signal
    });
    clearTimeout(timer);
    try { resp.body?.cancel(); } catch {}
    if (resp.status >= 200 && resp.status < 300) return true;
    // Some live IPTV servers reject Range header with 400/405/416 — retry plain GET headers
    if (!isVariant && (resp.status === 400 || resp.status === 405 || resp.status === 416)) {
      const ctrl2 = new AbortController();
      const timer2 = setTimeout(() => ctrl2.abort(), 4000);
      const r2 = await fetch(firstAbs, { method: "GET", headers: segHdrs, redirect: "follow", signal: ctrl2.signal });
      clearTimeout(timer2);
      try { r2.body?.cancel(); } catch {}
      return r2.status >= 200 && r2.status < 300;
    }
    return false;
  } catch {
    return false;
  }
}

export async function resolveStreamsById(id, { probe = true, provider = null } = {}) {
  let rawStreams = [];

  if (id.startsWith("grtv:ev:")) {
    await getUnifiedEvents();
    const ev = cache.eventsMap.get(id);
    if (!ev) return [];
    const [directSettled, crossStreams] = await Promise.all([
      Promise.allSettled(ev.entries.filter(entry => !provider || entry.provider === provider).map((entry) => resolveSingleEventEntry(entry))),
      resolveCrossProviderChannelsForEvent(ev, provider)
    ]);
    rawStreams = [
      ...directSettled.flatMap((r) => (r.status === "fulfilled" ? r.value : [])),
      ...crossStreams
    ];
  } else if (id.startsWith("grtv:ch:")) {
    await getUnifiedChannels();
    const ch = cache.channelsMap.get(id);
    if (!ch) return [];
    const hasEmbedTv = ch.sources.some((s) => s.provider === "embedtv");
    const tasks = ch.sources.filter(src => !provider || src.provider === provider).map((src) => resolveSingleChannelSource(src).then(list => {
      console.info("[resolved]", src.provider, ch.key, list.length);
      return list;
    }));
    if (!hasEmbedTv && (!provider || provider === "embedtv")) {
      tasks.push(resolveEmbedTvBySlug(ch.key, `EmbedTV • ${ch.name}`));
    }
    const settled = await Promise.allSettled(tasks);
    rawStreams = settled.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  }

  // Preserve distinct URLs and request contexts, merging badges only for identical streams.
  const byUrl = new Map();
  const deduped = [];
  for (const s of rawStreams.sort(compareStreamPriority)) {
    if (!s || !s.url) continue;
    const dedupKey = JSON.stringify([s.url, s.referer || "", s.headers || {}]);
    const existing = byUrl.get(dedupKey);
    if (existing) {
      if (s.source && !existing.source.includes(s.source)) {
        existing.source = `${existing.source} + ${s.source}`;
      }
      continue;
    }
    const copy = { ...s };
    byUrl.set(dedupKey, copy);
    deduped.push(copy);
  }

  deduped.sort(compareStreamPriority);

  // Stable playback addresses use provider + label, so retain same-named alternatives.
  const labels = new Set();
  for (const stream of deduped) {
    const original = stream.label;
    let index = 2;
    while (labels.has(JSON.stringify([stream.providerId,stream.label]))) {
      stream.label = `${original} - Alternativa ${index++}`;
    }
    labels.add(JSON.stringify([stream.providerId,stream.label]));
  }

  // Workers reserve external requests for resolving all provider alternatives.
  // Optional playlist/segment probes are useful for local diagnostics only.
  if (!probe) return deduped;
  const probed = await Promise.all(
    deduped.map(async (s) => ({ s, ok: await probeStreamLive(s) }))
  );
  for (const p of probed) {
    if (!p.ok) console.warn("[probe-unconfirmed]", p.s.source, new URL(p.s.url).hostname);
  }
  return probed.sort((a, b) => brFlixPriority(a.s) - brFlixPriority(b.s) || Number(b.ok) - Number(a.ok)).map(({s, ok}) => ({...s, label: ok ? s.label : `${s.label} - Disponibilidade nao confirmada`}));
}

// Workers can serve consecutive requests from different isolates. Share catalog
// snapshots so a stream request does not rebuild every upstream catalog first.
const pendingCatalogs = new Map();
async function sharedCatalog(kind, force, loader, ttl) {
  if (hasCatalogStorage()) {
    const saved = await readCatalog(kind);
    const items = saved?.items || (kind === "channels" ? catalogSnapshot : []);
    cache[kind] = items;
    cache[`${kind}Map`] = new Map(items.map(item => [item.id, item]));
    cache[`${kind}At`] = Date.now();
    return items;
  }
  const stored = kind === "channels" ? cache.channels : cache.events;
  const at = kind === "channels" ? cache.channelsAt : cache.eventsAt;
  if (!force && stored && Date.now() - at < ttl) return stored;
  if (pendingCatalogs.has(kind)) return pendingCatalogs.get(kind);
  const task = (async () => {
    const shared = globalThis.caches?.default;
    const key = `https://guirepo-tv-addon.guirepo.workers.dev/_catalog-cache/v2/${kind}`;
    if (!force && shared) {
      try {
        const response = await shared.match(key);
        if (response) {
          const {items, timestamp} = await response.json();
          if (Array.isArray(items) && Date.now() - timestamp < ttl) {
            cache[kind] = items;
            cache[`${kind}Map`] = new Map(items.map(item => [item.id, item]));
            cache[`${kind}At`] = timestamp;
            return items;
          }
        }
      } catch (error) { console.warn("[catalog-cache-read]", kind, error.name); }
    }
    const items = await loader(force);
    if (items.length && shared) {
      try {
        await shared.put(key, new Response(JSON.stringify({items, timestamp:Date.now()}), {
          headers:{"Content-Type":"application/json", "Cache-Control":`public, max-age=${Math.floor(ttl/1000)}`}
        }));
      } catch (error) { console.warn("[catalog-cache-write]", kind, error.name); }
    }
    return items;
  })();
  pendingCatalogs.set(kind, task);
  try { return await task; } finally { pendingCatalogs.delete(kind); }
}
export function getUnifiedChannels(force = false) {
  return sharedCatalog("channels", force, loadUnifiedChannels, CHANNELS_TTL_MS);
}
export function getUnifiedEvents(force = false) {
  return sharedCatalog("events", force, loadUnifiedEvents, EVENTS_TTL_MS);
}

// Apply after all resolvers and deduplication, including badges shared by providers.
function brFlixPriority(stream) {
  return /\bBRFlix(?: TV)?\b/i.test(stream.source || "") ? 0 : 1;
}
export function compareStreamPriority(a, b) {
  const disguised = s => /\.txt(\?|$)|error\.txt|bombrilhoso\.lat|cloudfront-net\.lat/i.test(s.url) ? 1 : 0;
  return brFlixPriority(a) - brFlixPriority(b) || disguised(a) - disguised(b);
}
