import { storedPreference } from "@/lib/hooks/stored-preference";

// The model the owner picked for the conversation, remembered per user in this browser. Empty
// means "the default"; a pick no longer listed reads as the default too.

type Store = ReturnType<typeof storedPreference<string>>;

const stores = new Map<string, Store>();

const storeFor = (userId: string): Store => {
  const known = stores.get(userId);
  if (known) return known;
  const store = storedPreference(`folio_assistant_model:${userId}`, (raw) => raw ?? "", "");
  stores.set(userId, store);
  return store;
};

export function useModelPick(userId: string, listed: ReadonlySet<string> | undefined) {
  const store = storeFor(userId);
  const stored = store.useValue();
  // Until the list arrives a stored pick is trusted; the server refuses one it cannot run.
  const pick = stored !== "" && (listed === undefined || listed.has(stored)) ? stored : undefined;
  return { pick, setPick: (ref: string | undefined) => store.write(ref ?? "") };
}
