import { toast } from "@folio/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";
import { valuationSettingsQuery } from "@/lib/queries/settings";
import { updatePrivacySettings } from "@/lib/server/settings";

// The hide-balances setting and its write, shared by Settings and the shell's quick toggle.
// Optimistic, no invalidate: privacy drives no computation, so a refetch would only trigger a
// pointless overview recompute.
export function useHideBalancesToggle() {
  const t = useTranslations("Settings");
  const queryClient = useQueryClient();
  const hideBalances = useQuery(valuationSettingsQuery()).data?.hideBalances;
  const mutation = useMutation({
    mutationFn: (next: boolean) => updatePrivacySettings({ data: { hideBalances: next } }),
    onMutate: async (next) => {
      const key = valuationSettingsQuery().queryKey;
      await queryClient.cancelQueries({ queryKey: key });
      const prev = queryClient.getQueryData(key);
      if (prev) queryClient.setQueryData(key, { ...prev, hideBalances: next });
      return { prev, key };
    },
    onError: (_e, _next, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(ctx.key, ctx.prev);
      toast.error(t("hideBalancesError"));
    },
  });
  return { hideBalances, setHideBalances: mutation.mutate };
}
