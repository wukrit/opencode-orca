import { describe, expect, test } from "bun:test"
import { isPluralMiss, pluralCopy } from "../src/gui/i18n.ts"

const catalog: Record<string, string> = {
  "all.missions.one": "{{count}} mission",
  "all.missions.other": "{{count}} missions",
}

/** Mirrors the host: category, then `.other`, then the bare key when missing. */
function hostPlural(
  key: string,
  count: number,
  params: Record<string, string | number | boolean> = {},
) {
  for (const candidate of [`${key}.${count === 1 ? "one" : "other"}`, `${key}.other`, key]) {
    const template = catalog[candidate]
    if (template !== undefined) {
      return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
        String({ ...params, count }[name] ?? ""),
      )
    }
  }
  return key
}

describe("plural copy", () => {
  test("renders a translated plural from the catalog", () => {
    expect(pluralCopy(hostPlural, "all.missions", 19, "{{count}} mission", "{{count}} missions")).toBe(
      "19 missions",
    )
  })

  test("never renders the bare key when the host misses", () => {
    // The historical leak: `all.missions` was rendered verbatim.
    expect(pluralCopy(hostPlural, "missing.key", 19, "{{count}} thing", "{{count}} things")).toBe(
      "19 things",
    )
  })

  test("treats every host miss form as a miss", () => {
    const misses = [
      (key: string) => key,
      (key: string) => `${key}.one`,
      (key: string) => `${key}.other`,
    ]
    for (const miss of misses) {
      expect(isPluralMiss("all.missions", miss("all.missions"))).toBe(true)
      expect(pluralCopy(miss, "all.missions", 1, "{{count}} mission", "{{count}} missions")).toBe(
        "1 mission",
      )
    }
  })

  test("fills other placeholders in the fallback", () => {
    const translated = pluralCopy(
      (key) => key,
      "dispatch.role",
      1,
      "{{count}} {{role}} dispatched",
      "{{count}} {{role}}s dispatched",
      { role: "builder" },
    )
    expect(translated).toBe("1 builder dispatched")
  })

  test("passes a real translation through untouched", () => {
    expect(pluralCopy(() => "deja", "all.missions", 2, "x", "y")).toBe("deja")
  })
})
