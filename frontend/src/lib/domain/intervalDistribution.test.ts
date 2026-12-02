import { describe, expect, it } from "vitest"
import { distributeIntervalVolume, intervalForecast, validIntervalPattern } from "./intervalDistribution"
import { seasonalSignature, type SeasonalDistribution } from "./seasonalDistribution"
import type { PublishedForecast } from "./publishedForecast"

const pattern = [25, 75, ...Array(22).fill(0)] as number[]
const published = { queueId: "sales", start: "2026-01-01", end: "2026-01-01", days: [{ date: "2026-01-01", volume: 101 }] } as PublishedForecast
const seasonal: SeasonalDistribution = { start: published.start, end: published.end, weights: [100, 0, 0], source: "test.csv",
  forecastSignature: seasonalSignature(published), days: { "2026-01-01": [20, 30, ...Array(22).fill(0)] } }

describe("interval distribution", () => {
  it("preserves a whole daily total and deterministically rounds the split", () => {
    expect(distributeIntervalVolume(101, pattern).slice(0, 2)).toEqual([25, 76])
    expect(distributeIntervalVolume(0, pattern)).toEqual(Array(24).fill(0))
    expect(validIntervalPattern([50, 49, ...Array(22).fill(0)])).toBe(false)
    expect(() => distributeIntervalVolume(-1, pattern)).toThrow()
  })
  it("uses manual shape with the seasonal daily total, or the published daily total if seasonal is stale", () => {
    expect(intervalForecast(pattern, seasonal, published, "2026-01-01")?.slice(0, 2)).toEqual([13, 37])
    const updated = { ...published, days: [{ ...published.days[0], volume: 200 }] }
    expect(intervalForecast(pattern, seasonal, updated, "2026-01-01")?.slice(0, 2)).toEqual([50, 150])
    expect(intervalForecast(undefined, seasonal, published, "2026-01-01")).toEqual(seasonal.days["2026-01-01"])
    expect(intervalForecast(pattern, seasonal, published, "2026-01-02")).toBeUndefined()
  })
})
