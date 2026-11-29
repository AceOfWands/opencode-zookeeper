export interface Page<T> {
  items: T[];
  start: number;
}

export function filterList<T>(
  items: readonly T[],
  query: string | undefined,
  searchableValues: (item: T) => readonly string[]
): T[] {
  const normalizedQuery = query?.trim().toLowerCase();
  if (!normalizedQuery) return [...items];
  return items.filter(item =>
    searchableValues(item).some(value => value.toLowerCase().includes(normalizedQuery))
  );
}

export function paginate<T>(items: readonly T[], page: number, pageSize: number): Page<T> {
  const start = page * pageSize;
  return { items: items.slice(start, start + pageSize), start };
}
