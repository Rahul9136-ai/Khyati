import { useQueryClient } from "@tanstack/react-query"
import { CalendarDays, CalendarPlus, CheckCircle2, ChevronLeft, ChevronRight, History, Loader2, Send } from "lucide-react"
import { useState } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { addDays, fmtDay, fmtDayLong, localISODate, MAX_GENERATE_WEEKS, SCHEDULE_LOOK_BACK_DAYS, scheduleHorizon, schedulingWeekStart } from "@/lib/domain/horizon"
import { generateSchedules, publishSchedules, useScheduleHorizon, type GenerateResult, type PublishResult } from "@/lib/schedulePublish"
import { switchScheduleDate, useScheduleSync } from "@/lib/scheduleSync"
import { cn } from "@/lib/utils"
import { useWfm } from "@/store/wfm"

/** How far back the date picker goes: past days can be looked at (view only)
 *  for a year. Ahead it's the next 3 months, or as far as schedules are generated. */
export const LOOK_BACK_DAYS = SCHEDULE_LOOK_BACK_DAYS

/** Pick the day shown on the Scheduling page (within the scheduling window),
 *  see whether it's published, generate future weeks and publish schedules to agents. */
export function ScheduleDateBar({ canPublish }: { canPublish: boolean }) {
  const date = useWfm((s) => s.scheduleDate)
  const agentCount = useWfm((s) => s.agents.length)
  const { status, canWrite, serverAgents } = useScheduleSync()
  const [publishing, setPublishing] = useState<{ start: string; end: string } | boolean>(false)
  const [generating, setGenerating] = useState(false)
  const today = localISODate()
  const horizon = useScheduleHorizon()
  const extended = horizon.end !== scheduleHorizon(today).end
  const min = addDays(today, -LOOK_BACK_DAYS)
  const go = (d: string) => void switchScheduleDate(d < min ? min : d > horizon.end ? horizon.end : d)
  const online = status !== "idle" && status !== "offline" && serverAgents !== null
  const published = serverAgents ? Object.values(serverAgents).filter((a) => a.published).length : 0
  const pending = serverAgents ? Object.values(serverAgents).filter((a) => a.published && a.changed).length : 0

  return (
    <div className="glass mb-4 flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2">
      <CalendarDays className="h-4 w-4 text-primary" />
      <Button variant="outline" size="sm" className="h-8 w-8 p-0" aria-label="Previous day" disabled={date <= min} onClick={() => go(addDays(date, -1))}>
        <ChevronLeft className="h-4 w-4" />
      </Button>
      <Input
        type="date"
        aria-label="Schedule date"
        className="h-8 w-[150px]"
        min={min}
        max={horizon.end}
        value={date}
        onChange={(e) => e.target.value && go(e.target.value)}
      />
      <Button variant="outline" size="sm" className="h-8 w-8 p-0" aria-label="Next day" disabled={date >= horizon.end} onClick={() => go(addDays(date, 1))}>
        <ChevronRight className="h-4 w-4" />
      </Button>
      <Button variant="ghost" size="sm" className="h-8 text-xs" disabled={date === today} onClick={() => go(today)}>Today</Button>
      <span className="text-sm font-semibold">{fmtDayLong(date)}</span>
      {date < today && (
        <Badge variant="secondary" title="Past days show the schedules saved for them and can't be changed">
          <History className="h-3 w-3" /> Past · view only
        </Badge>
      )}
      {online && canWrite && date >= today && (
        published === 0 ? (
          <Badge variant="warning" title="Agents, team leaders and operations can't see this day until it's published">Draft</Badge>
        ) : published >= agentCount ? (
          <Badge variant="success"><CheckCircle2 className="h-3 w-3" /> Published</Badge>
        ) : (
          <Badge variant="warning" title="Some agents' schedules for this day aren't published yet">Published for {published}/{agentCount}</Badge>
        )
      )}
      {online && canWrite && pending > 0 && date >= today && (
        <Badge variant="warning" title="You changed these agents' published schedules. They still see the old version; publish to send the change. Each agent and their team leader get one notification.">
          {pending} change{pending === 1 ? "" : "s"} not published
        </Badge>
      )}
      {online && !canWrite && <Badge variant="secondary">Published schedules</Badge>}
      <span className="ml-auto text-xs text-muted-foreground">
        Past year and {extended ? "generated through" : "next 3 months"}: {fmtDay(min)} – {fmtDay(horizon.end)}
      </span>
      {canWrite && (
        <Button
          variant="outline"
          size="sm"
          className="h-8"
          disabled={!online}
          title={online ? "Create draft schedules for future weeks — only schedulers see them until they're published" : "Generating needs the server connection"}
          onClick={() => setGenerating(true)}
        >
          <CalendarPlus className="h-3.5 w-3.5" /> Generate
        </Button>
      )}
      {canPublish && (
        <Button
          size="sm"
          className="h-8"
          disabled={!online}
          title={online ? "Publish schedules so agents and their team leaders can see them" : "Publishing needs the server connection"}
          onClick={() => setPublishing(true)}
        >
          <Send className="h-3.5 w-3.5" /> Publish
        </Button>
      )}
      {generating && (
        <GenerateDialog
          canPublish={canPublish}
          onClose={() => setGenerating(false)}
          onPublish={(range) => {
            setGenerating(false)
            setPublishing(range)
          }}
        />
      )}
      {publishing && <PublishDialog date={date} initial={publishing === true ? undefined : publishing} onClose={() => setPublishing(false)} />}
    </div>
  )
}

