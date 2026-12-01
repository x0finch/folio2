import { waitUntil } from "cloudflare:workers";

/** Keeps the invocation alive until `work` settles, without delaying the response. */
export const afterResponse = (work: Promise<unknown>): void => waitUntil(work);
