// Where rooms are kept: a pile of empty marker files whose names carry the facts. Markers are
// only ever added (or removed whole), so concurrent writers cannot overwrite each other.
// Production: Vercel Blob (private store). Local preview and tests: a Map in this process.
const mem = new Map();
let clock = 0;
const token = () => process.env.BLOB_READ_WRITE_TOKEN;
// test hook: simulate store round-trip time in the in-memory store (never set in production)
const lag = () => (process.env.MM_STORE_LATENCY ? new Promise((r) => setTimeout(r, Number(process.env.MM_STORE_LATENCY) || 0)) : null);

function backend() {
  if (token()) return require('@vercel/blob');
  // never fall back to per-instance memory on Vercel: players would land in different rooms
  if (process.env.VERCEL) throw Object.assign(new Error('Online rooms are not set up on this deployment.'), { status: 503 });
  return null;
}

exports.add = async (path) => {
  const blob = backend();
  if (blob) return void (await blob.put(path, '1', { access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'text/plain' }));
  await lag();
  if (!mem.has(path)) mem.set(path, (clock = Math.max(Date.now(), clock + 1))); // never two at the same instant
};

exports.list = async (prefix) => {
  const blob = backend();
  if (!blob) {
    await lag();
    return [...mem].filter(([path]) => path.startsWith(prefix)).map(([path, at]) => ({ path, at }));
  }
  const out = [];
  let cursor;
  do {
    const page = await blob.list({ prefix, limit: 1000, cursor });
    for (const b of page.blobs) out.push({ path: b.pathname, at: new Date(b.uploadedAt).getTime() });
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return out;
};

exports.remove = async (paths) => {
  if (!paths.length) return;
  const blob = backend();
  if (blob) await blob.del(paths);
  else paths.forEach((p) => mem.delete(p));
};
