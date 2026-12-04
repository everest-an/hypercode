/**
 * Web/desktop storage for the local cache. IndexedDB is the primary store
 * because localStorage caps out around 5 MB and a workspace snapshot plus a
 * few conversations can exceed that. When IndexedDB is unavailable (private
 * mode, old browser) we fall back to localStorage, and the first read after
 * an upgrade migrates any existing localStorage value into IndexedDB.
 */
const DB_NAME = "hypercode-local";
const DB_VERSION = 1;
const STORE = "cache";

let database: Promise<IDBDatabase | undefined> | undefined;

function open(): Promise<IDBDatabase | undefined> {
  if (typeof indexedDB === "undefined") return Promise.resolve(undefined);
  database ??= new Promise((resolve) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE))
        request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(undefined);
    request.onblocked = () => resolve(undefined);
  });
  return database;
}

async function readDatabase(key: string): Promise<unknown | undefined> {
  const db = await open();
  if (!db) return undefined;
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, "readonly");
    const request = transaction.objectStore(STORE).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB read failed"));
  });
}

async function writeDatabase(key: string, value: unknown) {
  const db = await open();
  if (!db) return false;
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(STORE, "readwrite");
    transaction.objectStore(STORE).put(value, key);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB write failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB write aborted"));
  });
  return true;
}

function readLocal(key: string): unknown | undefined {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : undefined;
  } catch {
    return undefined;
  }
}

function writeLocal(key: string, value: unknown) {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export async function readWebCache(key: string): Promise<unknown | undefined> {
  try {
    const value = await readDatabase(key);
    if (value !== undefined) return value;
    // Upgrade path: values written by the localStorage version of the cache.
    const legacy = readLocal(key);
    if (legacy === undefined) return undefined;
    if (await writeDatabase(key, legacy)) globalThis.localStorage?.removeItem(key);
    return legacy;
  } catch {
    return readLocal(key);
  }
}

export async function writeWebCache(key: string, value: unknown) {
  try {
    if (await writeDatabase(key, value)) return;
  } catch {}
  writeLocal(key, value);
}
