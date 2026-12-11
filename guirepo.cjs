'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');

let modulePromise;
function load() {
  if (!modulePromise) {
    const file = path.join(__dirname, 'guirepo-tv-addon', 'src', 'aggregator.mjs');
    modulePromise = import(pathToFileURL(file).href);
  }
  return modulePromise;
}

function mapChannel(channel) {
  const category = String(channel.category || 'Variedades');
  return {
    id: `guirepo-${channel.id}`,
    source: 'guirepo',
    sourceId: 'guirepo',
    sourceName: 'GuiRepo TV',
    source_name: 'GuiRepo TV',
    name: String(channel.name || '').slice(0, 200),
    title: String(channel.name || '').slice(0, 200),
    image: String(channel.poster || '').slice(0, 2000),
    preview: String(channel.poster || '').slice(0, 2000),
    poster: String(channel.poster || '').slice(0, 2000),
    categories: [category],
    categoryNames: [category],
    categoryName: category,
    guirepoId: channel.id,
    providers: [...new Set((channel.sources || []).map((item) => item.providerLabel).filter(Boolean))],
    providerSources: channel.sources || [],
    playbackMode: 'hls-or-external',
    __guirepo: true,
    __guirepoId: String(channel.id || '')
  };
}

function mapEvent(event) {
  return {
    id: `guirepo-${event.id}`,
    source: 'guirepo',
    sourceId: 'guirepo',
    sourceName: 'GuiRepo TV',
    title: String(event.title || '').slice(0, 300),
    name: String(event.title || '').slice(0, 300),
    competition: String(event.competition || '').slice(0, 200),
    isLive: Boolean(event.isLive),
    statusBadge: String(event.statusBadge || (event.isLive ? 'AO VIVO' : 'EM BREVE')),
    timeStr: String(event.timeStr || ''),
    poster: String(event.poster || '').slice(0, 2000),
    providerSources: event.entries || [],
    guirepoId: event.id,
    category: 'Esportes'
  };
}

async function getChannels() {
  const { getUnifiedChannels } = await load();
  return (await getUnifiedChannels()).map(mapChannel);
}

async function getEvents() {
  const { getUnifiedEvents } = await load();
  return (await getUnifiedEvents()).map(mapEvent);
}

async function getChannel(id) {
  return (await getChannels()).find((item) => item.id === String(id)) || null;
}

async function getEvent(id) {
  return (await getEvents()).find((item) => item.id === String(id)) || null;
}

async function getStreams(id) {
  const { resolveStreamsById } = await load();
  const rawId = String(id).replace(/^guirepo-/, '');
  const streams = await resolveStreamsById(rawId);
  return streams.map((stream) => ({
    url: stream.url,
    source: String(stream.source || 'GuiRepo TV'),
    label: String(stream.label || stream.source || 'GuiRepo TV'),
    headers: stream.headers || {},
    referer: stream.referer || ''
  })).filter((stream) => /^https?:\/\//i.test(stream.url));
}

async function getCategories() {
  const channels = await getChannels();
  const counts = new Map();
  for (const channel of channels) {
    const category = channel.categoryName || 'Variedades';
    counts.set(category, (counts.get(category) || 0) + 1);
  }
  return [...counts.entries()].map(([name, count]) => ({
    id: `guirepo-${name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-')}`,
    name,
    source: 'guirepo',
    sourceId: 'guirepo',
    count
  }));
}

async function health() {
  const [channels, events] = await Promise.allSettled([getChannels(), getEvents()]);
  return {
    configured: true,
    channels: channels.status === 'fulfilled' ? channels.value.length : 0,
    events: events.status === 'fulfilled' ? events.value.length : 0,
    channelError: channels.status === 'rejected' ? String(channels.reason?.message || channels.reason) : null,
    eventError: events.status === 'rejected' ? String(events.reason?.message || events.reason) : null
  };
}

module.exports = { getChannels, getEvents, getChannel, getEvent, getStreams, getCategories, health };
