import { useQuery } from "@tanstack/react-query";
import { apiUrl } from "@/lib/apiUrl";
import { DEFAULT_SITE_CONFIG, normalizeSiteConfig, type SiteConfig } from "@/lib/siteConfig";

export function useSiteConfig() {
  const query = useQuery<SiteConfig>({
    queryKey: ["settings", "site_config"],
    queryFn: async () => {
      try {
        const res = await fetch(apiUrl("/settings/site_config"), { cache: "no-store" });
        if (!res.ok) return DEFAULT_SITE_CONFIG;
        const data = await res.json();
        return normalizeSiteConfig(data?.value);
      } catch {
        return DEFAULT_SITE_CONFIG;
      }
    },
    staleTime: 0,
    refetchInterval: 1000 * 30,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    retry: 0,
  });

  return {
    ...query,
    config: query.data ?? DEFAULT_SITE_CONFIG,
  };
}
