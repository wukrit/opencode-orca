import { randomUUID } from "node:crypto"

import type { MissionDeliveryStatus } from "./types.ts"
import { DELIVERY_STATES, MAX_TEXT } from "./types.ts"

/**
 * Read an explicit delivery state, falling back to the legacy boolean. A
 * record written by an older process has `delivered: true|false` but no
 * `delivery` field, so migration happens on read without a rewrite.
 */
export function readDeliveryState(
  value: Record<string, unknown>,
  key: string,
  legacyKey?: string,
): MissionDeliveryStatus | undefined {
  const raw = value[key]
  if (typeof raw === "string" && DELIVERY_STATES.has(raw)) {
    return raw as MissionDeliveryStatus
  }
  if (legacyKey !== undefined) {
    if (value[legacyKey] === true) return "delivered"
    if (value[legacyKey] === false) return "pending"
  }
  return undefined
}

export function missionID(): string {
  return `mis_${randomUUID().replaceAll("-", "")}`
}

export function decisionID(): string {
  return `dec_${randomUUID().replaceAll("-", "")}`
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function clip(value: string, max: number): string {
  const trimmed = value.trim()
  if (trimmed.length <= max) return trimmed
  return `${trimmed.slice(0, Math.max(0, max - 1))}…`
}

export function nonEmpty(value: unknown, max = MAX_TEXT): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  return trimmed.slice(0, max)
}

export function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const entry of value) {
    const text = nonEmpty(entry)
    if (text !== undefined && !out.includes(text)) out.push(text)
  }
  return out
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function abortError(): Error {
  const error = new Error("Mission work aborted")
  error.name = "AbortError"
  return error
}

/** Reject when the signal aborts, even if the underlying storage call never settles. */
export function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError())
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}
