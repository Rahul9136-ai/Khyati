import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { SeasonalDistributionPanel } from "./seasonal-distribution"
import { INTERVALS } from "@/lib/domain/seed"
import type { PublishedForecast } from "@/lib/domain/publishedForecast"
import { useWfm } from "@/store/wfm"

const original = useWfm.getState()
afterEach(() => { cleanup(); useWfm.setState(original) })

describe("seasonal distribution panel", () => {
  it("validates weights, previews daily and interval volume, and applies the result", async () => {
    const published = { queueId: "sales", start: "2026-01-01", end: "2026-01-01", days: [
      { date: "2026-01-01", volume: 120 },
    ] } as PublishedForecast
    useWfm.setState({ publishedForecasts: { sales: published }, seasonalDistributions: {} })
    render(<SeasonalDistributionPanel queueId="sales" canEdit />)
    const lines = ["Date,Interval,Volume", ...INTERVALS.map((interval) => `2025-01-01,${interval.label},5`)]
    const file = new File([lines.join("\n")], "history.csv", { type: "text/csv" })
    Object.defineProperty(file, "text", { value: vi.fn().mockResolvedValue(lines.join("\n")) })
    fireEvent.change(screen.getByLabelText("Seasonal interval actuals CSV"), { target: { files: [file] } })
    await waitFor(() => expect(screen.getByText(/Loaded: history.csv/)).toBeInTheDocument())
    expect(screen.getByText(/Preview: 2026-01-01/)).toBeInTheDocument()
    expect(within(screen.getByRole("status")).getByText("07:00")).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText("1 year ago weight"), { target: { value: "90" } })
    expect(screen.getByRole("alert")).toHaveTextContent("100%")
    expect(screen.getByRole("button", { name: "Apply distribution" })).toBeDisabled()
    fireEvent.change(screen.getByLabelText("1 year ago weight"), { target: { value: "100" } })
    fireEvent.click(screen.getByRole("button", { name: "Apply distribution" }))
    expect(useWfm.getState().seasonalDistributions.sales.days["2026-01-01"]).toEqual(Array(24).fill(5))
    expect(screen.getByText(/Active for 2026-01-01/)).toBeInTheDocument()
  })
})
