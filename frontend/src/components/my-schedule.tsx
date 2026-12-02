import { useQuery } from "@tanstack/react-query"
import { useState } from "react"
import { CalendarCheck } from "lucide-react"

import { ExportButton } from "@/components/export-button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { api } from "@/lib/api"
import { lanes } from "@/lib/domain/channelPlanner"
import { ACTIVITY_BY_ID, CHANNEL_BY_ID, fmtHM } from "@/lib/domain/channels"
import { addDays, datesBetween, fmtDay, localISODate, scheduleHorizon, schedulingWeekStart } from "@/lib/domain/horizon"
import { OT_BREAK_COLOR, otBreakRuleOf, otBreaksFor, type OtBreakRule } from "@/lib/domain/otBreaks"
import type { Row } from "@/lib/export"
import { dayStatus } from "@/lib/performanceReport"
import { useScheduleHorizon } from "@/lib/schedulePublish"
import type { ServerDayPlan } from "@/lib/scheduleSync"
import { dayFromServer, useScheduleSync } from "@/lib/scheduleSync"
import { cn } from "@/lib/utils"
import { useAuth } from "@/store/auth"
import { useWfm } from "@/store/wfm"

export type PublishedDay = ServerDayPlan & { plan_date: string }

/** One row per published day, for the agent's own export. */
export function scheduleExportRows(days: PublishedDay[], otRule?: OtBreakRule): Row[] {
  return days.map((d) => {
    const day = dayFromServer(d)
    const status = dayStatus(day)
    const off = status !== "Working"
    const blocks = (xs: { start: number; end: number }[], label: (x: never) => string) =>
      xs.map((x) => `${label(x as never)} ${fmtHM(x.start)}–${fmtHM(x.end)}`).join("; ")
    return {
      Date: d.plan_date,
      Status: status,
      "Shift start": off ? "" : fmtHM(d.shift_start),
      "Shift end": off ? "" : fmtHM(d.shift_end),
      Channels: off ? "" : lanes(d.channels).map(([c, s, e]) => `${CHANNEL_BY_ID[c].label} ${fmtHM(s)}–${fmtHM(e)}`).join("; "),
      Breaks: off ? "" : blocks(d.breaks, (b: { label: string; type: string }) => b.label || b.type),
      Activities: blocks(d.activities, (a: { type: keyof typeof ACTIVITY_BY_ID }) => ACTIVITY_BY_ID[a.type]?.label ?? a.type),
      Overtime: blocks(d.overtime, (o: { channel: keyof typeof CHANNEL_BY_ID }) => CHANNEL_BY_ID[o.channel].label),
      "OT breaks": blocks(otBreaksFor(d.overtime, otRule), (b: { paid: boolean }) => (b.paid ? "OT break (paid)" : "OT break (unpaid)")),
    }
  })
}

/** An agent's published days for the next 3 months (or as far as schedules
 *  have been generated): a signed-in agent's own
 *  (GET /scheduling/my-schedule), or — for staff previewing the Agent view —
 *  that roster agent's, exactly as the agent sees them. */
export function usePublishedDays(agentId: string, range?: { start: string; end: string } | null) {
  const user = useAuth((s) => s.user)
  const status = useScheduleSync((s) => s.status)
  const staff = !!user && (user.is_superuser || user.permission_codes.includes("employee:read"))
  const horizon = useScheduleHorizon()
  const { start, end } = range ?? horizon
  const online = status !== "idle" && status !== "offline"
  const query = useQuery({
    queryKey: ["my-schedule", staff ? agentId : "me", start, end],
    queryFn: async () => {
      if (staff) return (await api.get(`/scheduling/agent-schedule/${agentId}`, { params: { start, end } })).data.data as PublishedDay[]
      return ((await api.get("/scheduling/my-schedule", { params: { start, end } })).data.data as { days: PublishedDay[] }).days
    },
    enabled: online && !!user && start <= end,
    refetchInterval: 30_000,
  })
  return { ...query, online, start, end }
}

type Period = "week" | "upcoming" | "past4" | "past13" | "custom"
/** Longest custom period (the server's limit for one request). */
const MAX_DAYS = 380

/** An agent's published schedule: the next 3 months, or past weeks to look back
 *  at what they worked (see usePublishedDays). */