const GENERATE_WEEKS = [4, 8, 13, 26, MAX_GENERATE_WEEKS]

/** Generate draft schedules from today through a chosen number of weeks or date. */
function GenerateDialog({ canPublish, onClose, onPublish }: { canPublish: boolean; onClose: () => void; onPublish: (range: { start: string; end: string }) => void }) {
  const queryClient = useQueryClient()
  const today = localISODate()
  const max = addDays(today, MAX_GENERATE_WEEKS * 7 - 1)
  const [choice, setChoice] = useState<number | "until">(13)
  const [until, setUntil] = useState(addDays(today, 13 * 7 - 1))
  const [step, setStep] = useState<string | null>(null)
  const [result, setResult] = useState<GenerateResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const end = choice === "until" ? until : addDays(today, choice * 7 - 1)
  const valid = !!end && end >= today && end <= max

  async function run() {
    setError(null)
    try {
      setResult(await generateSchedules(today, end, { onProgress: setStep }))
      void queryClient.invalidateQueries({ queryKey: ["schedule-horizon"] })
      void queryClient.invalidateQueries({ queryKey: ["schedule-range"] })
    } catch (e) {
      setError((e as { message?: string }).message ?? "Generating failed")
    } finally {
      setStep(null)
    }
  }

  return (
    <Dialog
      open
      onClose={step ? () => {} : onClose}
      title="Generate schedules"
      description="Creates a draft schedule for every agent and day from their shift patterns and work rules (week offs included). Drafts are only visible to schedulers — agents, team leaders and operations see them once they're published."
      footer={
        result ? (
          <>
            <Button variant="outline" onClick={onClose}>Done</Button>
            {canPublish && (
              <Button onClick={() => onPublish({ start: result.start, end: result.end })}>
                <Send className="h-4 w-4" /> Publish these…
              </Button>
            )}
          </>
        ) : (
          <>
            <Button variant="outline" onClick={onClose} disabled={!!step}>Cancel</Button>
            <Button onClick={() => void run()} disabled={!valid || !!step}>
              {step ? <Loader2 className="h-4 w-4 animate-spin" /> : <CalendarPlus className="h-4 w-4" />} Generate
            </Button>
          </>
        )
      }
    >
      {result ? (
        <div role="status" className="space-y-1 rounded-lg border border-emerald-500/40 p-3 text-sm">
          <p className="flex items-center gap-1.5 font-semibold text-emerald-600 dark:text-emerald-400">
            <CheckCircle2 className="h-4 w-4" /> Generated {fmtDay(result.start)} – {fmtDay(result.end)}
          </p>
          <p>
            {result.created
              ? `${result.created.toLocaleString()} draft schedule${result.created === 1 ? "" : "s"} created.`
              : "Every day in this range already had a schedule — nothing new to create."}{" "}
            Days that already had a schedule were kept as they are.
          </p>
          <p className="text-muted-foreground">
            Agents, team leaders and operations can't see the drafts yet{canPublish ? " — publish them when they're ready." : " — a scheduler with publish rights needs to publish them."}
          </p>
        </div>
      ) : (
        <div className="space-y-3 text-sm">
          <fieldset className="space-y-1.5">
            <legend className="mb-1 text-xs font-semibold uppercase text-muted-foreground">Generate until</legend>
            {GENERATE_WEEKS.map((w) => (
              <label key={w} className={cn("flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2", choice === w && "border-primary/60 bg-primary/5")}>
                <input type="radio" name="generate-range" className="accent-primary" checked={choice === w} onChange={() => setChoice(w)} />
                Next {w} weeks · {fmtDay(today)} – {fmtDay(addDays(today, w * 7 - 1))}
              </label>
            ))}
            <label className={cn("flex cursor-pointer flex-wrap items-center gap-2 rounded-md border px-3 py-2", choice === "until" && "border-primary/60 bg-primary/5")}>
              <input type="radio" name="generate-range" className="accent-primary" checked={choice === "until"} onChange={() => setChoice("until")} />
              Until a date
              <Input
                type="date"
                aria-label="Generate until"
                className="ml-auto h-8 w-[150px]"
                min={today}
                max={max}
                value={until}
                onFocus={() => setChoice("until")}
                onChange={(e) => {
                  setChoice("until")
                  setUntil(e.target.value)
                }}
              />
            </label>
          </fieldset>
          {!valid && <p role="alert" className="text-xs text-destructive">Pick a date from today up to {fmtDay(max)} ({MAX_GENERATE_WEEKS} weeks ahead).</p>}
          {step && <p role="status" className="flex items-center gap-1.5 text-xs text-primary"><Loader2 className="h-3 w-3 animate-spin" /> {step}</p>}
          {error && <p role="alert" className="text-xs text-destructive">✕ {error}</p>}
        </div>
      )}
    </Dialog>
  )
}

