// Store only small public previews. A timestamp index evicts the oldest
// entries without reading image data back into the JS heap.
let database: Promise<IDBDatabase> | undefined;
let generation = 0;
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

export async function readArtwork(key: string): Promise<Blob | undefined> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const request = db.transaction("images").objectStore("images").get(key);
    request.onsuccess = () => {
      const entry = request.result;
      resolve(entry?.bytes && Date.now() - entry.saved < 86400000
        ? new Blob([entry.bytes], { type: entry.type })
        : undefined);
    };
    request.onerror = () => reject(request.error);
  });
}

export async function storeArtwork(key: string, blob: Blob, epoch: number) {
  if (blob.size > 128 * 1024) return;
  const db = await open();
  // Some WebKit storage modes reject Blob values in IndexedDB.
  const bytes = await blob.arrayBuffer();
  if (epoch !== generation) return;
  const store = db.transaction("images", "readwrite").objectStore("images");
  store.put({ saved: Date.now(), bytes, type: blob.type }, key);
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
  if (typeof indexedDB === "undefined") return;
  const db = await open();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction("images", "readwrite");
    tx.objectStore("images").clear();
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}
