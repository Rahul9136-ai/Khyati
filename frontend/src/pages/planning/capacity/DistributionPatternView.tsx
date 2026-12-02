import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { distributeIntervalVolume, intervalForecast, validIntervalPattern } from "@/lib/domain/intervalDistribution"
import { seasonalForecast } from "@/lib/domain/seasonalDistribution"
import { INTERVALS } from "@/lib/domain/seed"
import { useAuth } from "@/store/auth"
import { useWfm } from "@/store/wfm"
import { SeasonalDistributionPanel } from "@/components/seasonal-distribution"

export function DistributionPatternView() {
  const { queueId, queues, scheduleDate, publishedForecasts, seasonalDistributions, manualIntervalPatterns, can,
    setManualIntervalPattern, clearManualIntervalPattern } = useWfm()
  const user = useAuth((s) => s.user)
  const canPlan = can("planning", "edit") && !!user && (user.is_superuser || user.permission_codes.some((p) => p === "plan:write" || p === "planning:write"))
  const canSchedule = can("scheduling", "edit") && !!user && (user.is_superuser || user.permission_codes.includes("schedule:write"))
  const queue = queues.find((q) => q.id === queueId)
  const published = publishedForecasts[queueId]
  const seasonal = seasonalDistributions[queueId]
  const saved = manualIntervalPatterns[queueId]
  const dates = published?.days.map((day) => day.date) ?? []
  const [selectedDate, setSelectedDate] = useState("")
  const date = dates.includes(selectedDate) ? selectedDate : dates.includes(scheduleDate) ? scheduleDate : dates[0] ?? ""
  const [values, setValues] = useState<string[]>(() => (saved ?? INTERVALS.map((_, i) => i < 8 ? 4.16 : 4.17)).map(String))
  useEffect(() => { setValues((saved ?? INTERVALS.map((_, i) => i < 8 ? 4.16 : 4.17)).map(String)) }, [queueId, saved])
  const numbers = values.map((v) => v.trim() === "" ? NaN : Number(v))
  const valid = validIntervalPattern(numbers)
  const weightTotal = numbers.reduce((a, b) => a + b, 0)
  const seasonalDay = date ? seasonalForecast(seasonal, published, date) : undefined
  const daily = seasonalDay?.reduce((a, b) => a + b, 0) ?? published?.days.find((day) => day.date === date)?.volume
  const preview = valid && daily !== undefined && Number.isSafeInteger(Math.round(daily)) && daily >= 0
    ? distributeIntervalVolume(Math.round(daily), numbers) : undefined
  const active = date ? intervalForecast(saved, seasonal, published, date) : undefined

  return <div className="space-y-4">
    <Card className="glass"><CardHeader><CardTitle>Distribution pattern · {queue?.name ?? queueId}</CardTitle></CardHeader>
      <CardContent className="space-y-4 text-sm">
        <p className="text-muted-foreground">View the weighted seasonal shape or enter manual percentages for each 30-minute interval. Scheduling uses a saved manual pattern in preference to the seasonal interval shape, while preserving the seasonal daily total when available, otherwise the published daily forecast. This does not republish Forecasting or recalculate its staffing metrics.</p>
        <p className="text-xs text-muted-foreground">Select a queue in Lines of business. Patterns are saved per queue and shared with the organization. Outside a published forecast period, Scheduling uses its regular forecast.</p>
        <label className="block font-medium">Forecast date
          <select aria-label="Distribution forecast date" value={date} disabled={!dates.length} onChange={(e) => setSelectedDate(e.target.value)} className="ml-2 rounded border bg-background px-2 py-1">
            {!dates.length && <option value="">No published forecast</option>}
            {dates.map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
        </label>
        {!published && <p role="status">Publish a forecast for this queue to preview daily and interval volumes.</p>}
        {published && <p role="status">Daily volume: {daily === undefined ? "unavailable" : Math.round(daily).toLocaleString()} · {seasonalDay ? "seasonal daily distribution" : "published daily forecast"}. {saved && validIntervalPattern(saved) && active ? "Manual pattern is active." : seasonalDay ? "Seasonal interval pattern is active." : "No seasonal or manual interval pattern is active."}</p>}
        <p className="text-xs text-muted-foreground">Seasonal percentages below are calculated from the rounded interval volumes for the selected date. A zero-volume day has no measurable seasonal shape. The preview uses your entered manual percentages and does not change the saved pattern until you save.</p>
        <div className="max-h-[32rem] overflow-auto rounded border"><table className="w-full min-w-[480px] text-xs">
          <thead className="sticky top-0 bg-card"><tr><th className="p-2 text-left">Interval</th><th className="p-2 text-right">Seasonal %</th><th className="p-2 text-right">Manual %</th><th className="p-2 text-right">Manual preview contacts</th></tr></thead>
          <tbody>{INTERVALS.map((interval, i) => <tr key={interval.label} className="border-t"><td className="p-2">{interval.label}</td>
            <td className="p-2 text-right tabular-nums">{seasonalDay && daily ? `${(seasonalDay[i] / daily * 100).toFixed(2)}%` : "—"}</td>
            <td className="p-2 text-right"><input aria-label={`Manual percentage ${interval.label}`} type="number" min="0" max="100" step="0.01" disabled={!canPlan} value={values[i]}
              onChange={(e) => setValues((current) => current.map((v, j) => j === i ? e.target.value : v))} className="w-24 rounded border bg-background px-2 py-1 text-right" /></td>
            <td className="p-2 text-right tabular-nums">{preview ? preview[i] : "—"}</td></tr>)}</tbody>
        </table></div>
        <p role="status">Manual total: {Number.isFinite(weightTotal) ? weightTotal.toFixed(2) : "incomplete"}% {valid ? "· ready to save" : "· must total 100%"}</p>
        <div className="flex flex-wrap gap-2"><Button type="button" disabled={!canPlan || !valid} onClick={() => setManualIntervalPattern(queueId, numbers)}>Save manual pattern</Button>
          {saved && <Button type="button" variant="outline" disabled={!canPlan} onClick={() => clearManualIntervalPattern(queueId)}>Remove manual pattern</Button>}
        </div>
        {!canPlan && <p className="text-xs text-muted-foreground">Planning edit permission is required to save a manual pattern.</p>}
      </CardContent>
    </Card>
    <SeasonalDistributionPanel key={queueId} queueId={queueId} canEdit={canSchedule} />
  </div>
}