type RangeId = "day" | "week" | "4w" | "all" | "custom"

function PublishDialog({ date, initial, onClose }: { date: string; initial?: { start: string; end: string }; onClose: () => void }) {
  const queryClient = useQueryClient()
  const today = localISODate()
  const horizon = useScheduleHorizon()
  const extended = horizon.end !== scheduleHorizon(today).end
  const ws = schedulingWeekStart(date)
  const ranges: { id: RangeId; label: string; start: string; end: string }[] = [
    { id: "day", label: `This day · ${fmtDay(date)}`, start: date, end: date },
    { id: "week", label: `This week · ${fmtDay(ws)} – ${fmtDay(addDays(ws, 6))}`, start: ws, end: addDays(ws, 6) },
    { id: "4w", label: `Next 4 weeks · ${fmtDay(today)} – ${fmtDay(addDays(today, 27))}`, start: today, end: addDays(today, 27) },
    { id: "all", label: `${extended ? "Everything generated" : "All 3 months"} · ${fmtDay(horizon.start)} – ${fmtDay(horizon.end)}`, start: horizon.start, end: horizon.end },
  ]
  const [choice, setChoice] = useState<RangeId>(initial ? "custom" : "all")
  const [custom, setCustom] = useState(initial ?? { start: date, end: addDays(date, 6) })
  const [note, setNote] = useState("")
  const [step, setStep] = useState<string | null>(null)
  const [result, setResult] = useState<PublishResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const range = choice === "custom" ? custom : ranges.find((r) => r.id === choice)!
  const valid = range.start <= range.end

  async function run() {
    setError(null)
    try {
      const res = await publishSchedules(range.start, range.end, { note, onProgress: setStep })
      setResult(res)
      void queryClient.invalidateQueries({ queryKey: ["schedule-range"] })
      void queryClient.invalidateQueries({ queryKey: ["my-schedule"] })
    } catch (e) {
      setError((e as { message?: string }).message ?? "Publishing failed")
    } finally {
      setStep(null)
    }
  }

  return (
    <Dialog
      open
      onClose={step ? () => {} : onClose}
      title="Publish schedules"
      description="Once published, agents see their own schedule and team leaders and operations see the team's. Changes you make afterwards wait until you publish again; then each agent and their team leader get one notification with what changed."
      footer={
        result ? (
          <Button onClick={onClose}>Done</Button>
        ) : (
          <>
            <Button variant="outline" onClick={onClose} disabled={!!step}>Cancel</Button>
            <Button onClick={() => void run()} disabled={!valid || !!step}>
              {step ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />} Publish
            </Button>
          </>
        )
      }
    >
      {result ? (
        <div role="status" className="space-y-1 rounded-lg border border-emerald-500/40 p-3 text-sm">
          <p className="flex items-center gap-1.5 font-semibold text-emerald-600 dark:text-emerald-400">
            <CheckCircle2 className="h-4 w-4" /> Published {fmtDay(result.start)} – {fmtDay(result.end)}
          </p>
          <p>
            {result.published.toLocaleString()} agent-day{result.published === 1 ? "" : "s"} published ({result.days} day{result.days === 1 ? "" : "s"} · {result.agents} agent{result.agents === 1 ? "" : "s"})
            {(result.updated ?? 0) > 0 && ` · ${result.updated!.toLocaleString()} updated with your changes`}
            {result.unchanged > 0 && ` · ${result.unchanged.toLocaleString()} already published, unchanged`}
          </p>
          {result.created > 0 && <p className="text-muted-foreground">{result.created.toLocaleString()} schedules nobody had opened were created from their shift patterns first.</p>}
          <p className="text-muted-foreground">
            {result.notified ? `${result.notified} agent/team-leader login${result.notified === 1 ? "" : "s"} notified.` : "Nobody to notify — no agent or team-leader logins are linked to these schedules."}
          </p>
        </div>
      ) : (
        <div className="space-y-3 text-sm">
          <fieldset className="space-y-1.5">
            <legend className="mb-1 text-xs font-semibold uppercase text-muted-foreground">Dates</legend>
            {[...ranges, { id: "custom" as const, label: "Custom range", start: "", end: "" }].map((r) => (
              <label key={r.id} className={cn("flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2", choice === r.id && "border-primary/60 bg-primary/5")}>
                <input type="radio" name="publish-range" className="accent-primary" checked={choice === r.id} onChange={() => setChoice(r.id)} />
                {r.label}
              </label>
            ))}
          </fieldset>
          {choice === "custom" && (
            <div className="flex items-center gap-2">
              <Input type="date" aria-label="Publish from" className="h-8" value={custom.start} onChange={(e) => setCustom({ ...custom, start: e.target.value })} />
              <span className="text-muted-foreground">to</span>
              <Input type="date" aria-label="Publish to" className="h-8" value={custom.end} onChange={(e) => setCustom({ ...custom, end: e.target.value })} />
            </div>
          )}
          <Input placeholder="Note for the audit log (optional)" value={note} maxLength={255} onChange={(e) => setNote(e.target.value)} />
          <p className="text-xs text-muted-foreground">
            Days nobody has opened yet are published as their shift-pattern defaults. Days already published are sent again only if you changed them; agents see those changes once you publish.
          </p>
          {step && <p role="status" className="flex items-center gap-1.5 text-xs text-primary"><Loader2 className="h-3 w-3 animate-spin" /> {step}</p>}
          {error && <p role="alert" className="text-xs text-destructive">✕ {error}</p>}
        </div>
      )}
    </Dialog>
  )
}
