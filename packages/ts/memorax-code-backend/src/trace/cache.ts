export function setTraceCacheEntry<T>(cache: Map<string, T>, key: string, value: T, limit: number): void {
  cache.set(key, value);
  if (cache.size > limit) cache.delete(cache.keys().next().value!);
}
