import { writeFile } from "node:fs/promises";
import { getUnifiedChannels } from "./src/aggregator.mjs";
import previousSnapshot from "./src/catalog-snapshot.mjs";

// Discover stable channel pages outside the Worker's per-request fetch budget.
const providers = ["brflixtv", "embedtv", "redecanaistv", "tvacabo", "reidosembeds"];
let channels;
for (let attempt = 0; attempt < 3; attempt++) {
  channels = await getUnifiedChannels(true);
  if (providers.every(provider => channels.some(channel => channel.sources.some(source => source.provider === provider)))) break;
}
for (const provider of providers) {
  if (!channels.some(channel => channel.sources.some(source => source.provider === provider))) {
    if (!providers.every(p => previousSnapshot.some(channel => channel.sources.some(source => source.provider === p)))) throw new Error(`Catalog snapshot missing provider: ${provider}`);
    console.warn(`Upstream unavailable from build server (${provider}); retaining complete bundled catalog.`);
    channels = previousSnapshot;
    break;
  }
}
await writeFile(new URL("./src/catalog-snapshot.mjs", import.meta.url),
  `// Generated at deployment; contains channel pages, never resolved video tokens.\nexport default ${JSON.stringify(channels)};\n`);
console.log(`Bundled ${channels.length} channels for cold Worker requests.`);
