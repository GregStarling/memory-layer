/** Preserve first-seen groups and input order on Node 20 as well as newer runtimes. */
export const groupBy = Map.groupBy ?? function groupBy(items, keyOf) {
  const groups = new Map();
  let index = 0;
  for (const item of items) {
    const key = keyOf(item, index++);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
};
