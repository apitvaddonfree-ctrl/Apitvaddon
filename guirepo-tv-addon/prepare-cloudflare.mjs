import { appendFile } from "node:fs/promises";
import snapshot from "./src/catalog-snapshot.mjs";

const root = `https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/storage/kv/namespaces`;
async function api(path = "", options = {}) {
  const response = await fetch(root + path, {...options, headers:{
    Authorization:`Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
    "Content-Type":"application/json", ...options.headers
  }});
  const body = await response.json();
  if (!response.ok || !body.success) throw new Error(`Cloudflare KV: ${response.status} ${JSON.stringify(body.errors)}`);
  return body.result;
}
const title = "guirepo-tv-catalog";
const namespaces = await api("?per_page=100");
const namespace = namespaces.find(item => item.title === title) || await api("", {
  method:"POST", body:JSON.stringify({title})
});
// Seed only on first creation; deployments must never overwrite live refreshes.
const existing = await fetch(`${root}/${namespace.id}/values/catalog%3Av1%3Achannels`, {
  headers:{Authorization:`Bearer ${process.env.CLOUDFLARE_API_TOKEN}`}
});
if (existing.status === 404) {
  await api(`/${namespace.id}/bulk`, {method:"PUT", body:JSON.stringify([{
    key:"catalog:v1:channels", value:JSON.stringify({items:snapshot, providers:{}, updatedAt:Date.now()})
  }])});
} else if (!existing.ok) throw new Error(`Cannot inspect saved catalog: ${existing.status}`);
await appendFile(new URL("./wrangler.toml", import.meta.url),
  `\n[[kv_namespaces]]\nbinding = "CATALOG"\nid = "${namespace.id}"\n`);
console.log("Persistent catalog storage configured.");
