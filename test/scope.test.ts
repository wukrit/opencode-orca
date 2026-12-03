import { describe, expect, test } from "bun:test"
import {
  compileScope,
  pathMatchesScope,
  scopePatternProblem,
  scopesOverlap,
} from "../src/orca/scope.ts"

describe("scope matching", () => {
  test("an exact file matches only itself", () => {
    expect(pathMatchesScope("src/a.ts", "src/a.ts")).toBe(true)
    expect(pathMatchesScope("src/a.ts.bak", "src/a.ts")).toBe(false)
    expect(pathMatchesScope("src/b.ts", "src/a.ts")).toBe(false)
  })

  test("a directory prefix matches the directory and everything below it", () => {
    for (const scope of ["src", "src/"]) {
      expect(pathMatchesScope("src", scope)).toBe(true)
      expect(pathMatchesScope("src/a.ts", scope)).toBe(true)
      expect(pathMatchesScope("src/gui/panel.tsx", scope)).toBe(true)
      expect(pathMatchesScope("src2/a.ts", scope)).toBe(false)
    }
  })

  test("dir/** is a recursive glob", () => {
    expect(pathMatchesScope("src/a.ts", "src/**")).toBe(true)
    expect(pathMatchesScope("src/gui/panel.tsx", "src/**")).toBe(true)
    expect(pathMatchesScope("test/a.ts", "src/**")).toBe(false)
  })

  test("dir/*.ts reaches one segment only", () => {
    expect(pathMatchesScope("src/a.ts", "src/*.ts")).toBe(true)
    expect(pathMatchesScope("src/a.tsx", "src/*.ts")).toBe(false)
    expect(pathMatchesScope("src/gui/a.ts", "src/*.ts")).toBe(false)
  })

  test("a glob may sit between literal directories", () => {
    expect(pathMatchesScope("src/a.ts", "src/**/*.ts")).toBe(true)
    expect(pathMatchesScope("src/gui/a.ts", "src/**/*.ts")).toBe(true)
    expect(pathMatchesScope("src/gui/panel.tsx", "src/**/*.ts")).toBe(false)
  })

  test("a session prefix is literal and does not become a glob", () => {
    // Attribution translates a session-relative scope itself; the matcher only
    // receives the relative path once the literal prefix has been stripped.
    expect(pathMatchesScope("a.ts", "*.ts")).toBe(true)
    expect(pathMatchesScope("src/a.ts", "src/**")).toBe(true)
  })
})

describe("scope validation", () => {
  test("accepts exact files, directory prefixes and simple globs", () => {
    for (const scope of [
      "src/a.ts",
      "src",
      "src/",
      "src/**",
      "src/*.ts",
      "src/**/*.ts",
      "*.ts",
    ]) {
      expect(scopePatternProblem(scope)).toBeUndefined()
      expect(compileScope(scope)).toBeDefined()
    }
  })

  test("rejects every unsupported glob form instead of accepting a silent non-match", () => {
    for (const scope of [
      "src/{a,b}.ts",
      "src/a?.ts",
      "src/[ab].ts",
      "!src/a.ts",
      "src/a**b.ts",
      "src/***",
      "/etc/passwd",
      "C:/work/a.ts",
      "~/a.ts",
      "../a.ts",
      "",
    ]) {
      expect(scopePatternProblem(scope)).toBeDefined()
      expect(compileScope(scope)).toBeUndefined()
    }
  })

  test("rejects a scope with no literal leading segment", () => {
    for (const scope of ["*", "**", "**/*.ts", "**/src/a.ts"]) {
      expect(scopePatternProblem(scope)).toContain("must start with a literal segment")
      expect(compileScope(scope)).toBeUndefined()
      expect(pathMatchesScope("src/a.ts", scope)).toBe(false)
    }
  })
})

describe("scope overlap", () => {
  test("same and nested paths overlap", () => {
    expect(scopesOverlap("src/a.ts", "src/a.ts")).toBe(true)
    expect(scopesOverlap("src", "src/a.ts")).toBe(true)
    expect(scopesOverlap("src/orca", "src/orca/dispatch.ts")).toBe(true)
  })

  test("siblings with a shared name prefix do not overlap", () => {
    expect(scopesOverlap("src/a.ts", "src/ab.ts")).toBe(false)
    expect(scopesOverlap("src/a", "src/b")).toBe(false)
  })

  test("a glob overlaps a path its literal prefix contains", () => {
    expect(scopesOverlap("src/**", "src/gui/panel.tsx")).toBe(true)
    expect(scopesOverlap("src/*.ts", "src/a.ts")).toBe(true)
    expect(scopesOverlap("src", "src/**/*.ts")).toBe(true)
  })

  test("distant glob prefixes do not overlap", () => {
    expect(scopesOverlap("src/**", "test/**")).toBe(false)
    expect(scopesOverlap("docs/*.md", "src/a.ts")).toBe(false)
  })

  test("a root-level *.ts conservatively overlaps a nested path", () => {
    expect(scopesOverlap("*.ts", "src/a.ts")).toBe(true)
  })

  test("case-only and Unicode-normalization differences count as overlapping", () => {
    expect(scopesOverlap("src/A.ts", "src/a.ts")).toBe(true)
    expect(scopesOverlap("src/Café.ts", "src/Cafe\u0301.ts")).toBe(true)
    // Matching itself stays exact: only overlap is conservative.
    expect(pathMatchesScope("src/A.ts", "src/a.ts")).toBe(false)
    expect(pathMatchesScope("src/Café.ts", "src/Cafe\u0301.ts")).toBe(false)
  })

  test("an unsupported pattern is treated as overlapping", () => {
    expect(scopesOverlap("src/{a,b}.ts", "test/a.ts")).toBe(true)
    expect(scopesOverlap("**/*.ts", "src/a.ts")).toBe(true)
  })
})
