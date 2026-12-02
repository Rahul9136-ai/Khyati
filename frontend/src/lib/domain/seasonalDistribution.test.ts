import { describe, expect, it } from "vitest"
import { createSeasonalDistribution, matchingDate, parseSeasonalCsv, seasonalForecast } from "./seasonalDistribution"
import { INTERVALS } from "./seed"
import type { PublishedForecast } from "./publishedForecast"

const forecast = { queueId: "sales", start: "2026-01-01", end: "2026-01-02", days: [
  { date: "2026-01-01", volume: 101 }, { date: "2026-01-02", volume: 99 },
] } as PublishedForecast
const day = (date: string, values: number[]) => values.map((v, i) => `${date},${INTERVALS[i].label},${v}`).join("\n")
const first = [10, ...Array(23).fill(0)] as number[]
const second = [0, 10, ...Array(22).fill(0)] as number[]
const csv = `Date,Interval,Volume\n${day("2025-01-01", first)}\n${day("2025-01-02", second)}\n${day("2024-01-01", second)}\n${day("2024-01-02", second)}`

describe("seasonal distribution", () => {
  it("blends normalized historical seasons and preserves the total", () => {
    const result = createSeasonalDistribution(forecast, parseSeasonalCsv(csv), [75, 25, 0], "actuals.csv")
    expect(result.days["2026-01-01"].slice(0, 2)).toEqual([75, 25])
    expect(result.days["2026-01-02"].slice(0, 2)).toEqual([0, 100])
    expect(Object.values(result.days).flat().reduce((a, b) => a + b, 0)).toBe(200)
    expect(seasonalForecast(result, forecast, "2026-01-01")).toEqual(result.days["2026-01-01"])
    expect(seasonalForecast(result, { ...forecast, days: [{ ...forecast.days[0], volume: 102 }, forecast.days[1]] }, "2026-01-01")).toBeUndefined()
  })
  it("rejects missing history, invalid weights and incomplete or duplicated intervals", () => {
    const data = parseSeasonalCsv(csv)
    expect(() => createSeasonalDistribution(forecast, data, [80, 10, 0], "x")).toThrow("100%")
    expect(() => createSeasonalDistribution(forecast, data, [0, 0, 100], "x")).toThrow("Missing actuals")
    expect(() => parseSeasonalCsv(`Date,Interval,Volume\n2025-01-01,07:00,1`)).toThrow("missing")
    expect(() => parseSeasonalCsv(`${csv}\n2025-01-01,07:00,2`)).toThrow("duplicate")
    expect(() => parseSeasonalCsv(`Date,Interval,Volume\n2025-02-30,07:00,1`)).toThrow("valid")
    expect(matchingDate("2028-02-29", 1)).toBeNull()
  })
  it("allocates indivisible totals deterministically", () => {
    const p = { ...forecast, days: [{ ...forecast.days[0], volume: 1 }] }
    const values = [1, 1, 1, ...Array(21).fill(0)]
    const result = createSeasonalDistribution(p, parseSeasonalCsv(`Date,Interval,Volume\n${day("2025-01-01", values)}`), [100, 0, 0], "x")
    expect(result.days["2026-01-01"].slice(0, 3)).toEqual([1, 0, 0])
  })
  it("preserves the published period total even when rounded days differ", () => {
    const p = { ...forecast, totals: { volume: 201 } } as PublishedForecast
    const result = createSeasonalDistribution(p, parseSeasonalCsv(csv), [75, 25, 0], "x")
    expect(Object.values(result.days).flat().reduce((a, b) => a + b, 0)).toBe(201)
  })
})
