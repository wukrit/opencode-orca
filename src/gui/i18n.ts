/**
 * Count-sensitive copy that never renders a raw i18n key.
 *
 * The host `plural` reads `<key>.<category>`, then `<key>.other`, and finally
 * `t(key)`, which returns the bare key when no catalog has it. A panel that
 * only recognised `${key}.one`/`${key}.other` as a miss would render a key such
 * as `all.missions` whenever a host or a catalog lacked that plural entry.
 */
export type PluralTranslate = (
  key: string,
  count: number,
  params?: Record<string, string | number | boolean>,
) => string

/** True when the host could not resolve a plural key and returned a raw key. */
export function isPluralMiss(key: string, value: string): boolean {
  return value === key || value === `${key}.one` || value === `${key}.other`
}

/**
 * Translate a plural, falling back to the given English when the host misses.
 * `{{count}}` and any other `{{name}}` are filled from `params` and `count`.
 */
export function pluralCopy(
  plural: PluralTranslate,
  key: string,
  count: number,
  one: string,
  other: string,
  params: Record<string, string | number | boolean> = {},
): string {
  const value = plural(key, count, params)
  if (!isPluralMiss(key, value)) return value
  return (count === 1 ? one : other).replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
    String({ ...params, count }[name] ?? ""),
  )
}