export function MySchedule({ agentId, onOpenDate, defaultPeriod = "upcoming" }: { agentId: string; onOpenDate: (date: string) => void; defaultPeriod?: "week" | "upcoming" }) {
  const today = localISODate()
  const workCompliance = useWfm((s) => s.workCompliance)
  const otRule = otBreakRuleOf(workCompliance)
  const [period, setPeriod] = useState<Period>(defaultPeriod)
  const [week, setWeek] = useState(() => schedulingWeekStart(today))
  const [custom, setCustom] = useState({ start: addDays(today, -30), end: addDays(today, -1) })
  const range =
    period === "week" ? { start: week, end: addDays(week, 6) }
    : period === "past4" ? { start: addDays(today, -28), end: addDays(today, -1) }
    : period === "past13" ? { start: addDays(today, -91), end: addDays(today, -1) }
    : period === "custom" ? custom
    : null
  const customProblem = period !== "custom" ? null
    : !custom.start || !custom.end ? "Pick both dates"
    : custom.start > custom.end ? "The end date is before the start"
    : datesBetween(custom.start, custom.end).length > MAX_DAYS ? `Pick at most ${MAX_DAYS} days`
    : null
  const { data, isLoading, isError, online, start, end } = usePublishedDays(agentId, customProblem ? { start: today, end: addDays(today, -1) } : range)
  const past = end < today
  const weeks = new Map<string, { date: string; day?: PublishedDay }[]>()
  const entries = period === "week"
    ? datesBetween(start, end).map((date) => ({ date, day: (data ?? []).find((d) => d.plan_date === date) }))
    : (data ?? []).map((day) => ({ date: day.plan_date, day }))
  for (const entry of entries) {
    const key = schedulingWeekStart(entry.date)
    weeks.set(key, [...(weeks.get(key) ?? []), entry])
  }

  return (
    <Card className="glass mb-4">
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2"><CalendarCheck className="h-4 w-4 text-primary" /> My schedule — {
              period === "week" ? "week · Sunday–Saturday"
              : period === "upcoming" ? (end === scheduleHorizon(today).end ? "next 3 months" : `through ${fmtDay(end)}`)
              : period === "past4" ? "last 4 weeks" : period === "past13" ? "last 3 months" : "custom dates"}</CardTitle>
            <p className="mt-1 text-xs text-muted-foreground">
              {customProblem ?? `${fmtDay(start)} – ${fmtDay(end)} · ${past ? "what was published for you then" : "published shifts only. You get a pop-up whenever one of them changes."}`}
            </p>
          </div>
          {!!data?.length && <ExportButton label="Export my schedule" filename={`my-schedule-${start}-to-${end}`} sheets={() => [{ name: "My schedule", rows: scheduleExportRows(data, otRule) }]} />}
        </div>
        <div role="group" aria-label="Schedule period" className="mt-2 flex flex-wrap items-center gap-1.5">
          {([["week", "This week"], ["upcoming", "Upcoming"], ["past4", "Last 4 weeks"], ["past13", "Last 3 months"], ["custom", "Custom dates"]] as const).map(([id, label]) => (
            <button key={id} type="button" aria-pressed={period === id} onClick={() => { if (id === "week") setWeek(schedulingWeekStart(today)); setPeriod(id) }}
              className={cn("rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                period === id ? "border-primary bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground")}>
              {label}
            </button>
          ))}
          {period === "week" && <span className="flex gap-1">
            <button type="button" className="rounded border px-2 py-1 text-xs" onClick={() => setWeek(addDays(week, -7))}>Previous week</button>
            <button type="button" className="rounded border px-2 py-1 text-xs" onClick={() => setWeek(schedulingWeekStart(today))}>Current week</button>
            <button type="button" className="rounded border px-2 py-1 text-xs" onClick={() => setWeek(addDays(week, 7))}>Next week</button>
          </span>}
          {period === "custom" && (
            <span className="flex items-center gap-1.5">
              <Input type="date" aria-label="Schedule from" className="h-7 w-[140px] text-xs" value={custom.start} onChange={(e) => setCustom({ ...custom, start: e.target.value })} />
              <span className="text-xs text-muted-foreground">to</span>
              <Input type="date" aria-label="Schedule to" className="h-7 w-[140px] text-xs" value={custom.end} onChange={(e) => setCustom({ ...custom, end: e.target.value })} />
            </span>
          )}
        </div>
      </CardHeader>
      <CardContent>
        {!online ? (
          <p className="text-sm text-muted-foreground">Connecting to the server to load your published schedule…</p>
        ) : isLoading ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : isError ? (
          <p role="alert" className="text-sm text-destructive">Could not load your published schedule. Please try again.</p>
        ) : !data?.length && period !== "week" ? (
          <p className="text-sm text-muted-foreground">{customProblem ? "Pick a valid period above." : past ? "Nothing was published for you in this period." : "No published schedule yet — it appears here as soon as your scheduler publishes it."}</p>
        ) : (
          <div className="space-y-3">
            {[...weeks].map(([ws, days]) => (
              <div key={ws}>
                <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Week of {fmtDay(ws)}</p>
                <ul className="divide-y rounded-lg border">
                  {days.map(({ date, day: d }) => {
                    if (!d) return <li key={date} className="flex gap-3 px-3 py-2 text-xs text-muted-foreground">
                      <span className="w-24 font-semibold">{fmtDay(date)}{date === today && " · today"}</span>
                      <span>No published schedule</span>
                    </li>
                    // A whole day off / leave / absence replaces the shift.
                    const allDay = d.activities.find((x) => ACTIVITY_BY_ID[x.type]?.fullShift && x.start <= d.shift_start && x.end >= d.shift_end)
                    return (
                    <li key={d.plan_date}>
                      <button
                        type="button"
                        onClick={() => onOpenDate(d.plan_date)}
                        className={cn("flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-left text-xs hover:bg-accent", d.plan_date === today && "bg-primary/5")}
                      >
                        <span className={cn("w-24 font-semibold", d.plan_date === today && "text-primary")}>{fmtDay(d.plan_date)}{d.plan_date === today && " · today"}</span>
                        {allDay ? (
                          <span className="rounded px-2 py-0.5 font-semibold text-white" style={{ background: ACTIVITY_BY_ID[allDay.type].color }}>
                            {ACTIVITY_BY_ID[allDay.type].label} — not working{allDay.note && allDay.note !== ACTIVITY_BY_ID[allDay.type].label ? ` · ${allDay.note}` : ""}
                          </span>
                        ) : (
                        <>
                        <span className="w-24 font-semibold tabular-nums">{fmtHM(d.shift_start)}–{fmtHM(d.shift_end)}</span>
                        <span className="flex flex-wrap gap-1">
                          {lanes(d.channels).map(([ch, s, e]) => (
                            <span key={`${ch}${s}`} className="rounded px-1.5 py-0.5 tabular-nums text-white" style={{ background: CHANNEL_BY_ID[ch].color }}>
                              {CHANNEL_BY_ID[ch].label} {fmtHM(s)}–{fmtHM(e)}
                            </span>
                          ))}
                          {[...d.breaks].sort((x, y) => x.start - y.start).map((b) => (
                            <span key={b.id} className="rounded bg-amber-500/15 px-1.5 py-0.5 tabular-nums text-amber-700 dark:text-amber-400">
                              {b.label || (b.type === "lunch" ? "Lunch" : "Break")} {fmtHM(b.start)}
                            </span>
                          ))}
                          {d.activities.map((x) => (
                            <span key={x.id} className="rounded px-1.5 py-0.5 tabular-nums text-white" style={{ background: ACTIVITY_BY_ID[x.type].color }}>
                              {ACTIVITY_BY_ID[x.type].label} {fmtHM(x.start)}–{fmtHM(x.end)}
                            </span>
                          ))}
                          {d.overtime.map((o) => (
                            <span key={o.id} className="rounded border px-1.5 py-0.5 tabular-nums" style={{ borderColor: CHANNEL_BY_ID[o.channel].color, color: CHANNEL_BY_ID[o.channel].color }}>
                              OT {CHANNEL_BY_ID[o.channel].label} {fmtHM(o.start)}–{fmtHM(o.end)}
                            </span>
                          ))}
                          {otBreaksFor(d.overtime, otRule).map((b) => (
                            <span key={b.id} className={cn("rounded border px-1.5 py-0.5 tabular-nums", !b.paid && "border-dashed")} style={{ borderColor: OT_BREAK_COLOR, color: OT_BREAK_COLOR }}>
                              OT break {fmtHM(b.start)}–{fmtHM(b.end)}{b.paid ? " · paid" : ""}
                            </span>
                          ))}
                        </span>
                        </>
                        )}
                      </button>
                    </li>
                    )
                  })}
                </ul>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  )
}
