import snapshot from "./catalog-snapshot.mjs";
import { getUnifiedChannels, loadUnifiedChannels, loadUnifiedEvents } from "./aggregator.mjs";
import { configureCatalogStorage, readCatalog, writeCatalog } from "./catalog-store.mjs";
import { getBrFlixChannels, getBrFlixEvents } from "./providers/brflixtv.mjs";
import { getEmbedTvCatalog } from "./providers/embedtv.mjs";
import { getRedeCanaisTvChannels } from "./providers/redecanaistv.mjs";
import { getTvaCaboChannels, getTvaCaboEvents } from "./providers/tvacabo.mjs";
import { getReiDosEmbedsChannels, getReiDosEmbedsEvents } from "./providers/reidosembeds.mjs";

const channelLoaders = {
  brflixtv: getBrFlixChannels,
  embedtv: async () => (await getEmbedTvCatalog({strict:true})).channels,
  redecanaistv: getRedeCanaisTvChannels,
  tvacabo: getTvaCaboChannels,
  reidosembeds: getReiDosEmbedsChannels
};
const eventLoaders = {
  brflixtv: () => getBrFlixEvents({strict:true}),
  tvacabo: () => getTvaCaboEvents({strict:true}),
  embedtv: async () => (await getEmbedTvCatalog({strict:true})).events,
  reidosembeds: () => getReiDosEmbedsEvents({strict:true})
};

export async function updateProvider(previous, loader, now, interval, allowEmpty) {
  if (previous?.nextAttempt > now) return previous;
  try {
    const items = await loader();
    if (!Array.isArray(items) || (!allowEmpty && !items.length)) throw new Error("Empty channel catalog");
    return {items, updatedAt:now, failures:0, nextAttempt:now + interval};
  } catch (error) {
    console.warn("[scheduled-provider-failed]", error.name);
    const failures = (previous?.failures || 0) + 1;
    return {...previous, items:previous?.items || [], failures,
      nextAttempt:now + Math.min(interval * 2 ** (failures - 1), interval * 8)};
  }
}

export async function refreshCatalogs(event, env, loaders = {}) {
  if (!env.CATALOG) throw new Error("Missing CATALOG storage binding");
  configureCatalogStorage(env.CATALOG);
  const now = event.scheduledTime;
  const channelSources = loaders.channels || channelLoaders;
  const eventSources = loaders.events || eventLoaders;
  const channels = await readCatalog("channels", true) || {items:snapshot, providers:{}};
  if (event.cron === "*/5 * * * *") {
    const saved = await readCatalog("events", true) || {providers:{}};
    const providers = {...saved.providers};
    // Sequential reads keep connections bounded; all agendas fit one invocation.
    for (const [provider, loader] of Object.entries(eventSources)) {
      providers[provider] = await updateProvider(providers[provider], loader, now, 300_000, true);
    }
    const lists = Object.keys(eventSources).map(provider => {
      const record = providers[provider];
      return now - (record.updatedAt || 0) <= 30 * 60_000 ? record.items : [];
    });
    await getUnifiedChannels();
    const items = await loadUnifiedEvents(true, lists);
    await writeCatalog("events", {items, providers, updatedAt:now});
    console.info("[scheduled-events]", items.length);
    return;
  }
  const provider = Object.keys(channelSources)[Math.floor(new Date(now).getUTCMinutes() / 10)];
  if (!provider) return;
  const providers = {...channels.providers};
  const oldItems = channels.items.flatMap(channel => channel.sources
    .filter(source => source.provider === provider)
    .map(source => ({...channel, ...source})));
  providers[provider] = await updateProvider(providers[provider] || {items:oldItems}, channelSources[provider], now, 3600_000, false);
  const lists = Object.keys(channelSources).map(key => key === provider ? providers[provider].items :
    channels.items.flatMap(channel => channel.sources.filter(source => source.provider === key).map(source => ({...channel, ...source}))));
  const items = await loadUnifiedChannels(true, lists);
  await writeCatalog("channels", {items, providers, updatedAt:now});
  console.info("[scheduled-channels]", provider, items.length);
}
