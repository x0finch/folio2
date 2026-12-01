/** The part of the Cache API the app uses. */
interface EdgeCache {
  match(key: Request): Promise<Response | undefined>;
  put(key: Request, response: Response): Promise<void>;
}

/** False where the runtime has no cache (node tests, some dev setups). */
export const hasEdgeCache = (): boolean => typeof caches !== "undefined";

/** Rejects where `hasEdgeCache()` is false. */
export const openEdgeCache = async (name: string): Promise<EdgeCache> => caches.open(name);
