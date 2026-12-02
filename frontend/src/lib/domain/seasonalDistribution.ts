import { INTERVALS } from "./seed"
import type { PublishedForecast } from "./publishedForecast"

export interface SeasonalDistribution {
  start: string
  end: string
  weights: number[]
  forecastSignature: string
  source: string
  days: Record<string, number[]>
}

/** Only the inputs used for allocation; a revised forecast invalidates the distribution. */
export const seasonalSignature = (p: PublishedForecast) =>
  JSON.stringify([p.queueId, p.start, p.end, p.totals?.volume, p.days.map((d) => [d.date, d.volume])])

export function matchingDate(date: string, yearsAgo: number): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (!match) return null
  const year = Number(match[1]) - yearsAgo, month = Number(match[2]), day = Number(match[3])
  const d = new Date(Date.UTC(year, month - 1, day))
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day
    ? `${year}-${match[2]}-${match[3]}` : null
}

/** Strict CSV input avoids treating an incomplete day as an observed zero. */
export function parseSeasonalCsv(text: string): Map<string, number[]> {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim())
  const header = lines.shift()?.split(",").map((x) => x.trim().toLowerCase())
  if (!header || header.join(",") !== "date,interval,volume") throw new Error("CSV headers must be Date,Interval,Volume.")
  const records = new Map<string, (number | undefined)[]>()
  lines.forEach((line, index) => {
    const cells = line.split(",").map((v) => v.trim())
    if (cells.length !== 3 || !/^\d{4}-\d{2}-\d{2}$/.test(cells[0]) || !matchingDate(cells[0], 0))
      throw new Error(`Row ${index + 2}: use a valid YYYY-MM-DD date, interval and volume.`)
    const slot = INTERVALS.findIndex((i) => i.label === cells[1])
    const volume = Number(cells[2])
    if (slot < 0 || !cells[2] || !Number.isSafeInteger(volume) || volume < 0)
      throw new Error(`Row ${index + 2}: use a listed interval and a non-negative whole-number volume.`)
    const day = records.get(cells[0]) ?? Array<number | undefined>(INTERVALS.length).fill(undefined)
    if (day[slot] !== undefined) throw new Error(`Row ${index + 2}: duplicate ${cells[0]} ${cells[1]}.`)
    day[slot] = volume
    records.set(cells[0], day)
  })
  const result = new Map<string, number[]>()
  for (const [date, values] of records) {
    if (values.some((v) => v === undefined)) throw new Error(`${date} is missing one or more 30-minute intervals.`)
    result.set(date, values as number[])
  }
  if (!result.size) throw new Error("The file contains no actuals.")
  return result
}

/** Blend each year's share of the entire period, preserving the published total exactly. */
export function createSeasonalDistribution(p: PublishedForecast, actuals: Map<string, number[]>, weights: number[], source: string): SeasonalDistribution {
  const weightTotal = weights.reduce((a, b) => a + b, 0)
  if (weights.length !== 3 || weights.some((w) => !Number.isFinite(w) || w < 0 || w > 100) || Math.abs(weightTotal - 100) > 0.0001)
    throw new Error("Enter percentages between 0 and 100 that add up to 100%.")
  if (!p.days.length || p.days.some((d) => !Number.isFinite(d.volume) || d.volume < 0)) throw new Error("Publish a valid forecast period first.")
  const shares = Array(p.days.length * INTERVALS.length).fill(0) as number[]
  for (let year = 0; year < weights.length; year++) {
    if (!weights[year]) continue
    const cells = p.days.flatMap((d) => {
      const date = matchingDate(d.date, year + 1)
      if (!date) throw new Error(`No matching calendar date ${year + 1} year(s) before ${d.date}.`)
      const values = actuals.get(date)
      if (!values) throw new Error(`Missing actuals for ${date} (${year + 1} year(s) ago).`)
      return values
    })
    const total = cells.reduce((a, b) => a + b, 0)
    if (!Number.isSafeInteger(total) || total <= 0) throw new Error(`The selected season ${year + 1} year(s) ago has zero or excessively large total volume.`)
    cells.forEach((v, i) => { shares[i] += weights[year] / weightTotal * v / total })
  }
  const target = Math.round(p.totals?.volume ?? p.days.reduce((n, d) => n + d.volume, 0))
  if (!Number.isSafeInteger(target) || target < 0) throw new Error("The published forecast total is invalid or too large to distribute safely.")
  const exact = shares.map((s) => s * target)
  const allocated = exact.map(Math.floor)
  const remaining = target - allocated.reduce((a, b) => a + b, 0)
  exact.map((n, i) => ({ i, fraction: n - allocated[i] })).sort((a, b) => b.fraction - a.fraction || a.i - b.i)
    .slice(0, remaining).forEach(({ i }) => { allocated[i]++ })
  return { start: p.start, end: p.end, weights: [...weights], source, forecastSignature: seasonalSignature(p),
    days: Object.fromEntries(p.days.map((d, i) => [d.date, allocated.slice(i * INTERVALS.length, (i + 1) * INTERVALS.length)])) }
}

export function seasonalForecast(distribution: SeasonalDistribution | undefined, published: PublishedForecast | undefined, date: string): number[] | undefined {
  if (!distribution || !published || distribution.forecastSignature !== seasonalSignature(published)) return undefined
  return distribution.days[date]
}
