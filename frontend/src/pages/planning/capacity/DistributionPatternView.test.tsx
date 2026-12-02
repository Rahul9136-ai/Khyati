import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, expect, it } from "vitest"
import { DistributionPatternView } from "./DistributionPatternView"
import { useAuth } from "@/store/auth"
import { useWfm } from "@/store/wfm"
import { seasonalSignature } from "@/lib/domain/seasonalDistribution"
import { intervalForecast } from "@/lib/domain/intervalDistribution"
import type { PublishedForecast } from "@/lib/domain/publishedForecast"

const original = useWfm.getState()
const auth = useAuth.getState()
afterEach(() => { cleanup(); useWfm.setState(original); useAuth.setState(auth) })

it("shows seasonal percentages, validates manual weights and saves an overriding pattern", () => {
  const p = { queueId: "sales", start: "2030-01-07", end: "2030-01-07", days: [{ date: "2030-01-07", volume: 200 }] } as PublishedForecast
  useAuth.setState({ user: { id: "1", email: "a@example.com", full_name: "Admin", is_superuser: true, role_names: [], permission_codes: [] } })
  useWfm.setState({ queueId: "sales", currentRole: "Super Admin", publishedForecasts: { sales: p }, manualIntervalPatterns: {}, seasonalDistributions: {
    sales: { start: p.start, end: p.end, weights: [100, 0, 0], source: "actuals.csv", forecastSignature: seasonalSignature(p), days: { [p.start]: [30, 70, ...Array(22).fill(0)] } },
  } })
  render(<DistributionPatternView />)
  const row = screen.getByText("07:00").closest("tr")!
  expect(within(row).getByText("30.00%")).toBeInTheDocument()
  expect(screen.getByText(/Daily volume: 100/)).toBeInTheDocument()
  const inputs = screen.getAllByRole("spinbutton", { name: /Manual percentage/ })
  inputs.forEach((input, i) => fireEvent.change(input, { target: { value: i === 0 ? "100" : "0" } }))
  fireEvent.change(inputs[0], { target: { value: "99" } })
  expect(screen.getByRole("button", { name: "Save manual pattern" })).toBeDisabled()
  fireEvent.change(inputs[0], { target: { value: "100" } })
  fireEvent.click(screen.getByRole("button", { name: "Save manual pattern" }))
  const state = useWfm.getState()
  expect(intervalForecast(state.manualIntervalPatterns.sales, state.seasonalDistributions.sales, p, p.start)?.slice(0, 2)).toEqual([100, 0])
  expect(screen.getByText(/Manual pattern is active/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Remove manual pattern" }))
  expect(useWfm.getState().manualIntervalPatterns.sales).toBeUndefined()
})
