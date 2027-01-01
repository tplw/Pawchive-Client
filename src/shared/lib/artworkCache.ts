// Store only small public previews. A timestamp index evicts the oldest
// entries without reading image data back into the JS heap.
let database: Promise<IDBDatabase> | undefined;
let generation = 0;

// A stable URL lets the WebView reuse the decoded preview on a quick
// reversal. It lives only as long as its bounded in-memory entry.
const recent = new Map<string, { blob: Blob; saved: number; url: string }>();
const lifetime = 86_400_000;
const maxPreview = 128 * 1024;
let recentBytes = 0;

function forget(key: string) {
  const entry = recent.get(key);
  if (entry) {
    URL.revokeObjectURL(entry.url);
    recentBytes -= entry.blob.size;
    recent.delete(key);
  }
}

function remember(key: string, blob: Blob, saved: number) {
  if (blob.size > maxPreview) return;
  forget(key);
  recent.set(key, { blob, saved, url: URL.createObjectURL(blob) });
  recentBytes += blob.size;
  while (recent.size > 64 || recentBytes > 3 * 1024 * 1024) {
    forget(recent.keys().next().value!);
  }
}

export function artworkGeneration() {
  return generation;
}

function open() {
  return (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("pawchive-artwork", 1);
    request.onupgradeneeded = () =>
      request.result.createObjectStore("images").createIndex("saved", "saved");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const reset = () => {
        db.close();
        database = undefined;
      };
      db.onversionchange = reset;
      db.onclose = reset;
      resolve(db);
    };
  }).catch(error => {
    database = undefined;
    throw error;
  }));
}

export function recentArtworkUrl(key: string) {
  const entry = recent.get(key);
  if (entry && Date.now() - entry.saved < lifetime) return entry.url;
}

export function touchArtwork(key: string) {
  const entry = recent.get(key);
  if (!entry) return;
  recent.delete(key);
  recent.set(key, entry);
}

export async function readArtwork(key: string): Promise<Blob | undefined> {
  const cached = recent.get(key);
  if (cached) {
    if (Date.now() - cached.saved < lifetime) {
      touchArtwork(key);
      return cached.blob;
    }
    forget(key);
  }
  const epoch = generation;
  const db = await open();
  return new Promise((resolve, reject) => {
    const request = db.transaction("images").objectStore("images").get(key);
    request.onsuccess = () => {
      const entry = request.result;
      if (epoch !== generation || !entry?.bytes || !(Date.now() - entry.saved < lifetime)) {
        resolve(undefined);
        return;
      }
      const blob = new Blob([entry.bytes], { type: entry.type });
      remember(key, blob, entry.saved);
      resolve(blob);
    };
    request.onerror = () => reject(request.error);
  });
}

export async function storeArtwork(key: string, blob: Blob, epoch: number) {
  if (epoch !== generation || blob.size > maxPreview) return;
  const saved = Date.now();
  remember(key, blob, saved);
  const db = await open();
  // Some WebKit storage modes reject Blob values in IndexedDB.
  const bytes = await blob.arrayBuffer();
  if (epoch !== generation) return;
  const store = db.transaction("images", "readwrite").objectStore("images");
  store.put({ saved, bytes, type: blob.type }, key);
  const count = store.count();
  count.onsuccess = () => {
    if (count.result <= 256) return;
    const first = store.index("saved").openKeyCursor();
    first.onsuccess = () => {
      if (first.result) store.delete(first.result.primaryKey);
    };
  };
}

export async function clearArtwork() {
  generation++;
  for (const key of recent.keys()) forget(key);
  if (typeof indexedDB === "undefined") return;
  const db = await open();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction("images", "readwrite");
    tx.objectStore("images").clear();
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}
