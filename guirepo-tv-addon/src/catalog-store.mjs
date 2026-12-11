let storage;
const local = new Map();

export function configureCatalogStorage(binding) {
  if (storage !== binding) local.clear();
  storage = binding;
}
export function hasCatalogStorage() { return Boolean(storage); }
export async function readCatalog(kind, fresh = false) {
  if (!storage) return null;
  const cached = local.get(kind);
  if (!fresh && cached && Date.now() - cached.at < 60_000) return cached.value;
  let value;
  try { value = await storage.get(`catalog:v1:${kind}`, "json"); }
  catch (error) {
    console.warn("[catalog-storage-read]", kind, error.name);
    value = cached?.value || null;
  }
  local.set(kind, {value, at: Date.now()});
  return value;
}
export async function writeCatalog(kind, value) {
  await storage.put(`catalog:v1:${kind}`, JSON.stringify(value));
  local.set(kind, {value, at: Date.now()});
}
