import { INTERVALS } from "./seed"
import { seasonalForecast, type SeasonalDistribution } from "./seasonalDistribution"
import type { PublishedForecast } from "./publishedForecast"

export function validIntervalPattern(pattern: number[]): boolean {
  return pattern.length === INTERVALS.length && pattern.every((v) => Number.isFinite(v) && v >= 0 && v <= 100)
    && Math.abs(pattern.reduce((a, b) => a + b, 0) - 100) < 0.001
}

/** Largest-remainder rounding keeps whole contacts and preserves the daily total. */
export function distributeIntervalVolume(volume: number, pattern: number[]): number[] {
  if (!Number.isSafeInteger(volume) || volume < 0 || !validIntervalPattern(pattern)) throw new Error("Enter a whole daily volume and 24 interval percentages totalling 100%.")
  const sum = pattern.reduce((a, b) => a + b, 0)
  const exact = pattern.map((v) => volume * v / sum)
  const result = exact.map(Math.floor)
  const left = volume - result.reduce((a, b) => a + b, 0)
  exact.map((v, i) => ({ i, fraction: v - result[i] })).sort((a, b) => b.fraction - a.fraction || a.i - b.i)
    .slice(0, left).forEach(({ i }) => { result[i]++ })
  return result
}

/** Manual interval weights take precedence; the seasonal daily total is retained. */
export function intervalForecast(manual: number[] | undefined, seasonal: SeasonalDistribution | undefined,
  published: PublishedForecast | undefined, date: string): number[] | undefined {
  const seasonalDay = seasonalForecast(seasonal, published, date)
  if (manual && validIntervalPattern(manual)) {
    const publishedDay = published?.days.find((d) => d.date === date)
    const total = seasonalDay ? seasonalDay.reduce((a, b) => a + b, 0) : publishedDay?.volume
    if (total !== undefined && Number.isFinite(total) && total >= 0 && Number.isSafeInteger(Math.round(total)))
      return distributeIntervalVolume(Math.round(total), manual)
  }
  return seasonalDay
}
