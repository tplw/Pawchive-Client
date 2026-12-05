import { useCallback, useEffect, useState } from "react";
import {
  loadCreatorFilter,
  parseFilterKeywords,
  saveCreatorFilter,
  type CreatorFilter,
} from "../../../shared/lib/creatorFilters";

/** Per-creator filter state, persisted to localStorage on every change. */
export function useCreatorFilterState({
  service,
  creatorId,
}: {
  service: string;
  creatorId: string;
}) {
  const [filter, setFilter] = useState<CreatorFilter>(() =>
    loadCreatorFilter(service, creatorId),
  );
  const [keywordText, setKeywordText] = useState(() =>
    loadCreatorFilter(service, creatorId).keywords.join(", "),
  );

  useEffect(() => {
    const next = loadCreatorFilter(service, creatorId);
    setFilter(next);
    setKeywordText(next.keywords.join(", "));
  }, [service, creatorId]);

  const updateFilter = (next: CreatorFilter) => {
    setFilter(next);
    saveCreatorFilter(service, creatorId, next);
  };
  const markAutoAsmr = useCallback(() => {
    setFilter((current) => {
      if (current.asmr !== undefined) return current;
      const next = { ...current, asmr: true };
      saveCreatorFilter(service, creatorId, next);
      return next;
    });
  }, [creatorId, service]);


  const clearFilter = () => {
    updateFilter({
      audioOnly: false,
      mediaFilter: "all",
      hideUnavailable: false,
      overrideGlobalKeywords: false,
      keywords: [],
    });
    setKeywordText("");
  };

  const changeKeywords = (value: string) => {
    setKeywordText(value);
    updateFilter({
      ...filter,
      keywords: parseFilterKeywords(value),
    });
  };

  return {
    filter,
    keywordText,
    updateFilter,
    markAutoAsmr,
    clearFilter,
    changeKeywords,
  };
}
