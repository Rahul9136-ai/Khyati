import { useMemo, useState } from "react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { createSeasonalDistribution, matchingDate, parseSeasonalCsv, seasonalSignature } from "@/lib/domain/seasonalDistribution"
import { INTERVALS } from "@/lib/domain/seed"
import { validIntervalPattern } from "@/lib/domain/intervalDistribution"
import { useWfm } from "@/store/wfm"

export function SeasonalDistributionPanel({ queueId, canEdit }: { queueId: string; canEdit: boolean }) {
  const published = useWfm((s) => s.publishedForecasts[queueId])
  const saved = useWfm((s) => s.seasonalDistributions[queueId])
  const manual = useWfm((s) => s.manualIntervalPatterns[queueId])
  const save = useWfm((s) => s.setSeasonalDistribution)
  const clear = useWfm((s) => s.clearSeasonalDistribution)
  const [weights, setWeights] = useState(["100", "0", "0"])
  const [file, setFile] = useState<{ name: string; data: Map<string, number[]> } | null>(null)
  const [fileError, setFileError] = useState("")
  const [previewDate, setPreviewDate] = useState("")
  const preview = useMemo(() => {
    if (!file || !published) return null
    try {
      if (weights.some((w) => !w.trim())) throw new Error("Enter all three weights, using 0 for unused years.")
      return { value: createSeasonalDistribution(published, file.data, weights.map(Number), file.name), error: "" }
    } catch (error) { return { value: null, error: (error as Error).message } }
  }, [file, published, weights])
  const stale = saved && (!published || saved.forecastSignature !== seasonalSignature(published))

  function template() {
    const exampleDate = published?.start && matchingDate(published.start, 1) || "2025-01-01"
    const csv = ["Date,Interval,Volume", ...INTERVALS.map((i) => `${exampleDate},${i.label},`)].join("\n")
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }))
    const a = document.createElement("a")
    a.href = url
    a.download = "seasonal-interval-actuals-template.csv"
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  async function readFile(f: File | undefined) {
    setFile(null)
    setFileError("")
    if (!f) return
    if (f.size > 5_000_000) { setFileError("The CSV must be no larger than 5 MB."); return }
    try { setFile({ name: f.name, data: parseSeasonalCsv(await f.text()) }) }
    catch (error) { setFileError((error as Error).message) }
  }

  return <Card className="glass">
    <CardHeader><CardTitle>Seasonal daily &amp; interval distribution</CardTitle></CardHeader>
    <CardContent className="space-y-4 text-sm">
      <p className="text-muted-foreground">For the selected queue, distribute the published period total using real 30-minute actuals from the same calendar dates in previous years. Each year's share is normalized before weighting. Forecasting totals are not changed.</p>
      <p className="text-xs text-muted-foreground">CSV is for this queue only. The template shows one example date; add every matching date in each weighted year, with all 24 intervals from 07:00–18:30. Use 0 for a real zero. February 29 requires a matching date in each selected year.</p>
      <Button type="button" variant="outline" onClick={template}>Download interval actuals template</Button>
      <label className="block text-sm font-medium">Import interval actuals (CSV)
        <input aria-label="Seasonal interval actuals CSV" type="file" accept=".csv,text/csv" disabled={!canEdit} className="mt-1 block w-full text-xs" onChange={(e) => void readFile(e.target.files?.[0])} />
      </label>
      {file && <p>Loaded: {file.name} · {file.data.size} complete days</p>}
      {fileError && <p role="alert" className="text-destructive">{fileError}</p>}
      <div className="flex flex-wrap gap-3">
        {weights.map((weight, i) => <label key={i} className="text-xs font-medium">{i + 1} year{i ? "s" : ""} ago (%)
          <input aria-label={`${i + 1} year${i ? "s" : ""} ago weight`} type="number" min="0" max="100" step="0.1" disabled={!canEdit} value={weight}
            onChange={(e) => setWeights((cur) => cur.map((v, j) => j === i ? e.target.value : v))} className="mt-1 block w-24 rounded border bg-background px-2 py-1 text-sm" />
        </label>)}
      </div>
      <p className="text-xs text-muted-foreground">Weights must total 100%. A zero weight excludes that year.</p>
      {!published && <p role="status">Publish a forecast for this queue before building a distribution.</p>}
      {preview?.error && <p role="alert" className="text-destructive">{preview.error}</p>}
      {preview?.value && <div role="status" className="rounded border p-3">
        <p>Preview: {preview.value.start} to {preview.value.end} · {Object.keys(preview.value.days).length} days · {Object.values(preview.value.days).flat().reduce((a, b) => a + b, 0).toLocaleString()} contacts</p>
        <div className="mt-2 max-h-48 overflow-auto"><table className="w-full text-xs"><thead><tr><th className="text-left">Date</th><th className="text-right">Daily volume</th></tr></thead><tbody>
          {Object.entries(preview.value.days).map(([date, values]) => <tr key={date}><td>{date}</td><td className="text-right tabular-nums">{values.reduce((a, b) => a + b, 0).toLocaleString()}</td></tr>)}
        </tbody></table></div>
        <label className="mt-3 block text-xs font-medium">Interval preview date
          <select aria-label="Interval preview date" className="ml-2 rounded border bg-background px-2 py-1" value={preview.value.days[previewDate] ? previewDate : preview.value.start} onChange={(e) => setPreviewDate(e.target.value)}>
            {Object.keys(preview.value.days).map((date) => <option key={date}>{date}</option>)}
          </select>
        </label>
        <div className="mt-2 max-h-40 overflow-auto"><table className="w-full text-xs"><thead><tr><th className="text-left">Interval</th><th className="text-right">Volume</th></tr></thead><tbody>
          {(preview.value.days[previewDate] ?? preview.value.days[preview.value.start] ?? []).map((volume, i) => <tr key={INTERVALS[i].label}><td>{INTERVALS[i].label}</td><td className="text-right tabular-nums">{volume}</td></tr>)}
        </tbody></table></div>
      </div>}
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={!canEdit || !preview?.value} onClick={() => preview?.value && save(queueId, preview.value)}>Apply distribution</Button>
        {saved && <Button type="button" variant="outline" disabled={!canEdit} onClick={() => clear(queueId)}>Remove distribution</Button>}
      </div>
      {saved && <p role="status">{stale ? "The published forecast changed. This distribution is inactive; import the history again and apply a new distribution." : `Active for ${saved.start} to ${saved.end} · weights ${saved.weights.join(" / ")}% · source ${saved.source}.${manual && validIntervalPattern(manual) ? " Its daily totals are used; the manual pattern overrides its interval shape." : ""}`}</p>}
      {!canEdit && <p className="text-xs text-muted-foreground">Schedule edit permission is required to change this distribution.</p>}
    </CardContent>
  </Card>
}
