import { readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

// One public document binds provider route IDs and the benchmarked snapshots together.
// Never send a model list, task, account token or conditional URL from the catalog.
export const SOURCE = 'https://models.dev/catalog.json';
const LIMIT = 16 * 1024 * 1024;
const REFRESH = 6 * 3600_000;
const record = v => v && typeof v === 'object' && !Array.isArray(v);
export function current(snapshot, now) {
  return Number.isSafeInteger(snapshot?.fetchedAt) && snapshot.fetchedAt <= now
    && now - snapshot.fetchedAt < 4 * REFRESH;
}
function validate(snapshot, now) {
  const {providers,models} = snapshot?.catalog ?? {};
  if (!current(snapshot,now) || !record(providers) || !record(models)
    || !Object.keys(models).length || !Object.keys(providers).length
    || Object.entries(models).some(([id,m]) => m?.id !== id)
    || Object.entries(providers).some(([id,p]) => p?.id !== id || !record(p.models))) throw Error('invalid public catalog');
  return snapshot;
}
async function download(fetchImpl, signal) {
  const response = await fetchImpl(SOURCE, {signal, redirect:'error', credentials:'omit'});
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > LIMIT) {
    await response.body?.cancel();
    throw Error('catalog unavailable');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > LIMIT) throw Error('catalog too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Cache misses and network failures are not provider failures. Refresh off the input path. */
export function publicCatalog({path, fetchImpl = globalThis.fetch, now = Date.now}) {
  const stop = new AbortController();
  let snapshot, pending, retry = 0;
  const read = () => current(snapshot, now()) ? snapshot : undefined;
  async function update() {
    if (now() < retry || (read() && now() - snapshot.fetchedAt < REFRESH)) return;
    try {
      const file = await stat(path);
      if (file.isFile() && file.size <= LIMIT + 128) {
        const cached = validate(JSON.parse(await readFile(path, 'utf8')), now());
        if (!read() || cached.fetchedAt > snapshot.fetchedAt) snapshot = cached;
        if (now() - snapshot.fetchedAt < REFRESH) return;
      }
    } catch { /* cold or damaged cache */ }
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(8000)]);
    signal.throwIfAborted();
    const raw = await download(fetchImpl, signal);
    signal.throwIfAborted();
    const fetchedAt = now();
    const text = `{"fetchedAt":${fetchedAt},"catalog":${raw}}`;
    // A response is exactly one JSON value: it cannot supply cache metadata.
    snapshot = validate({fetchedAt, catalog:JSON.parse(raw)}, now());
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, text, {flag:'wx', mode:0o600, signal});
      signal.throwIfAborted();
      await rename(tmp, path);
    } finally { await unlink(tmp).catch(() => {}); }
  }
  return {read, close:() => stop.abort(), refresh() {
    if (stop.signal.aborted) return Promise.resolve();
    return pending ??= update().catch(() => { retry = now() + 15 * 60_000; }).finally(() => { pending = undefined; });
  }};
}
