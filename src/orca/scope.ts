/**
 * One scope grammar for an order's declared `files`, shared by dispatch's
 * overlap validation and verify's attribution.
 *
 * Supported forms (project-relative, forward slashes):
 *   - exact file:        `src/a.ts`
 *   - directory prefix:  `src` or `src/` (also matches everything below)
 *   - simple globs:      `src/**`, `src/*.ts`, `src/**\/*.ts`, `*.ts`
 *
 * `*` matches any run of characters inside one path segment; `**` is only
 * valid as a whole segment and matches zero or more segments. A scope must
 * start with a literal segment, so a bare `*`, a bare `**` and a leading
 * `**` segment are rejected. Anything else (braces, `?`, `[]`, `!`, `a**b`)
 * is rejected at dispatch so a scope can never be accepted and then silently
 * match nothing.
 */

export interface ScopePattern {
  readonly source: string
  readonly glob: boolean
  readonly regex?: RegExp
  /** Literal path segments before the first wildcard; "" when the glob starts wild. */
  readonly staticPrefix: string
}

const UNSUPPORTED_GLOB = /[{}?[\]!]/

/** Trimmed, forward-slashed, canonical project-relative path, or an error reason. */
export function normalizeScopePath(
  value: string,
): { path: string } | { error: string } {
  const text = value.trim()
  const slashed = text.replace(/\\/g, "/")

  if (/^[A-Za-z]:/.test(slashed)) {
    return { error: "drive-letter paths are not allowed" }
  }
  if (slashed.startsWith("/")) {
    return { error: "absolute paths are not allowed" }
  }
  if (slashed.startsWith("~")) {
    return { error: "home-relative (~) paths are not allowed" }
  }

  const segments: string[] = []
  for (const segment of slashed.split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") return { error: '".." segments are not allowed' }
    segments.push(segment)
  }

  if (segments.length === 0) return { error: "path is empty" }
  return { path: segments.join("/") }
}

function segmentProblem(segment: string): string | undefined {
  if (UNSUPPORTED_GLOB.test(segment)) {
    return 'unsupported glob syntax (braces, "?", "[]" and "!" negation are not supported)'
  }
  if (segment.includes("*")) {
    if (segment === "**") return undefined
    if (segment.includes("**")) {
      return '"**" is only supported as a whole path segment'
    }
  }
  return undefined
}

function leadingScopeProblem(segments: readonly string[]): string | undefined {
  const first = segments[0]
  if (first === undefined) return "path is empty"
  if (segments.length === 1 && first === "**") {
    return 'a scope must start with a literal segment; bare "**" is not allowed'
  }
  if (first === "**") {
    return 'a scope must start with a literal segment; a leading "**/" is not allowed'
  }
  if (segments.length === 1 && first === "*") {
    return 'a scope must start with a literal segment; bare "*" is not allowed'
  }
  return undefined
}

/** Why a declared scope cannot be matched, or undefined when it is supported. */
export function scopePatternProblem(value: string): string | undefined {
  const normalized = normalizeScopePath(value)
  if ("error" in normalized) return normalized.error
  const segments = normalized.path.split("/")
  const leading = leadingScopeProblem(segments)
  if (leading) return leading
  for (const segment of segments) {
    const problem = segmentProblem(segment)
    if (problem) return problem
  }
  return undefined
}

function escapeSegment(segment: string): string {
  let out = ""
  for (const character of segment) {
    if (character === "*") {
      out += "[^/]*"
    } else if (/[\\^$.*+?()[\]{}|]/.test(character)) {
      out += `\\${character}`
    } else {
      out += character
    }
  }
  return out
}

function globRegex(segments: readonly string[]): RegExp {
  let out = "^"
  let empty = true
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!
    if (segment === "**") {
      if (index === segments.length - 1) {
        // `src/**` matches `src` and everything below it.
        out += empty ? ".*" : "(?:/.*)?"
      } else if (empty) {
        // A leading `**/` matches zero or more leading segments.
        out += "(?:[^/]+/)*"
      } else {
        out += "(?:/[^/]+)*"
      }
      continue
    }
    const piece = escapeSegment(segment)
    out += empty ? piece : `/${piece}`
    empty = false
  }
  return new RegExp(`${out}$`)
}

/** Compile a scope, or undefined when the pattern is not supported. */
export function compileScope(value: string): ScopePattern | undefined {
  const normalized = normalizeScopePath(value)
  if ("error" in normalized) return undefined
  const segments = normalized.path.split("/")
  if (leadingScopeProblem(segments)) return undefined
  let glob = false
  let prefix: string[] = []
  let sawWildcard = false
  for (const segment of segments) {
    if (segmentProblem(segment) !== undefined) return undefined
    if (!sawWildcard && segment.includes("*")) sawWildcard = true
    if (!sawWildcard) prefix.push(segment)
    if (segment.includes("*")) glob = true
  }
  if (!glob) {
    return { source: normalized.path, glob: false, staticPrefix: normalized.path }
  }
  return {
    source: normalized.path,
    glob: true,
    regex: globRegex(segments),
    staticPrefix: prefix.join("/"),
  }
}

/** True when a project-relative path is inside a declared scope. */
export function pathMatchesScope(
  file: string,
  scope: string | ScopePattern,
): boolean {
  const normalized = normalizeScopePath(file)
  if ("error" in normalized) return false
  const compiled = typeof scope === "string" ? compileScope(scope) : scope
  if (!compiled) return false
  if (!compiled.glob) {
    return (
      normalized.path === compiled.source ||
      normalized.path.startsWith(`${compiled.source}/`)
    )
  }
  return compiled.regex?.test(normalized.path) ?? false
}

/**
 * Overlap is conservative about filesystem equivalence: two names that differ
 * only by Unicode normalization or ASCII case may be the same file on macOS or
 * a case-insensitive Linux mount. Matching stays exact; only the overlap check
 * folds. (Unicode case folding is intentionally not broadened beyond lower
 * case: the common collision is ASCII case plus NFC/NFD.)
 */
function overlapText(value: string): string {
  return value.normalize("NFC").toLowerCase()
}

function pathsOverlap(left: string, right: string): boolean {
  const a = overlapText(left)
  const b = overlapText(right)
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

function prefixesCouldOverlap(left: string, right: string): boolean {
  return left === "" || right === "" || pathsOverlap(left, right)
}

/**
 * Conservative overlap detection. When both patterns have literal prefixes
 * that diverge, no path can match both. Otherwise they may overlap, and the
 * caller rejects the wave rather than risk two writers on one path.
 */
export function scopesOverlap(
  left: string | ScopePattern,
  right: string | ScopePattern,
): boolean {
  const a = typeof left === "string" ? compileScope(left) : left
  const b = typeof right === "string" ? compileScope(right) : right
  // An unsupported pattern must never be treated as disjoint.
  if (!a || !b) return true
  if (!a.glob && !b.glob) return pathsOverlap(a.source, b.source)
  if (a.glob && b.glob) {
    return prefixesCouldOverlap(a.staticPrefix, b.staticPrefix)
  }
  const plain = a.glob ? b.source : a.source
  const pattern = a.glob ? a : b
  return prefixesCouldOverlap(plain, pattern.staticPrefix)
}
