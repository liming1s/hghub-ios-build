/** 插件名称分组：去掉结尾数字后相同的名称视为同一组（黄果短剧 / 黄果短剧2 / 黄果短剧3） */
export function nameGroupKey(name: string): string {
  return String(name || "").replace(/\d+$/, "").trim();
}

/** 把同名的插件排在一起，组与组之间的先后按组内第一个成员在输入里的位置 */
export function groupSameNames<T>(items: T[], name: (item: T) => string): T[] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = nameGroupKey(name(item));
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }
  const out: T[] = [];
  for (const list of groups.values()) for (const item of list) out.push(item);
  return out;
}
