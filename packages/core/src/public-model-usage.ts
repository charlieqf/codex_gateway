export interface PublicModelAliasGroup {
  id: string;
  aliases?: readonly string[];
}

export const defaultPublicModelAliasGroups: PublicModelAliasGroup[] = [
  { id: "medcode", aliases: ["goldencode"] },
  { id: "medcode-d", aliases: ["goldencode-d"] },
  { id: "medcode-flash", aliases: ["goldencode-flash"] },
  { id: "medcode-local", aliases: ["goldencode-local"] }
];

export function normalizePublicModelId(
  id: string | null | undefined,
  groups: readonly PublicModelAliasGroup[] = defaultPublicModelAliasGroups
): string | null {
  if (!id) {
    return null;
  }
  for (const group of groups) {
    if (id === group.id || group.aliases?.includes(id)) {
      return group.id;
    }
  }
  return id;
}

// Before the December rename, medcode was the public alias of the retired Codex Max route.
export function usageModelId(
  id: string | null | undefined,
  date: string,
  runtime: string | null | undefined,
  groups: readonly PublicModelAliasGroup[] = defaultPublicModelAliasGroups
): string | null {
  if (id === "medcode" && (runtime === "codex" || (!runtime && date < "2026-12-14"))) return "max";
  return normalizePublicModelId(id, groups);
}

export function publicModelFilterIds(
  id: string,
  groups: readonly PublicModelAliasGroup[] = defaultPublicModelAliasGroups
): string[] {
  const canonical = normalizePublicModelId(id, groups) ?? id;
  const group = groups.find((candidate) => candidate.id === canonical);
  return Array.from(new Set([canonical, ...(group?.aliases ?? [])]));
}
