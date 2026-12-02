import { afterEach, expect, it } from "vitest"
import { phoneRequirement } from "./channelAutoPlan"
import { buildPlan } from "./domain/planning"
import { seasonalSignature } from "./domain/seasonalDistribution"
import type { PublishedForecast } from "./domain/publishedForecast"
import { useWfm } from "@/store/wfm"

const original = useWfm.getState()
afterEach(() => useWfm.setState(original))

it("uses the active distribution for each planned date and falls back when stale", () => {
  const queue = original.queues[0]
  const published = { queueId: queue.id, start: "2026-01-01", end: "2026-01-02", days: [
    { date: "2026-01-01", volume: 240 }, { date: "2026-01-02", volume: 480 },
  ] } as PublishedForecast
  const one = Array(24).fill(10), two = Array(24).fill(20)
  useWfm.setState({ queues: [queue], forecasts: { [queue.id]: Array(24).fill(1) },
    publishedForecasts: { [queue.id]: published }, manualIntervalPatterns: {}, seasonalDistributions: { [queue.id]: {
      start: published.start, end: published.end, weights: [100, 0, 0], source: "history.csv",
      forecastSignature: seasonalSignature(published), days: { "2026-01-01": one, "2026-01-02": two },
    } } })
  const need = (profile: number[]) => buildPlan(profile, queue.aht, queue, original.shrinkage, original.agents).map((x) => x.requiredNet)
  expect(phoneRequirement("2026-01-01")).toEqual(need(one))
  expect(phoneRequirement("2026-01-02")).toEqual(need(two))
  expect(phoneRequirement("2026-01-03")).toEqual(need(Array(24).fill(1)))
  useWfm.setState({ manualIntervalPatterns: { [queue.id]: [100, ...Array(23).fill(0)] } })
  expect(phoneRequirement("2026-01-01")).toEqual(need([240, ...Array(23).fill(0)]))
  useWfm.setState({ manualIntervalPatterns: {} })
  useWfm.setState({ publishedForecasts: { [queue.id]: { ...published, end: "2026-01-03" } } })
  expect(phoneRequirement("2026-01-01")).toEqual(need(Array(24).fill(1)))
})
