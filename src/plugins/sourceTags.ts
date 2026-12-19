import { BUILTIN_PLUGINS } from "../builtin";

export interface SourceTag {
  id: string;
  name: string;
  sourceIds: string[];
}

const storageKey = "hpp.sourceTags";
const BUILTIN_TAG_ID = "builtin-edition";
const BUILTIN_TAG_NAME = "内置版";

/** 内置版单独一个分类：所有内置插件都归到「内置版」，并从别的分类里移除 */
export function ensureBuiltinTag(tags: SourceTag[]): SourceTag[] {
  const ids = BUILTIN_PLUGINS.map((p) => p.id);
  if (!ids.length) return tags;
  const set = new Set(ids);
  const existing = tags.find((t) => t.id === BUILTIN_TAG_ID || t.name === BUILTIN_TAG_NAME);
  const rest = tags
    .filter((t) => t !== existing)
    .map((t) => ({ ...t, sourceIds: t.sourceIds.filter((id) => !set.has(id)) }));
  const builtinTag: SourceTag = { id: BUILTIN_TAG_ID, name: BUILTIN_TAG_NAME, sourceIds: ids };
  const merged = [builtinTag, ...rest];
  const same = JSON.stringify(merged) === JSON.stringify(tags);
  return same ? tags : merged;
}

export function readSourceTags(): SourceTag[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    if (!Array.isArray(value)) return [];
    const tags = value.filter((tag): tag is SourceTag =>
      tag && typeof tag.id === "string" && typeof tag.name === "string" &&
      Array.isArray(tag.sourceIds) && tag.sourceIds.every((id: unknown) => typeof id === "string")
    );
    const ensured = ensureBuiltinTag(tags);
    if (ensured !== tags) {
      try { localStorage.setItem(storageKey, JSON.stringify(ensured)); } catch { /* 忽略存储错误 */ }
    }
    return ensured;
  } catch {
    return [];
  }
}

export function writeSourceTags(tags: SourceTag[]) {
  localStorage.setItem(storageKey, JSON.stringify(ensureBuiltinTag(tags)));
}
