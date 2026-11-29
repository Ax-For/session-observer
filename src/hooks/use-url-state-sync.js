import { useEffect } from "react";
import { buildUrlSearch } from "../lib/url-state";

export function useUrlStateSync({
  dataSource,
  tab,
  overviewPanel,
  selectedSessionId,
  mode,
  quickFilter,
  tokenThreshold,
  streamFilters,
  sessionFilters,
}) {
  useEffect(() => {
    const nextSearch = buildUrlSearch({
      dataSource,
      tab,
      overviewPanel,
      selectedSessionId,
      mode,
      quickFilter,
      tokenThreshold,
      streamFilters,
      sessionFilters,
    });
    const currentSearch = String(window.location.search || "").replace(/^\?/, "");
    if (nextSearch === currentSearch) return;
    const nextUrl = nextSearch ? `${window.location.pathname}?${nextSearch}` : window.location.pathname;
    window.history.replaceState(null, "", nextUrl);
  }, [
    dataSource,
    tab,
    overviewPanel,
    selectedSessionId,
    mode,
    quickFilter,
    tokenThreshold,
    streamFilters.query,
    streamFilters.model,
    streamFilters.type,
    streamFilters.platform,
    streamFilters.start,
    streamFilters.end,
    streamFilters.order,
    sessionFilters.query,
    sessionFilters.day,
    sessionFilters.platform,
    sessionFilters.namedOnly,
    sessionFilters.agentScope,
    sessionFilters.groupBy,
    sessionFilters.tokenMin,
    sessionFilters.tokenMax,
    sessionFilters.maxEvents,
  ]);
}
