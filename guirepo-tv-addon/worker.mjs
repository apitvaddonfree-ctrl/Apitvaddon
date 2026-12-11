import { handleRequest } from "./src/addon.mjs";
import { configureCatalogStorage, readCatalog } from "./src/catalog-store.mjs";
import { refreshCatalogs } from "./src/catalog-refresh.mjs";

export default {
  async fetch(request, env) {
    configureCatalogStorage(env.CATALOG);
    if (new URL(request.url).pathname === "/catalog-status") {
      const status = {};
      for (const kind of ["channels", "events"]) {
        const saved = await readCatalog(kind);
        status[kind] = {count:saved?.items?.length || 0, updatedAt:saved?.updatedAt || null,
          providers:Object.fromEntries(Object.entries(saved?.providers || {}).map(([key, value]) =>
            [key, {count:value.items.length, updatedAt:value.updatedAt || null, failures:value.failures, nextAttempt:value.nextAttempt}]))};
      }
      const channelKey = new URL(request.url).searchParams.get("channel");
      if (channelKey) {
        const saved = await readCatalog("channels");
        const channel = saved?.items.find(item => item.key === channelKey);
        status.channel = {key:channelKey, embedtv:channel?.sources.filter(s => s.provider === "embedtv").map(s => {
          const url = new URL(s.target?.playerUrl || "https://invalid.local");
          return {kind:s.target?.kind, host:url.hostname, path:url.pathname};
        }) || []};
      }
      return Response.json({storage:Boolean(env.CATALOG), ...status});
    }
    return handleRequest(request);
  },
  async scheduled(event, env) {
    await refreshCatalogs(event, env);
  }
};
