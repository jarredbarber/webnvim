const IDBFS_DB_VERSION = 21;
const IDBFS_STORE_NAME = 'FILE_DATA';
const MODE_DIR = 0o040755;
const MODE_FILE = 0o100644;

export interface IdbfsSnapshotEntry {
  path: string;
  is_dir: boolean;
  mtime_ms: number;
  content_b64?: string;
}

export interface IdbfsMountSnapshot {
  mountpoint: string;
  entries: IdbfsSnapshotEntry[];
}

function decodeBase64(b64: string): Uint8Array {
  if (!b64) {
    return new Uint8Array(0);
  }
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function openIdbfsDb(mountpoint: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(mountpoint, IDBFS_DB_VERSION);
    req.onupgradeneeded = (ev) => {
      const target = ev.target as IDBOpenDBRequest;
      const db = target.result;
      const tx = target.transaction;
      const store = db.objectStoreNames.contains(IDBFS_STORE_NAME)
        ? tx!.objectStore(IDBFS_STORE_NAME)
        : db.createObjectStore(IDBFS_STORE_NAME);
      if (!store.indexNames.contains('timestamp')) {
        store.createIndex('timestamp', 'timestamp', { unique: false });
      }
    };
    req.onblocked = () => reject(new Error(`IDBFS open blocked for ${mountpoint}`));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error(`Failed to open IDBFS db ${mountpoint}`));
  });
}

async function reconcileMount(mount: IdbfsMountSnapshot): Promise<void> {
  if (!mount.mountpoint) return;
  const db = await openIdbfsDb(mount.mountpoint);
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([IDBFS_STORE_NAME], 'readwrite');
      const store = tx.objectStore(IDBFS_STORE_NAME);

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IDBFS transaction failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IDBFS transaction aborted'));

      const keysReq = store.getAllKeys();
      keysReq.onerror = () => reject(keysReq.error ?? new Error('IDBFS getAllKeys failed'));
      keysReq.onsuccess = () => {
        try {
          const desiredPaths = new Set(mount.entries.map((e) => e.path));
          for (const existingKey of keysReq.result) {
            if (typeof existingKey === 'string' && !desiredPaths.has(existingKey)) {
              store.delete(existingKey);
            }
          }
          for (const entry of mount.entries) {
            const timestamp = new Date(
              typeof entry.mtime_ms === 'number' && Number.isFinite(entry.mtime_ms)
                ? entry.mtime_ms
                : Date.now(),
            );
            if (entry.is_dir) {
              store.put({ timestamp, mode: MODE_DIR }, entry.path);
            } else {
              store.put(
                {
                  timestamp,
                  mode: MODE_FILE,
                  contents: decodeBase64(entry.content_b64 ?? ''),
                },
                entry.path,
              );
            }
          }
        } catch (err) {
          reject(err);
        }
      };
    });
  } finally {
    db.close();
  }
}

export function parseIdbfsMountSnapshots(raw: unknown): IdbfsMountSnapshot[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const mounts: IdbfsMountSnapshot[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.mountpoint !== 'string' || !Array.isArray(rec.entries)) continue;
    const entries: IdbfsSnapshotEntry[] = [];
    for (const rawEntry of rec.entries) {
      if (!rawEntry || typeof rawEntry !== 'object') continue;
      const e = rawEntry as Record<string, unknown>;
      if (typeof e.path !== 'string') continue;
      entries.push({
        path: e.path,
        is_dir: e.is_dir === true,
        mtime_ms: typeof e.mtime_ms === 'number' ? e.mtime_ms : Date.now(),
        content_b64: typeof e.content_b64 === 'string' ? e.content_b64 : undefined,
      });
    }
    mounts.push({ mountpoint: rec.mountpoint, entries });
  }
  return mounts;
}

/**
 * Reconciles Emscripten MEMFS snapshots into browser IndexedDB (`IDBFS` v21 `FILE_DATA`)
 * from the main thread so persistence works immediately while `nvim_main` runs in the worker.
 */
export async function persistIdbfsSnapshots(mounts: IdbfsMountSnapshot[]): Promise<void> {
  if (typeof indexedDB === 'undefined' || mounts.length === 0) {
    return;
  }
  for (const mount of mounts) {
    await reconcileMount(mount);
  }
}
