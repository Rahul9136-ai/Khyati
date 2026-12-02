import { create } from "zustand"
import { persist } from "zustand/middleware"

import { addDays as addDaysDate, TODAY, ymd } from "@/lib/domain/dates"
import { otBreakRuleOf } from "@/lib/domain/otBreaks"
import { backtest, generate } from "@/lib/domain/forecast"
import type { ActualRow } from "@/lib/domain/history"
import {
  ACCESS_RANK,
  DEFAULT_PERMISSIONS,
  effectiveLevel,
  type AccessLevel,
  type ModuleId,
  type PermissionMatrix,
  type Role,
} from "@/lib/domain/roles"
import { seedExceptions, type AdherenceException, type ExceptionStatus } from "@/lib/domain/adherence"
import { computeAlerts, type WfmAlert } from "@/lib/domain/alerts"
import {
  DEFAULT_DATA_SOURCES,
  defaultProfile,
  describeChanges,
  isTerminated,
  valueAsOf,
  type DataSource,
  type DataSourceKind,
  type EmployeeChange,
  type EmployeeProfile,
} from "@/lib/domain/employeeProfile"
import type { ExternalFactor, NewFactor } from "@/lib/domain/externalFactors"
import type { DriverValue, ForecastDriver, NewDriver, ParsedDriverSeries } from "@/lib/domain/drivers"
import type { PublishedForecast, TargetId } from "@/lib/domain/publishedForecast"
import type { SeasonalDistribution } from "@/lib/domain/seasonalDistribution"
import { DEFAULT_TARGETS } from "@/lib/domain/publishedForecast"
import type { ScheduleAddition } from "@/lib/domain/autoschedule"
import { evaluatePtoRequest } from "@/lib/domain/ptoRules"
import {
  DEFAULT_RULE_STATE,
  DEFAULT_THRESHOLDS,
  PIPELINE,
  RULES,
  THRESHOLD_META,
  type RuleState,
  type Thresholds,
} from "@/lib/domain/automation"
import { effectiveSegments, optimiseBreaks, type BreakOverrides } from "@/lib/domain/breaks"
import {
  ACTIVITY_BY_ID,
  agentDay,
  fmtHM,
  toMins,
  withOvertimeAdded,
  type ActivityPlan,
  type ActivitySegment,
  type ChannelPlan,
  type ChannelSegment,
  type OvertimePlan,
} from "@/lib/domain/channels"
import { addDays, localISODate } from "@/lib/domain/horizon"
import { liveMinute, liveSecs, scheduledAux } from "@/lib/domain/liveState"
import { LABOUR_LAW_BY_CODE, type LawOverrides } from "@/lib/domain/labourLaw"
import { buildPlan, summarisePlan } from "@/lib/domain/planning"
import { fixColourClashes, nextFreeColour } from "@/lib/domain/colours"
import { DEFAULT_CHANNELS, effectiveLobs, placeOf, uniqueId, type Lob } from "@/lib/domain/lob"
import type { Scenario } from "@/lib/domain/scenario"
import { AGENTS, forecastFor, inAdherence, makeRTA, QUEUES, SHRINKAGE, TEAMS } from "@/lib/domain/seed"
import { recommendSkillChanges } from "@/lib/domain/skillRecommend"
import { DEFAULT_SHIFT_PATTERNS, shiftStringFor, type BreakSegment, type ShiftPattern } from "@/lib/domain/shiftPatterns"
import type { Agent, Queue, RtaEntry } from "@/lib/domain/types"
import {
  DEFAULT_WORK_COMPLIANCE,
  DEFAULT_WORK_RULES,
  describeWeekOff,
  isOffOn,
  parseWorkRulePatternId,
  WEEK_OFF_ID,
  workRulePattern,
  workRulePatternId,
  type WeekOffMode,
  type WorkCompliance,
  type WorkRule,
} from "@/lib/domain/workRules"

export interface NewAgent {
  name: string
  skills: string[]
  shiftPatternId: string
  team: string
}

export interface NewQueue {
  name: string
  color: string
  aht: number
  slTarget: number
  targetTime: number
  /** Where it goes in the LOB → Channel → Queue tree (default: the first LOB's first channel). */
  lobId?: string
  channel?: string
}

export type UserStatus = "Active" | "Invited"
export interface WfmUser {
  id: string
  name: string
  email: string
  role: Role
  status: UserStatus
}

export type SwapStatus = "Auto-Approved" | "Pending" | "Approved" | "Denied"
export interface SwapRequest {
  id: string
  fromAgentId: string
  toAgentId: string
  /** Volume-weighted SL delta across affected queues if the swap is applied (negative = SL drops). */
  slImpact: number
  status: SwapStatus
  /** Whether the shift exchange has been written to the roster. */
  applied: boolean
  ts: number
}

export type PtoStatus = "Pending" | "Auto-Approved" | "Approved" | "Denied"
export interface PtoRequest {
  id: string
  agentId: string
  type: string
  from: string
  to: string
  days: number
  status: PtoStatus
}

// Broadcast messages (Team Leader / WFM Manager → agent, team, or everyone).
// Pop up on screen for the recipient(s) rather than sitting in the passive
// notifications bell — see components/layout/message-popup.tsx.
export type MessageAudience = "agent" | "team" | "all"
export interface TeamMessage {
  id: string
  fromName: string
  fromRole: Role
  audience: MessageAudience
  agentId?: string // audience === "agent"
  team?: string // audience === "team"
  text: string
  urgent: boolean
  ts: number
  /** Viewer keys ("agent:<id>" or "role:<Role>") that have acknowledged it. */
  dismissedBy: string[]
}

// RTA skill re-balancing: system-generated recommendation to move an agent's
// skill from a surplus queue to a short one, live until a WFM Manager AND an
// Operations Manager have both signed off — see lib/domain/skillRecommend.ts.
export type SkillChangeStatus = "Pending" | "Rejected" | "Applied"
export interface SkillChangeRecommendation {
  id: string
  agentId: string
  agentName: string
  fromQueueId: string
  fromQueueName: string
  toQueueId: string
  toQueueName: string
  reason: string
  generatedAt: number
  status: SkillChangeStatus
  wfmApprovedBy?: string
  opsApprovedBy?: string
}

const skillLabel = (id: string, queues: Queue[]) => queues.find((q) => q.id === id)?.name ?? id

const MAX_CHANGES = 3000
const changeEntry = (by: string, agent: Agent, action: EmployeeChange["action"], detail: string): EmployeeChange => ({
  id: uid(), agentId: agent.id, name: agent.name, at: Date.now(), by, action, detail,
})

type EmploymentSlices = Pick<WfmState, "agents" | "rta" | "employeeProfiles" | "formerEmployees" | "employeeChanges" | "auditLog" | "queues">

/** Takes everyone past their last working day off the roster and the real-time
 *  board (they move to formerEmployees), and puts back anyone whose end date
 *  was cleared or moved later. Returns only the slices that changed. */
function settle(s: EmploymentSlices, today: string, by: string): Partial<EmploymentSlices> {
  const leaving = s.agents.filter((a) => {
    const p = s.employeeProfiles[a.id]
    return p && isTerminated(p, today)
  })
  const returning = Object.values(s.formerEmployees).filter((a) => {
    const p = s.employeeProfiles[a.id]
    return !p || !isTerminated(p, today)
  })
  if (!leaving.length && !returning.length) return {}
  const gone = new Set(leaving.map((a) => a.id))
  const formerEmployees = { ...s.formerEmployees }
  for (const a of returning) delete formerEmployees[a.id]
  for (const a of leaving) formerEmployees[a.id] = a
  const campaign = (a: Agent) => {
    const p = s.employeeProfiles[a.id]
    const org = p ? valueAsOf(p.organization, p.endDate ?? today)?.value : undefined
    return `${org ?? a.team} · ${a.skills.map((sk) => skillLabel(sk, s.queues)).join(", ")}`
  }
  const changes = [
    ...leaving.map((a) => changeEntry(by, a, "Exited", `Removed from ${campaign(a)} after last working day ${s.employeeProfiles[a.id]!.endDate}`)),
    ...returning.map((a) => changeEntry(by, a, "Rehired", `Back on ${campaign(a)}`)),
  ]
  return {
    agents: [...s.agents.filter((a) => !gone.has(a.id)), ...returning],
    rta: [...s.rta.filter((r) => !gone.has(r.id)), ...returning.map((a) => ({ id: a.id, actual: "OFFLINE", scheduled: "AVAIL", secs: 0, since: Date.now() }))],
    formerEmployees,
    employeeChanges: [...changes, ...s.employeeChanges].slice(0, MAX_CHANGES),
    auditLog: [...changes.map((c) => entry(by, "Employee", c.action === "Exited" ? "Employee exited" : "Employee rehired", `${c.name} · ${c.detail}`)), ...s.auditLog],
  }
}

// Exchange two agents' shifts (and their linked break patterns) on the roster.
function swapShifts(agents: Agent[], idA: string, idB: string): Agent[] {
  const a = agents.find((x) => x.id === idA)
  const b = agents.find((x) => x.id === idB)
  if (!a || !b) return agents
  return agents.map((x) =>
    x.id === idA
      ? { ...x, shift: b.shift, shiftPatternId: b.shiftPatternId }
      : x.id === idB
        ? { ...x, shift: a.shift, shiftPatternId: a.shiftPatternId }
        : x,
  )
}
const slugify = (name: string) => name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "")

export type AuditCategory = "Employee" | "Schedule" | "Forecast" | "Real-Time" | "Config" | "PTO"
export interface AuditEntry {
  id: string
  ts: number // epoch ms
  user: string
  category: AuditCategory
  action: string
  detail: string
}

const uid = () => Math.random().toString(36).slice(2, 9)

/** Store-ready form of one agent's edited day (see dayToPatch in lib/domain/channels). */
export interface AgentDayPatch {
  shift: string
  breaks: BreakSegment[]
  channels: ChannelSegment[]
  overtime: ChannelSegment[]
  activities: ActivitySegment[]
}

/** One date's schedule — everything the Scheduling timeline edits for that day.
 *  The selected date lives in the store's top-level slices (agents' shifts,
 *  breakOverrides, channelPlan, overtimePlan, activityPlan); other dates are
 *  parked in `dayStore` until selected. */
export interface DaySlices {
  /** agentId → "HH:MM–HH:MM"; missing = the agent's shift-pattern default. */
  shifts: Record<string, string>
  breakOverrides: BreakOverrides
  channelPlan: ChannelPlan
  overtimePlan: OvertimePlan
  activityPlan: ActivityPlan
}

/** Days kept in `dayStore` after they've passed (for a look back). */
const DAY_STORE_KEEP_PAST_DAYS = 14

/** An agent's default shift for a date nobody has edited: their shift pattern's times. */
export function baseShiftFor(agent: Agent, patterns: ShiftPattern[]): string {
  const p = agent.shiftPatternId ? patterns.find((x) => x.id === agent.shiftPatternId) : undefined
  return p ? shiftStringFor(p) : agent.shift
}

type ScheduleSlicesState = Pick<
  WfmState,
  "scheduleDate" | "dayStore" | "agents" | "shiftPatterns" | "breakOverrides" | "channelPlan" | "overtimePlan" | "activityPlan"
>

/** The schedule for any date — the live slices for the selected date, the
 *  parked copy for one that's been opened before, else pattern defaults. */
export function scheduleForDate(s: ScheduleSlicesState, date: string) {
  if (date === s.scheduleDate) {
    return { agents: s.agents, breakOverrides: s.breakOverrides, channelPlan: s.channelPlan, overtimePlan: s.overtimePlan, activityPlan: s.activityPlan }
  }
  const d = s.dayStore[date]
  const agents = s.agents.map((a) => ({ ...a, shift: d?.shifts[a.id] ?? baseShiftFor(a, s.shiftPatterns) }))
  return {
    agents,
    breakOverrides: d?.breakOverrides ?? {},
    channelPlan: d?.channelPlan ?? {},
    overtimePlan: d?.overtimePlan ?? {},
    activityPlan: d?.activityPlan ?? weekOffActivities(agents, date),
  }
}

/** Scheduling configuration shared through the server (GET/PUT /scheduling/settings). */
export interface ServerSettings {
  workRules: WorkRule[]
  workCompliance: WorkCompliance
  /** Ordinary shift patterns (work-rule ones are generated from the rules). */
  shiftPatterns: ShiftPattern[]
  /** agentId → their pattern (incl. "wr:<rule>@HH:MM") and week off. */
  agentRules: Record<string, { shiftPatternId?: string | null; weekOff?: number[] | null; weekOffMode?: WeekOffMode | null }>
}

/** Shift patterns with every work-rule pattern an agent uses (re)generated from
 *  the current rules, and ones nobody uses any more dropped. */
function withRulePatterns(patterns: ShiftPattern[], agents: Agent[], rules: WorkRule[]): ShiftPattern[] {
  const used = new Map<string, ShiftPattern>()
  for (const a of agents) {
    const ref = parseWorkRulePatternId(a.shiftPatternId)
    const rule = ref && rules.find((r) => r.id === ref.ruleId)
    if (rule && ref && !used.has(a.shiftPatternId!)) used.set(a.shiftPatternId!, workRulePattern(rule, ref.start))
  }
  return [...patterns.filter((p) => !parseWorkRulePatternId(p.id)), ...used.values()]
}

/** A date nobody has edited yet: agents whose work rule has it as a week off
 *  get a full-shift "Week off". */
function weekOffActivities(agents: Agent[], date: string): ActivityPlan {
  const plan: ActivityPlan = {}
  for (const a of agents) {
    if (!isOffOn(a.weekOff, a.weekOffMode, date)) continue
    const [s, e] = a.shift.split("–").map((t) => toMins(t))
    plan[a.id] = [{ id: WEEK_OFF_ID, type: "off", start: s, end: e, note: "Week off" }]
  }
  return plan
}

/** The schedule slices after writing many agents' days — shared by local edits
 *  (updateAgentDays) and server sync (applyServerDays). */
function dayPatchSlices(
  s: Pick<WfmState, "agents" | "breakOverrides" | "channelPlan" | "overtimePlan" | "activityPlan">,
  items: { agentId: string; patch: AgentDayPatch }[],
) {
  const byId = new Map(items.map((i) => [i.agentId, i.patch]))
  const breakOverrides = { ...s.breakOverrides }
  const channelPlan = { ...s.channelPlan }
  const overtimePlan = { ...s.overtimePlan }
  const activityPlan = { ...s.activityPlan }
  for (const [agentId, patch] of byId) {
    breakOverrides[agentId] = patch.breaks
    channelPlan[agentId] = patch.channels
    if (patch.overtime.length) overtimePlan[agentId] = patch.overtime
    else delete overtimePlan[agentId]
    if (patch.activities.length) activityPlan[agentId] = patch.activities
    else delete activityPlan[agentId]
  }
  return {
    agents: s.agents.map((a) => (byId.has(a.id) ? { ...a, shift: byId.get(a.id)!.shift } : a)),
    breakOverrides,
    channelPlan,
    overtimePlan,
    activityPlan,
  }
}
const entry = (user: string, category: AuditCategory, action: string, detail: string): AuditEntry => ({
  id: uid(),
  ts: Date.now(),
  user,
  category,
  action,
  detail,
})

// A little seed history so the audit trail isn't empty on first load.
function seedAudit(user: string): AuditEntry[] {
  const now = Date.now()
  const h = 3600_000
  return [
    { id: uid(), ts: now - 26 * h, user: "Priya Nair", category: "Forecast", action: "Applied forecast", detail: "Sales · Moving Average" },
    { id: uid(), ts: now - 22 * h, user: "Marcus Webb", category: "Schedule", action: "Imported schedule", detail: "30 agents from roster.xlsx" },
    { id: uid(), ts: now - 6 * h, user: "Sam Okoye", category: "Real-Time", action: "Recalled agents", detail: "2 agents from break (SL risk)" },
    { id: uid(), ts: now - 2 * h, user, category: "Config", action: "Changed shrinkage", detail: "25% → 27%" },
    { id: uid(), ts: now - 40 * 60_000, user, category: "Employee", action: "Added employee", detail: "Onboarded new hire" },
  ]
}

// Seed platform users so the Settings → Users tab isn't empty on first load.
function seedUsers(): WfmUser[] {
  return [
    { id: "u1", name: "Avery Owens", email: "avery.owens@purvi.ai", role: "Super Admin", status: "Active" },
    { id: "u2", name: "Priya Nair", email: "priya.nair@purvi.ai", role: "Planner", status: "Active" },
    { id: "u3", name: "Marcus Webb", email: "marcus.webb@purvi.ai", role: "Team Leader", status: "Active" },
    { id: "u4", name: "Sam Okoye", email: "sam.okoye@purvi.ai", role: "RTA", status: "Active" },
    { id: "u5", name: "Elena Faro", email: "elena.faro@purvi.ai", role: "WFM Manager", status: "Active" },
    { id: "u6", name: "Dana Fields", email: "dana.fields@purvi.ai", role: "Read-Only Viewer", status: "Invited" },
  ]
}

const PTO_TYPES = ["Annual Leave", "Sick", "Personal", "Unpaid", "Bereavement"]

// A little seed PTO history so the page isn't empty on first load.
function seedPto(agents: Agent[]): PtoRequest[] {
  return agents.slice(0, 9).map((a, i) => ({
    id: "lv" + i,
    agentId: a.id,
    type: PTO_TYPES[i % PTO_TYPES.length],
    from: `2026-07-${String(((i * 3) % 27) + 1).padStart(2, "0")}`,
    to: `2026-07-${String(((i * 3) % 27) + 1 + (i % 4)).padStart(2, "0")}`,
    days: (i % 4) + 1,
    status: i % 3 === 0 ? "Pending" : i % 3 === 1 ? "Approved" : "Denied",
  }))
}

interface WfmState {
  currentUser: string

  // Designation-level access control.
  currentRole: Role
  setCurrentRole: (role: Role) => void
  permissions: PermissionMatrix
  setPermission: (role: Role, moduleId: ModuleId, level: AccessLevel) => void
  can: (moduleId: ModuleId, min: AccessLevel) => boolean

  // Which roster agent the Agent-role self-service view is scoped to (preview aid).
  currentAgentId: string
  setCurrentAgentId: (id: string) => void

  queues: Queue[]
  addQueue: (q: NewQueue) => string
  queueId: string
  setQueueId: (id: string) => void
  queue: () => Queue

  // Lines of business: LOB → Channel → Queue (lib/domain/lob.ts). Empty = the
  // default LOB until someone edits the tree.
  lobs: Lob[]
  addLob: (name: string) => string
  renameLob: (id: string, name: string) => void
  /** Only an LOB with no queues can be removed. */
  removeLob: (id: string) => void
  addChannel: (lobId: string, name: string) => void
  /** Renames it on the LOB and on every queue in it. */
  renameChannel: (lobId: string, from: string, to: string) => void
  /** Only a channel with no queues can be removed. */
  removeChannel: (lobId: string, name: string) => void
  renameQueue: (id: string, name: string) => void
  /** Removes a queue no agent is skilled on (never the last one); its forecast goes too. */
  removeQueue: (id: string) => void
  /** Gives every LOB and queue a colour of its own (none shared, none a built-in segment's). */
  fixColours: () => void

  agents: Agent[]
  rta: RtaEntry[]
  /** Adds the agent to the roster and returns their new id. */
  addAgent: (a: NewAgent) => string
  /** Auto-scheduler: mint new agents from the recommended pattern additions. */
  applyAutoSchedule: (queueId: string, additions: ScheduleAddition[]) => void
  setAgents: (agents: Agent[], detail: string) => void
  /** HR profiles by agent id (lib/domain/employeeProfile.ts); absent = the default. Kept after they leave. */
  employeeProfiles: Record<string, EmployeeProfile>
  /** Employees past their last working day — off the roster, schedules and the
   *  real-time board, kept here for the HC tracker. */
  formerEmployees: Record<string, Agent>
  /** Who changed what on each employee, newest first (the HC tracker's log). */
  employeeChanges: EmployeeChange[]
  /** Saves the profile; its team lead becomes the agent's team lead everywhere.
   *  Past the end date they come off the roster; clearing it brings them back.
   *  `onboarding` folds the details into the "Onboarded" log entry. */
  saveEmployeeProfile: (agentId: string, profile: EmployeeProfile, opts?: { onboarding?: boolean }) => void
  /** Takes everyone past their last working day off the roster (runs on a timer). */
  settleEmployment: () => void
  /** Removes an employee — current or former — altogether; the change log keeps a record. */
  deleteEmployee: (agentId: string) => void
  /** Systems an employee can have an ID in (ACD, screens, WFM, adherence, quality). */
  dataSources: DataSource[]
  addDataSource: (name: string, kind: DataSourceKind) => void
  setAgentSkills: (agentId: string, skills: string[]) => void
  recallAgent: (id: string) => void
  recallMany: (ids: string[]) => void
  /** Keep the real-time board in step with today's schedule: each agent's
   *  scheduled state is read from their day on the timeline at the live minute;
   *  anyone following the plan moves into its next state. Runs on a timer and
   *  whenever the schedule or the Intraday clock changes. */
  syncRealTime: () => void

  // Global shift + break patterns, reused across agents.
  shiftPatterns: ShiftPattern[]
  addShiftPattern: (p: Omit<ShiftPattern, "id">) => void
  updateShiftPattern: (id: string, patch: Partial<Omit<ShiftPattern, "id">>) => void
  removeShiftPattern: (id: string) => void

  // Work rules: shift length + break pattern + default week offs, assigned to
  // agents at a start time (a generated shift pattern) with their own week offs.
  workRules: WorkRule[]
  addWorkRule: (r: Omit<WorkRule, "id">) => string
  /** Edits flow into every agent on the rule (their generated patterns). */
  updateWorkRule: (id: string, patch: Partial<Omit<WorkRule, "id">>) => void
  removeWorkRule: (id: string) => void
  /** Put agents on a rule at a start time with these week offs (null = take them off any rule). */
  assignWorkRule: (agentIds: string[], a: { ruleId: string; start: string; weekOff: number[]; weekOffMode?: WeekOffMode } | null) => void
  /** Change only the week offs of these agents (mode: fixed / rotating; omitted = keep). */
  setWeekOff: (agentIds: string[], weekOff: number[], mode?: WeekOffMode) => void
  /** Bulk import: create / update rules (by existingId, or new — agents can
   *  point at a new one as "new:<lower-case name>"), then set agents' rule,
   *  start and week off. undefined fields are left as they are. */
  importWorkRules: (
    rules: { existingId?: string; rule: Omit<WorkRule, "id"> }[],
    assignments: { agentId: string; ruleId?: string | null; start?: string; weekOff?: number[]; weekOffMode?: WeekOffMode }[],
  ) => void
  workCompliance: WorkCompliance
  setWorkCompliance: (c: WorkCompliance) => void
  /** Shared settings loaded from the server (lib/settingsSync) — no audit entry. */
  applyServerSettings: (s: Partial<ServerSettings>) => void

  shrinkage: number
  setShrinkage: (n: number) => void

  nowIdx: number
  setNowIdx: (n: number) => void

  forecasts: Record<string, number[]>
  forecastMethod: Record<string, string>
  applyForecast: (qid: string, arr: number[], methodId: string, methodName?: string) => void
  setVolume: (qid: string, idx: number, v: number) => void

  // Imported actual daily volumes per queue, appended after the base history's
  // last day (or overwriting an existing day if the date already exists).
  importedActuals: Record<string, ActualRow[]>
  importActuals: (qid: string, rows: ActualRow[], sourceLabel: string) => { methodName: string; mape: number; addedDays: number }
  clearActuals: (qid: string) => void

  // Known future/past events (campaigns, holidays, weather, outages) overlaid
  // on the date-range forecast to correct for step changes a pure model misses.
  externalFactors: ExternalFactor[]
  addExternalFactor: (f: NewFactor) => void
  importExternalFactors: (rows: NewFactor[], sourceLabel: string) => void
  removeExternalFactor: (id: string) => void

  // Forecast drivers — dependent features (spend, customers, orders, traffic …)
  // with recorded/planned values and an elasticity on volume or AHT.
  forecastDrivers: ForecastDriver[]
  addForecastDriver: (d: NewDriver) => void
  updateForecastDriver: (id: string, patch: Partial<NewDriver>, auditAction?: string) => void
  addDriverValues: (id: string, values: DriverValue[]) => void
  removeForecastDriver: (id: string) => void
  /** Adds the imported series as drivers (or adds their values to a driver of the same name + queue). */
  importForecastDrivers: (series: ParsedDriverSeries[], sourceLabel: string, reference: (s: ParsedDriverSeries) => number) => { added: number; updated: number }

  /** The period the Forecasting page predicts (start → end). */
  forecastPeriod: { start: string; end: string }
  setForecastPeriod: (start: string, end: string) => void
  /** Which targets the forecast shows, publishes and syncs. */
  forecastTargets: TargetId[]
  setForecastTargets: (t: TargetId[]) => void
  /** Auto-select the most accurate model; auto-publish the period whenever it changes. */
  forecastAutomation: { autoSelectBest: boolean; autoPublish: boolean }
  setForecastAutomation: (patch: Partial<{ autoSelectBest: boolean; autoPublish: boolean }>) => void
  /** Each queue's published forecast for its period — what dashboards and the API read. */
  publishedForecasts: Record<string, PublishedForecast>
  seasonalDistributions: Record<string, SeasonalDistribution>
  manualIntervalPatterns: Record<string, number[]>
  setManualIntervalPattern: (queueId: string, pattern: number[]) => void
  clearManualIntervalPattern: (queueId: string) => void
  setSeasonalDistribution: (queueId: string, distribution: SeasonalDistribution) => void
  clearSeasonalDistribution: (queueId: string) => void
  publishForecast: (p: PublishedForecast) => void
  unpublishForecast: (queueId: string) => void

  auditLog: AuditEntry[]
  logAudit: (category: AuditCategory, action: string, detail: string) => void
  clearAudit: () => void

  ptoRequests: PtoRequest[]
  addPtoRequest: (r: Omit<PtoRequest, "id" | "status">) => void
  setPtoStatus: (id: string, status: PtoStatus) => void

  users: WfmUser[]
  inviteUser: (u: Omit<WfmUser, "id" | "status">) => void
  setUserRole: (id: string, role: Role) => void
  removeUser: (id: string) => void

  scenarios: Scenario[]
  addScenario: (sc: Omit<Scenario, "id" | "createdAt">) => void
  removeScenario: (id: string) => void

  swaps: SwapRequest[]
  /** Propose a swap; SL-neutral ones auto-approve and apply immediately. */
  proposeSwap: (fromAgentId: string, toAgentId: string, slImpact: number, autoApprove: boolean) => void
  /** TL/manager decision on an escalated swap; approving applies the exchange. */
  setSwapStatus: (id: string, status: "Approved" | "Denied") => void

  // Which date the schedule slices below belong to (local ISO date), and the
  // other dates' schedules — see DaySlices. Defaults to today on every load.
  scheduleDate: string
  dayStore: Record<string, DaySlices>
  /** Show another date on the timeline: the current date's schedule is parked
   *  and that date's loaded (shift-pattern defaults if never opened). Use
   *  switchScheduleDate (lib/scheduleSync) so the server sync follows along. */
  setScheduleDate: (date: string) => void

  // Optimised per-agent break placements (from the Scheduling break optimiser).
  breakOverrides: BreakOverrides
  applyBreakOverrides: (overrides: BreakOverrides, detail: string) => void
  resetBreakOverrides: () => void
  /** Commit a direct-manipulation edit (move/resize on the timeline) to one
   *  agent's day: shift times, AUX placement, channel blocks and OT together. */
  updateAgentDay: (agentId: string, patch: AgentDayPatch, detail: string) => void
  /** Same as updateAgentDay for many agents at once (bulk edits) — one audit entry. */
  updateAgentDays: (items: { agentId: string; patch: AgentDayPatch }[], detail: string) => void
  /** updateAgentDays for any date: the selected one, or one kept in dayStore
   *  (a date never opened gets one, starting from its defaults). */
  applyDayPatches: (date: string, items: { agentId: string; patch: AgentDayPatch }[], detail: string) => void
  /** Apply schedules loaded from the backend (server sync) — no local audit
   *  entry, since the change originated on the server. Unknown agents are ignored. */
  applyServerDays: (items: { agentId: string; patch: AgentDayPatch }[]) => void

  // Omni-channel continuous schedules: per-agent in-shift channel blocks
  // (absent = default alignment) and overtime blocks outside the shift.
  channelPlan: ChannelPlan
  overtimePlan: OvertimePlan
  setAgentSchedule: (agentId: string, channels: ChannelSegment[], overtime: ChannelSegment[]) => void
  resetAgentSchedule: (agentId: string) => void
  /** Add OT blocks (one per agent) in a single step, e.g. from the Add OT dialog. */
  addOvertime: (items: { agentId: string; segment: ChannelSegment }[], detail: string) => void

  // Labour law the schedules are checked against: a country preset + local overrides.
  labourLaw: { country: string | null; overrides: LawOverrides }
  setLabourLawCountry: (country: string | null) => void
  setLabourLawOverrides: (overrides: LawOverrides) => void
  /** From the backend (org policy) — no local audit entry. */
  applyServerLabourLaw: (law: { country: string | null; overrides: LawOverrides }) => void

  // Off-phone activities overlaid on the schedule (meeting, training, LOA, absence…).
  activityPlan: ActivityPlan
  addActivities: (items: { agentId: string; segment: ActivitySegment }[], detail: string) => void
  updateActivity: (agentId: string, segment: ActivitySegment) => void
  removeActivity: (agentId: string, activityId: string) => void

  // Automation layer: configurable thresholds + rules-engine toggles.
  thresholds: Thresholds
  setThreshold: (key: keyof Thresholds, value: number) => void
  ruleState: RuleState
  setRuleEnabled: (id: string, enabled: boolean) => void

  // Pipeline execution: "Run now" fires a job's real logic immediately;
  // pipelineAutoRun toggles a live (demo-paced) interval that keeps firing it.
  pipelineAutoRun: Record<string, boolean>
  setPipelineAutoRun: (jobId: string, on: boolean) => void
  runPipelineJob: (jobId: string, scheduled?: boolean) => void

  // Proactive alerts: recomputed on an interval regardless of the current page.
  alerts: WfmAlert[]
  recomputeAlerts: () => void

  // Adherence exception management (approved activities auto-applied).
  exceptions: AdherenceException[]
  addException: (e: Omit<AdherenceException, "id" | "status">) => void
  setExceptionStatus: (id: string, status: ExceptionStatus) => void
  /** Executes an Approved request: for a breakChange it writes the new
   *  segment into breakOverrides; for an exception it just marks Applied
   *  (only then does it count toward the adherence score). */
  applyException: (id: string) => void

  // Broadcast messages: Team Leader/WFM Manager -> agent, team, or everyone.
  messages: TeamMessage[]
  sendMessage: (m: { audience: MessageAudience; agentId?: string; team?: string; text: string; urgent: boolean }) => void
  dismissMessage: (id: string, viewerKey: string) => void

  // RTA skill re-balancing: scan for candidates, then a WFM Manager + an
  // Operations Manager both have to approve before the skill actually switches.
  skillChangeRecommendations: SkillChangeRecommendation[]
  scanSkillRecommendations: () => number
  /** Records one tier's approval; once both tiers are in, applies the switch. */
  approveSkillChange: (id: string, tier: "wfm" | "ops") => void
  rejectSkillChange: (id: string) => void
}

const DEFAULT_USER = "Avery Owens"

export const useWfm = create<WfmState>()(
  persist(
    (set, get) => ({
      currentUser: DEFAULT_USER,

      currentRole: "Super Admin",
      setCurrentRole: (role) => set({ currentRole: role }),
      currentAgentId: AGENTS[0]?.id ?? "",
      setCurrentAgentId: (id) => set({ currentAgentId: id }),
      permissions: DEFAULT_PERMISSIONS,
      setPermission: (role, moduleId, level) =>
        set((s) => ({
          permissions: { ...s.permissions, [role]: { ...s.permissions[role], [moduleId]: level } },
          auditLog: [entry(s.currentUser, "Config", "Updated permission", `${role} · ${moduleId} → ${level}`), ...s.auditLog],
        })),
      can: (moduleId, min) => {
        const s = get()
        const have = effectiveLevel(s.permissions, s.currentRole, moduleId)
        return ACCESS_RANK[have] >= ACCESS_RANK[min]
      },

      queues: QUEUES,
      addQueue: (q) => {
        const s = get()
        let id = slugify(q.name) || "skill"
        if (s.queues.some((x) => x.id === id)) {
          let n = 2
          while (s.queues.some((x) => x.id === `${id}-${n}`)) n++
          id = `${id}-${n}`
        }
        const where = placeOf(s.lobs, { lobId: q.lobId, channel: q.channel })
        const queue: Queue = { id, name: q.name.trim(), color: q.color, aht: q.aht, slTarget: q.slTarget, targetTime: q.targetTime, lobId: where.lob.id, channel: where.channel }
        set((s2) => ({
          queues: [...s2.queues, queue],
          forecasts: { ...s2.forecasts, [id]: forecastFor(id) },
          forecastMethod: { ...s2.forecastMethod, [id]: "baseline" },
          // keep the tree as it's shown (the default LOB becomes a saved one)
          lobs: effectiveLobs(s2.lobs),
          auditLog: [entry(s2.currentUser, "Config", "Added skill", `${queue.name} · ${where.lob.name} › ${where.channel} · AHT ${queue.aht}s · SL ${(queue.slTarget * 100).toFixed(0)}%/${queue.targetTime}s`), ...s2.auditLog],
        }))
        return id
      },
      queueId: QUEUES[0].id,
      setQueueId: (id) => set({ queueId: id }),
      queue: () => get().queues.find((q) => q.id === get().queueId) ?? get().queues[0],

      lobs: [],
      addLob: (name) => {
        const s = get()
        const all = effectiveLobs(s.lobs)
        const id = uniqueId(name, (x) => all.some((l) => l.id === x), "lob")
        const lob: Lob = { id, name: name.trim(), color: nextFreeColour([...all, ...s.queues].map((x) => x.color)), channels: [...DEFAULT_CHANNELS] }
        set({ lobs: [...all, lob], auditLog: [entry(s.currentUser, "Config", "Added LOB", lob.name), ...s.auditLog] })
        return id
      },
      renameLob: (id, name) => {
        const s = get()
        const all = effectiveLobs(s.lobs)
        const old = all.find((l) => l.id === id)
        if (!old || !name.trim() || old.name === name.trim()) return
        set({
          lobs: all.map((l) => (l.id === id ? { ...l, name: name.trim() } : l)),
          auditLog: [entry(s.currentUser, "Config", "Renamed LOB", `${old.name} → ${name.trim()}`), ...s.auditLog],
        })
      },
      removeLob: (id) => {
        const s = get()
        const all = effectiveLobs(s.lobs)
        const lob = all.find((l) => l.id === id)
        if (!lob || all.length < 2 || s.queues.some((q) => placeOf(all, q).lob.id === id)) return
        set({ lobs: all.filter((l) => l.id !== id), auditLog: [entry(s.currentUser, "Config", "Removed LOB", lob.name), ...s.auditLog] })
      },
      addChannel: (lobId, name) => {
        const s = get()
        const all = effectiveLobs(s.lobs)
        const lob = all.find((l) => l.id === lobId)
        if (!lob || !name.trim() || lob.channels.some((c) => c.toLowerCase() === name.trim().toLowerCase())) return
        set({
          lobs: all.map((l) => (l.id === lobId ? { ...l, channels: [...l.channels, name.trim()] } : l)),
          auditLog: [entry(s.currentUser, "Config", "Added channel", `${lob.name} › ${name.trim()}`), ...s.auditLog],
        })
      },
      renameChannel: (lobId, from, to) => {
        const s = get()
        const all = effectiveLobs(s.lobs)
        const lob = all.find((l) => l.id === lobId)
        const next = to.trim()
        if (!lob || !next || from === next) return
        if (lob.channels.some((c) => c !== from && c.toLowerCase() === next.toLowerCase())) return
        const listed = lob.channels.includes(from)
        set({
          lobs: all.map((l) => (l.id === lobId ? { ...l, channels: listed ? l.channels.map((c) => (c === from ? next : c)) : [...l.channels, next] } : l)),
          queues: s.queues.map((q) => {
            const at = placeOf(all, q)
            return at.lob.id === lobId && at.channel === from ? { ...q, lobId, channel: next } : q
          }),
          auditLog: [entry(s.currentUser, "Config", "Renamed channel", `${lob.name} › ${from} → ${next}`), ...s.auditLog],
        })
      },
      removeChannel: (lobId, name) => {
        const s = get()
        const all = effectiveLobs(s.lobs)
        const lob = all.find((l) => l.id === lobId)
        if (!lob || s.queues.some((q) => { const at = placeOf(all, q); return at.lob.id === lobId && at.channel === name })) return
        set({
          lobs: all.map((l) => (l.id === lobId ? { ...l, channels: l.channels.filter((c) => c !== name) } : l)),
          auditLog: [entry(s.currentUser, "Config", "Removed channel", `${lob.name} › ${name}`), ...s.auditLog],
        })
      },
      renameQueue: (id, name) => {
        const s = get()
        const q = s.queues.find((x) => x.id === id)
        const next = name.trim()
        if (!q || !next || q.name === next || s.queues.some((x) => x.id !== id && x.name.toLowerCase() === next.toLowerCase())) return
        set({
          queues: s.queues.map((x) => (x.id === id ? { ...x, name: next } : x)),
          auditLog: [entry(s.currentUser, "Config", "Renamed queue", `${q.name} → ${next}`), ...s.auditLog],
        })
      },
      fixColours: () => {
        const s = get()
        const fixed = fixColourClashes(effectiveLobs(s.lobs), s.queues)
        if (fixed) set({ lobs: fixed.lobs, queues: fixed.queues })
      },
      removeQueue: (id) => {
        const s = get()
        const q = s.queues.find((x) => x.id === id)
        if (!q || s.queues.length < 2 || s.agents.some((a) => a.skills.includes(id))) return
        const rest = <T,>(r: Record<string, T>) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== id))
        const queues = s.queues.filter((x) => x.id !== id)
        set({
          queues,
          queueId: s.queueId === id ? queues[0].id : s.queueId,
          forecasts: rest(s.forecasts),
          forecastMethod: rest(s.forecastMethod),
          importedActuals: rest(s.importedActuals),
          publishedForecasts: rest(s.publishedForecasts),
          seasonalDistributions: rest(s.seasonalDistributions),
          manualIntervalPatterns: rest(s.manualIntervalPatterns),
          lobs: effectiveLobs(s.lobs),
          auditLog: [entry(s.currentUser, "Config", "Removed queue", q.name), ...s.auditLog],
        })
      },

      agents: AGENTS,
      rta: makeRTA(AGENTS),

      addAgent: (a) => {
        const id = "a" + String(get().agents.length + 1).padStart(2, "0") + uid().slice(0, 3)
        set((s) => {
          const pattern = s.shiftPatterns.find((p) => p.id === a.shiftPatternId)
          const agent: Agent = {
            id,
            name: a.name.trim(),
            skills: a.skills,
            shift: pattern ? shiftStringFor(pattern) : "07:00–15:30",
            shiftPatternId: a.shiftPatternId,
            team: a.team,
            tl: TEAMS[a.team]?.tl ?? "Unassigned",
          }
          const skills = agent.skills.map((sk) => skillLabel(sk, s.queues)).join(" > ")
          return {
            agents: [...s.agents, agent],
            rta: [...s.rta, { id, actual: "AVAIL", scheduled: "AVAIL", secs: 0, since: Date.now() }],
            employeeChanges: [changeEntry(s.currentUser, agent, "Onboarded", `${agent.team} team · ${skills}`), ...s.employeeChanges].slice(0, MAX_CHANGES),
            auditLog: [
              entry(s.currentUser, "Employee", "Added employee", `${agent.name} · ${agent.team} · ${skills} · ${pattern?.name ?? agent.shift}`),
              ...s.auditLog,
            ],
          }
        })
        return id
      },

      employeeProfiles: {},
      formerEmployees: {},
      employeeChanges: [],
      saveEmployeeProfile: (agentId, profile, opts = {}) =>
        set((s) => {
          const agent = s.agents.find((a) => a.id === agentId) ?? s.formerEmployees[agentId]
          if (!agent) return s
          const today = localISODate()
          const before = s.employeeProfiles[agentId] ?? defaultProfile(agent, today)
          const tl = profile.teamLead.trim() || agent.tl
          const updated = tl === agent.tl ? agent : { ...agent, tl }
          const changes = describeChanges(before, profile)
          let employeeChanges = s.employeeChanges
          if (opts.onboarding) {
            // Fold the onboarding details into the "Onboarded" entry addAgent wrote.
            const i = employeeChanges.findIndex((c) => c.agentId === agentId && c.action === "Onboarded")
            const extra = `${profile.jobTitle} · joins ${profile.startDate}${profile.endDate ? ` · last day ${profile.endDate}` : ""} · ${valueAsOf(profile.organization, today)?.value ?? agent.team}`
            employeeChanges = i < 0
              ? [changeEntry(s.currentUser, updated, "Onboarded", extra), ...employeeChanges]
              : employeeChanges.map((c, j) => (j === i ? { ...c, detail: `${c.detail} · ${extra}` } : c))
          } else if (changes.length) {
            employeeChanges = [changeEntry(s.currentUser, updated, "Updated", changes.join("; ")), ...employeeChanges]
          }
          const next = {
            ...s,
            employeeProfiles: { ...s.employeeProfiles, [agentId]: profile },
            agents: s.agents.map((a) => (a.id === agentId ? updated : a)),
            formerEmployees: s.formerEmployees[agentId] ? { ...s.formerEmployees, [agentId]: updated } : s.formerEmployees,
            employeeChanges: employeeChanges.slice(0, MAX_CHANGES),
            auditLog: changes.length || opts.onboarding
              ? [entry(s.currentUser, "Employee", "Updated profile", `${agent.name} · ${changes.join("; ") || profile.jobTitle}`), ...s.auditLog]
              : s.auditLog,
          }
          return { ...next, ...settle(next, today, s.currentUser) }
        }),
      settleEmployment: () =>
        set((s) => {
          const res = settle(s, localISODate(), "System")
          return Object.keys(res).length ? res : s
        }),
      deleteEmployee: (agentId) =>
        set((s) => {
          const agent = s.agents.find((a) => a.id === agentId) ?? s.formerEmployees[agentId]
          if (!agent) return s
          const employeeProfiles = { ...s.employeeProfiles }
          delete employeeProfiles[agentId]
          const formerEmployees = { ...s.formerEmployees }
          delete formerEmployees[agentId]
          return {
            agents: s.agents.filter((a) => a.id !== agentId),
            rta: s.rta.filter((r) => r.id !== agentId),
            employeeProfiles,
            formerEmployees,
            employeeChanges: [changeEntry(s.currentUser, agent, "Deleted", `${agent.team} team · record removed`), ...s.employeeChanges].slice(0, MAX_CHANGES),
            auditLog: [entry(s.currentUser, "Employee", "Deleted employee", `${agent.name} · ${agent.team}`), ...s.auditLog],
          }
        }),
      dataSources: DEFAULT_DATA_SOURCES,
      addDataSource: (name, kind) =>
        set((s) => {
          const clean = name.trim()
          if (!clean || s.dataSources.some((d) => d.name.toLowerCase() === clean.toLowerCase())) return s
          const id = clean.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || uid()
          return {
            dataSources: [...s.dataSources, { id: s.dataSources.some((d) => d.id === id) ? `${id}-${uid().slice(0, 4)}` : id, name: clean, kind }],
            auditLog: [entry(s.currentUser, "Config", "Added data source", `${clean} · ${kind}`), ...s.auditLog],
          }
        }),

      setAgents: (agents, detail) =>
        set((s) => ({
          agents,
          rta: makeRTA(agents),
          auditLog: [entry(s.currentUser, "Schedule", "Imported schedule", detail), ...s.auditLog],
        })),

      applyAutoSchedule: (queueId, additions) =>
        set((s) => {
          const teamNames = Object.keys(TEAMS)
          let seq = s.agents.length
          const newAgents: Agent[] = []
          const newRta: RtaEntry[] = []
          additions.forEach(({ patternId, count }) => {
            const pattern = s.shiftPatterns.find((p) => p.id === patternId)
            for (let i = 0; i < count; i++) {
              seq++
              const team = teamNames[seq % teamNames.length] ?? teamNames[0]
              const id = "a" + String(seq).padStart(3, "0") + uid().slice(0, 3)
              const agent: Agent = {
                id,
                name: `New Hire ${seq}`,
                skills: [queueId],
                shift: pattern ? shiftStringFor(pattern) : "07:00–15:30",
                shiftPatternId: patternId,
                team,
                tl: TEAMS[team]?.tl ?? "Unassigned",
              }
              newAgents.push(agent)
              newRta.push({ id, actual: "AVAIL", scheduled: "AVAIL", secs: 0, since: Date.now() })
            }
          })
          const queueName = skillLabel(queueId, s.queues)
          const detail = additions.map((a) => `${a.count}× ${a.patternName}`).join(", ")
          return {
            agents: [...s.agents, ...newAgents],
            rta: [...s.rta, ...newRta],
            auditLog: [
              entry(s.currentUser, "Employee", "Auto-scheduled new hires", `${queueName} · ${newAgents.length} agent(s) · ${detail}`),
              ...s.auditLog,
            ],
          }
        }),

      setAgentSkills: (agentId, skills) =>
        set((s) => {
          const agent = s.agents.find((a) => a.id === agentId)
          return {
            agents: s.agents.map((a) => (a.id === agentId ? { ...a, skills } : a)),
            auditLog: agent
              ? [entry(s.currentUser, "Employee", "Updated skill priority", `${agent.name} · ${skills.map((sk) => skillLabel(sk, s.queues)).join(" > ") || "(no skills)"}`), ...s.auditLog]
              : s.auditLog,
          }
        }),

      shiftPatterns: DEFAULT_SHIFT_PATTERNS,
      addShiftPattern: (p) =>
        set((s) => {
          const pattern: ShiftPattern = { ...p, id: "sp-" + uid() }
          return {
            shiftPatterns: [...s.shiftPatterns, pattern],
            auditLog: [
              entry(s.currentUser, "Config", "Added shift pattern", `${pattern.name} (${pattern.start}–${pattern.end}, ${pattern.breaks.length} break segment(s))`),
              ...s.auditLog,
            ],
          }
        }),
      updateShiftPattern: (id, patch) =>
        set((s) => {
          const existing = s.shiftPatterns.find((p) => p.id === id)
          return {
            shiftPatterns: s.shiftPatterns.map((p) => (p.id === id ? { ...p, ...patch } : p)),
            auditLog: existing
              ? [entry(s.currentUser, "Config", "Updated shift pattern", existing.name), ...s.auditLog]
              : s.auditLog,
          }
        }),
      removeShiftPattern: (id) =>
        set((s) => {
          const existing = s.shiftPatterns.find((p) => p.id === id)
          return {
            shiftPatterns: s.shiftPatterns.filter((p) => p.id !== id),
            auditLog: existing
              ? [entry(s.currentUser, "Config", "Removed shift pattern", existing.name), ...s.auditLog]
              : s.auditLog,
          }
        }),

      workRules: DEFAULT_WORK_RULES,
      addWorkRule: (r) => {
        const id = "wr-" + uid()
        set((s) => ({
          workRules: [...s.workRules, { ...r, id }],
          auditLog: [entry(s.currentUser, "Config", "Added work rule", r.name), ...s.auditLog],
        }))
        return id
      },
      updateWorkRule: (id, patch) =>
        set((s) => {
          const existing = s.workRules.find((r) => r.id === id)
          if (!existing) return s
          const workRules = s.workRules.map((r) => (r.id === id ? { ...r, ...patch } : r))
          return {
            workRules,
            shiftPatterns: withRulePatterns(s.shiftPatterns, s.agents, workRules),
            auditLog: [entry(s.currentUser, "Config", "Updated work rule", existing.name), ...s.auditLog],
          }
        }),
      removeWorkRule: (id) =>
        set((s) => {
          const existing = s.workRules.find((r) => r.id === id)
          if (!existing) return s
          // Agents on it keep their times as an ordinary pattern-less shift.
          const agents = s.agents.map((a) => (parseWorkRulePatternId(a.shiftPatternId)?.ruleId === id ? { ...a, shiftPatternId: undefined, weekOff: undefined } : a))
          const workRules = s.workRules.filter((r) => r.id !== id)
          return {
            workRules,
            agents,
            shiftPatterns: withRulePatterns(s.shiftPatterns, agents, workRules),
            auditLog: [entry(s.currentUser, "Config", "Removed work rule", existing.name), ...s.auditLog],
          }
        }),
      assignWorkRule: (agentIds, assign) =>
        set((s) => {
          const ids = new Set(agentIds)
          const rule = assign ? s.workRules.find((r) => r.id === assign.ruleId) : undefined
          if (assign && !rule) return s
          const pattern = rule && assign ? workRulePattern(rule, assign.start) : null
          const agents = s.agents.map((a) => {
            if (!ids.has(a.id)) return a
            if (!pattern || !assign) return { ...a, shiftPatternId: parseWorkRulePatternId(a.shiftPatternId) ? undefined : a.shiftPatternId, weekOff: undefined, weekOffMode: undefined }
            return { ...a, shiftPatternId: pattern.id, weekOff: [...assign.weekOff].sort(), weekOffMode: assign.weekOffMode ?? a.weekOffMode ?? rule?.weekOffMode ?? "fixed" }
          })
          const mode = assign?.weekOffMode ?? rule?.weekOffMode
          const what = pattern && assign
            ? `${pattern.name} (${pattern.start}–${pattern.end}) · off ${describeWeekOff(assign.weekOff, mode)}`
            : "Removed work rule"
          return {
            agents,
            shiftPatterns: withRulePatterns(s.shiftPatterns, agents, s.workRules),
            auditLog: [entry(s.currentUser, "Schedule", "Assigned work rule", `${ids.size} agent${ids.size === 1 ? "" : "s"} · ${what}`), ...s.auditLog],
          }
        }),
      setWeekOff: (agentIds, weekOff, mode) =>
        set((s) => {
          const ids = new Set(agentIds)
          const days = [...weekOff].sort()
          return {
            agents: s.agents.map((a) => (ids.has(a.id) ? { ...a, weekOff: days, weekOffMode: mode ?? a.weekOffMode ?? "fixed" } : a)),
            auditLog: [
              entry(s.currentUser, "Schedule", "Changed week offs", `${ids.size} agent${ids.size === 1 ? "" : "s"} · off ${describeWeekOff(days, mode)}`),
              ...s.auditLog,
            ],
          }
        }),
      importWorkRules: (rules, assignments) =>
        set((s) => {
          const ids = new Map<string, string>()
          let workRules = [...s.workRules]
          let added = 0
          for (const { existingId, rule } of rules) {
            if (existingId && workRules.some((r) => r.id === existingId)) {
              workRules = workRules.map((r) => (r.id === existingId ? { ...r, ...rule } : r))
            } else {
              const id = "wr-" + uid()
              ids.set(`new:${rule.name.toLowerCase()}`, id)
              workRules.push({ ...rule, id })
              added++
            }
          }
          const byAgent = new Map(assignments.map((x) => [x.agentId, x]))
          const agents = s.agents.map((a) => {
            const x = byAgent.get(a.id)
            if (!x) return a
            let next: Agent = { ...a }
            const ref = parseWorkRulePatternId(a.shiftPatternId)
            if (x.ruleId === null) next = { ...next, shiftPatternId: ref ? undefined : a.shiftPatternId }
            else if (x.ruleId) next.shiftPatternId = workRulePatternId(ids.get(x.ruleId) ?? x.ruleId, x.start ?? ref?.start ?? "09:00")
            else if (x.start && ref) next.shiftPatternId = workRulePatternId(ref.ruleId, x.start)
            if (x.weekOff) next = { ...next, weekOff: [...x.weekOff].sort(), weekOffMode: x.weekOffMode ?? "fixed" }
            else if (x.ruleId === null) next = { ...next, weekOff: undefined, weekOffMode: undefined }
            return next
          })
          const updated = rules.length - added
          return {
            workRules,
            agents,
            shiftPatterns: withRulePatterns(s.shiftPatterns, agents, workRules),
            auditLog: [
              entry(
                s.currentUser,
                "Schedule",
                "Imported work rules",
                [added && `${added} new rule${added === 1 ? "" : "s"}`, updated && `${updated} rule${updated === 1 ? "" : "s"} updated`, `${byAgent.size} agent${byAgent.size === 1 ? "" : "s"} set`]
                  .filter(Boolean)
                  .join(" · "),
              ),
              ...s.auditLog,
            ],
          }
        }),
      applyServerSettings: (next) =>
        set((s) => {
          const workRules = next.workRules ?? s.workRules
          const agents = next.agentRules
            ? s.agents.map((a) => {
                const r = next.agentRules![a.id]
                if (!r) return a
                const out: Agent = { ...a, shiftPatternId: r.shiftPatternId ?? undefined, weekOff: r.weekOff ?? undefined, weekOffMode: r.weekOffMode ?? undefined }
                return out
              })
            : s.agents
          const own = next.shiftPatterns ?? s.shiftPatterns.filter((p) => !parseWorkRulePatternId(p.id))
          return {
            workRules,
            workCompliance: next.workCompliance ?? s.workCompliance,
            agents,
            shiftPatterns: withRulePatterns(own, agents, workRules),
          }
        }),
      workCompliance: DEFAULT_WORK_COMPLIANCE,
      setWorkCompliance: (c) =>
        set((s) => ({
          workCompliance: c,
          auditLog: [entry(s.currentUser, "Config", "Changed work-rule compliance", "Break / hours-in-a-row / weekly rules"), ...s.auditLog],
        })),

      recallAgent: (id) =>
        set((s) => {
          const a = s.agents.find((x) => x.id === id)
          return {
            rta: s.rta.map((r) => (r.id === id ? { ...r, actual: "AVAIL", secs: 0, since: Date.now(), recalled: true } : r)),
            auditLog: [entry(s.currentUser, "Real-Time", "Recalled agent", `${a?.name ?? id} pulled back to Available`), ...s.auditLog],
          }
        }),
      recallMany: (ids) =>
        set((s) => {
          const set2 = new Set(ids)
          return {
            rta: s.rta.map((r) => (set2.has(r.id) ? { ...r, actual: "AVAIL", secs: 0, since: Date.now(), recalled: true } : r)),
            auditLog: [entry(s.currentUser, "Real-Time", "Recalled agents", `${ids.length} agents recalled from break`), ...s.auditLog],
          }
        }),
      syncRealTime: () =>
        set((s) => {
          const today = localISODate()
          const now = Date.now()
          const minute = liveMinute(s.nowIdx)
          const day = scheduleForDate(s, today) // today's schedule, whichever day the Scheduling page shows
          const byId = new Map(s.rta.map((r) => [r.id, r]))
          let changed = s.rta.length !== day.agents.length
          const rta = day.agents.map((a): RtaEntry => {
            const sched = scheduledAux(agentDay(a, s.shiftPatterns, day.breakOverrides, day.channelPlan, day.overtimePlan, day.activityPlan, otBreakRuleOf(s.workCompliance)), minute)
            const prev = byId.get(a.id)
            if (!prev) {
              changed = true
              return { id: a.id, actual: sched, scheduled: sched, secs: 0, since: now }
            }
            const since = prev.since ?? now - prev.secs * 1000
            if (prev.scheduled === sched && prev.since) return prev
            changed = true
            if (prev.scheduled !== sched && inAdherence(prev.actual, prev.scheduled)) {
              // On plan: they move with the schedule (break, lunch, back on queue…).
              const actual = sched === "AVAIL" && prev.actual === "ACW" ? "ACW" : sched
              return { ...prev, scheduled: sched, actual, secs: 0, since: now, recalled: false }
            }
            // Off plan: still the same exception, now measured against the right plan.
            return { ...prev, scheduled: sched, since }
          })
          return changed ? { rta } : s
        }),

      shrinkage: SHRINKAGE,
      setShrinkage: (n) => set({ shrinkage: n }),

      nowIdx: 13,
      setNowIdx: (n) => set({ nowIdx: n }),

      forecasts: Object.fromEntries(QUEUES.map((q) => [q.id, forecastFor(q.id)])),
      forecastMethod: Object.fromEntries(QUEUES.map((q) => [q.id, "baseline"])),
      applyForecast: (qid, arr, methodId, methodName) =>
        set((s) => ({
          forecasts: { ...s.forecasts, [qid]: arr.slice() },
          forecastMethod: { ...s.forecastMethod, [qid]: methodId },
          auditLog: [
            entry(s.currentUser, "Forecast", "Applied forecast", `${s.queues.find((q) => q.id === qid)?.name ?? qid} · ${methodName ?? methodId}`),
            ...s.auditLog,
          ],
        })),
      setVolume: (qid, idx, v) =>
        set((s) => {
          const next = { ...s.forecasts, [qid]: [...s.forecasts[qid]] }
          next[qid][idx] = Math.max(0, Math.round(v) || 0)
          return { forecasts: next, forecastMethod: { ...s.forecastMethod, [qid]: "manual" } }
        }),

      importedActuals: {},
      importActuals: (qid, rows, sourceLabel) => {
        const s = get()
        const existing = s.importedActuals[qid] ?? []
        const merged = new Map(existing.map((r) => [r.date, r]))
        rows.forEach((r) => merged.set(r.date, r))
        const overlay = [...merged.values()].sort((a, b) => a.date.localeCompare(b.date))

        // Retrain: re-evaluate every model on the augmented history and pick the
        // most accurate one, then predict with it — "train again and predict".
        const bt = backtest(qid, overlay)
        const forecastArr = generate(qid, bt.best.id, overlay)
        const queueName = s.queues.find((q) => q.id === qid)?.name ?? qid
        const mapePct = (bt.best.mape * 100).toFixed(1)

        set((s2) => ({
          importedActuals: { ...s2.importedActuals, [qid]: overlay },
          forecasts: { ...s2.forecasts, [qid]: forecastArr },
          forecastMethod: { ...s2.forecastMethod, [qid]: bt.best.id },
          auditLog: [
            entry(
              s2.currentUser,
              "Forecast",
              "Imported actuals & retrained",
              `${queueName} · +${rows.length} day(s) from ${sourceLabel} · best model ${bt.best.name} (${mapePct}% MAPE)`,
            ),
            ...s2.auditLog,
          ],
        }))

        return { methodName: bt.best.name, mape: bt.best.mape, addedDays: rows.length }
      },
      clearActuals: (qid) =>
        set((s) => {
          const bt = backtest(qid)
          const forecastArr = generate(qid, bt.best.id)
          const queueName = s.queues.find((q) => q.id === qid)?.name ?? qid
          const next = { ...s.importedActuals }
          delete next[qid]
          return {
            importedActuals: next,
            forecasts: { ...s.forecasts, [qid]: forecastArr },
            forecastMethod: { ...s.forecastMethod, [qid]: bt.best.id },
            auditLog: [entry(s.currentUser, "Forecast", "Cleared imported actuals", `${queueName} · reverted to base history`), ...s.auditLog],
          }
        }),

      externalFactors: [],
      addExternalFactor: (f) =>
        set((s) => {
          const factor: ExternalFactor = { ...f, id: "fac" + uid(), createdAt: Date.now() }
          const scope = f.queueId === "all" ? "all queues" : skillLabel(f.queueId, s.queues)
          return {
            externalFactors: [factor, ...s.externalFactors],
            auditLog: [
              entry(s.currentUser, "Forecast", "Added external factor", `${f.name} · ${scope} · ${f.from}${f.to !== f.from ? ` → ${f.to}` : ""} · ${f.impactPct > 0 ? "+" : ""}${f.impactPct}%`),
              ...s.auditLog,
            ],
          }
        }),
      importExternalFactors: (rows, sourceLabel) =>
        set((s) => {
          const factors: ExternalFactor[] = rows.map((f) => ({ ...f, id: "fac" + uid(), createdAt: Date.now() }))
          return {
            externalFactors: [...factors, ...s.externalFactors],
            auditLog: [entry(s.currentUser, "Forecast", "Imported external factors", `${factors.length} factor(s) from ${sourceLabel}`), ...s.auditLog],
          }
        }),
      removeExternalFactor: (id) =>
        set((s) => {
          const f = s.externalFactors.find((x) => x.id === id)
          return {
            externalFactors: s.externalFactors.filter((x) => x.id !== id),
            auditLog: f ? [entry(s.currentUser, "Forecast", "Removed external factor", f.name), ...s.auditLog] : s.auditLog,
          }
        }),

      forecastDrivers: [],
      addForecastDriver: (d) =>
        set((s) => ({
          forecastDrivers: [...s.forecastDrivers, { ...d, id: "drv" + uid(), createdAt: Date.now() }],
          auditLog: [entry(s.currentUser, "Forecast", "Added forecast driver", `${d.name} · ${d.target} · elasticity ${d.elasticity}`), ...s.auditLog],
        })),
      updateForecastDriver: (id, patch, auditAction) =>
        set((s) => {
          const d = s.forecastDrivers.find((x) => x.id === id)
          if (!d) return {}
          return {
            forecastDrivers: s.forecastDrivers.map((x) => (x.id === id ? { ...x, ...patch } : x)),
            ...(auditAction ? { auditLog: [entry(s.currentUser, "Forecast", auditAction, d.name), ...s.auditLog] } : {}),
          }
        }),
      addDriverValues: (id, values) =>
        set((s) => {
          const d = s.forecastDrivers.find((x) => x.id === id)
          if (!d || !values.length) return {}
          const first = values[0]
          const last = values[values.length - 1]
          return {
            forecastDrivers: s.forecastDrivers.map((x) => (x.id === id ? { ...x, values: [...x.values, ...values] } : x)),
            auditLog: [entry(s.currentUser, "Forecast", "Planned driver values", `${d.name} · ${first.from} → ${last.to}`), ...s.auditLog],
          }
        }),
      removeForecastDriver: (id) =>
        set((s) => {
          const d = s.forecastDrivers.find((x) => x.id === id)
          return {
            forecastDrivers: s.forecastDrivers.filter((x) => x.id !== id),
            auditLog: d ? [entry(s.currentUser, "Forecast", "Removed forecast driver", d.name), ...s.auditLog] : s.auditLog,
          }
        }),
      importForecastDrivers: (series, sourceLabel, reference) => {
        let added = 0
        let updated = 0
        set((s) => {
          const list = [...s.forecastDrivers]
          for (const sr of series) {
            const i = list.findIndex((d) => d.name.toLowerCase() === sr.name.toLowerCase() && d.queueId === sr.queueId)
            if (i >= 0) {
              list[i] = { ...list[i], values: [...list[i].values, ...sr.values] }
              updated++
            } else {
              list.push({
                id: "drv" + uid(), createdAt: Date.now(), name: sr.name, kind: "Custom", unit: "", queueId: sr.queueId,
                target: "volume", reference: reference(sr), elasticity: 0, elasticitySource: "manual", values: sr.values, enabled: true,
              })
              added++
            }
          }
          return {
            forecastDrivers: list,
            auditLog: [entry(s.currentUser, "Forecast", "Imported forecast drivers", `${added} new, ${updated} updated from ${sourceLabel}`), ...s.auditLog],
          }
        })
        return { added, updated }
      },

      forecastPeriod: { start: ymd(TODAY), end: ymd(addDaysDate(TODAY, 29)) },
      setForecastPeriod: (start, end) => set({ forecastPeriod: { start, end: end < start ? start : end } }),
      forecastTargets: DEFAULT_TARGETS,
      setForecastTargets: (t) => set({ forecastTargets: t.length ? t : DEFAULT_TARGETS }),
      forecastAutomation: { autoSelectBest: true, autoPublish: true },
      setForecastAutomation: (patch) =>
        set((s) => {
          const changes = Object.entries(patch).map(([k, v]) => `${k === "autoSelectBest" ? "Auto-select best model" : "Auto-publish"} ${v ? "on" : "off"}`)
          return {
            forecastAutomation: { ...s.forecastAutomation, ...patch },
            auditLog: [entry(s.currentUser, "Forecast", "Forecast automation", changes.join(", ")), ...s.auditLog],
          }
        }),
      publishedForecasts: {},
      seasonalDistributions: {},
      manualIntervalPatterns: {},
      setManualIntervalPattern: (queueId, pattern) => set((s) => ({
        manualIntervalPatterns: { ...s.manualIntervalPatterns, [queueId]: [...pattern] },
        auditLog: [entry(s.currentUser, "Forecast", "Saved manual interval pattern", queueId), ...s.auditLog],
      })),
      clearManualIntervalPattern: (queueId) => set((s) => {
        const next = { ...s.manualIntervalPatterns }
        delete next[queueId]
        return { manualIntervalPatterns: next, auditLog: [entry(s.currentUser, "Forecast", "Removed manual interval pattern", queueId), ...s.auditLog] }
      }),
      setSeasonalDistribution: (queueId, distribution) => set((s) => ({
        seasonalDistributions: { ...s.seasonalDistributions, [queueId]: distribution },
        auditLog: [entry(s.currentUser, "Forecast", "Applied seasonal distribution", `${queueId} · ${distribution.start} – ${distribution.end} · ${distribution.weights.join("/ ")}%`), ...s.auditLog],
      })),
      clearSeasonalDistribution: (queueId) => set((s) => {
        const next = { ...s.seasonalDistributions }
        delete next[queueId]
        return { seasonalDistributions: next, auditLog: [entry(s.currentUser, "Forecast", "Removed seasonal distribution", queueId), ...s.auditLog] }
      }),
      publishForecast: (p) =>
        set((s) => ({
          publishedForecasts: { ...s.publishedForecasts, [p.queueId]: p },
          auditLog: [
            entry(s.currentUser, "Forecast", p.auto ? "Auto-published forecast" : "Published forecast", `${p.queueName} · ${p.start} → ${p.end} · ${p.methodName} · ${p.totals.volume.toLocaleString()} contacts`),
            ...s.auditLog,
          ].slice(0, 500),
        })),
      unpublishForecast: (queueId) =>
        set((s) => {
          const next = { ...s.publishedForecasts }
          const p = next[queueId]
          delete next[queueId]
          return { publishedForecasts: next, auditLog: p ? [entry(s.currentUser, "Forecast", "Unpublished forecast", p.queueName), ...s.auditLog] : s.auditLog }
        }),

      auditLog: seedAudit(DEFAULT_USER),
      logAudit: (category, action, detail) =>
        set((s) => ({ auditLog: [entry(s.currentUser, category, action, detail), ...s.auditLog].slice(0, 500) })),
      clearAudit: () => set({ auditLog: [] }),

      ptoRequests: seedPto(AGENTS),
      addPtoRequest: (r) =>
        set((s) => {
          const agent = s.agents.find((a) => a.id === r.agentId)
          const ruleOn = s.ruleState["pto-auto-approve"] !== false
          const evalResult = ruleOn
            ? evaluatePtoRequest(r, s.agents, s.queues, s.forecasts, s.shrinkage, s.ptoRequests, s.thresholds.ptoOverlapCapPct)
            : null
          const status: PtoStatus = evalResult?.approve ? "Auto-Approved" : "Pending"
          const req: PtoRequest = { ...r, id: "lv" + uid(), status }
          const base = `${agent?.name ?? r.agentId} · ${r.type} · ${r.from} → ${r.to} (${r.days}d)`
          return {
            ptoRequests: [req, ...s.ptoRequests],
            auditLog: [
              entry(
                s.currentUser,
                "PTO",
                status === "Auto-Approved" ? "Leave auto-approved" : "Submitted leave request",
                status === "Auto-Approved" ? `${base} · ${evalResult!.reason}` : base,
              ),
              ...s.auditLog,
            ],
          }
        }),
      setPtoStatus: (id, status) =>
        set((s) => {
          const req = s.ptoRequests.find((r) => r.id === id)
          const agent = req ? s.agents.find((a) => a.id === req.agentId) : undefined
          return {
            ptoRequests: s.ptoRequests.map((r) => (r.id === id ? { ...r, status } : r)),
            auditLog: req
              ? [entry(s.currentUser, "PTO", `${status} leave request`, `${agent?.name ?? req.agentId} · ${req.type} · ${req.from} → ${req.to}`), ...s.auditLog]
              : s.auditLog,
          }
        }),

      users: seedUsers(),
      inviteUser: (u) =>
        set((s) => ({
          users: [...s.users, { ...u, id: "u" + uid(), status: "Invited" }],
          auditLog: [entry(s.currentUser, "Config", "Invited user", `${u.name} <${u.email}> · ${u.role}`), ...s.auditLog],
        })),
      setUserRole: (id, role) =>
        set((s) => {
          const u = s.users.find((x) => x.id === id)
          return {
            users: s.users.map((x) => (x.id === id ? { ...x, role } : x)),
            auditLog: u ? [entry(s.currentUser, "Config", "Changed user designation", `${u.name} · ${u.role} → ${role}`), ...s.auditLog] : s.auditLog,
          }
        }),
      removeUser: (id) =>
        set((s) => {
          const u = s.users.find((x) => x.id === id)
          return {
            users: s.users.filter((x) => x.id !== id),
            auditLog: u ? [entry(s.currentUser, "Config", "Removed user", `${u.name} <${u.email}>`), ...s.auditLog] : s.auditLog,
          }
        }),

      scenarios: [],
      addScenario: (sc) =>
        set((s) => {
          const scenario: Scenario = { ...sc, id: "sc" + uid(), createdAt: Date.now() }
          const scope = sc.queueId === "all" ? "All queues" : skillLabel(sc.queueId, s.queues)
          const bits = [
            sc.volumePct ? `vol ${sc.volumePct > 0 ? "+" : ""}${sc.volumePct}%` : "",
            sc.ahtPct ? `AHT ${sc.ahtPct > 0 ? "+" : ""}${sc.ahtPct}%` : "",
            sc.shrinkagePct != null ? `shrink ${sc.shrinkagePct}%` : "",
            sc.agentDelta ? `${sc.agentDelta > 0 ? "+" : ""}${sc.agentDelta} agents` : "",
          ].filter(Boolean).join(" · ")
          return {
            scenarios: [scenario, ...s.scenarios],
            auditLog: [entry(s.currentUser, "Config", "Created scenario", `${sc.name} · ${scope}${bits ? " · " + bits : ""}`), ...s.auditLog],
          }
        }),
      removeScenario: (id) =>
        set((s) => {
          const sc = s.scenarios.find((x) => x.id === id)
          return {
            scenarios: s.scenarios.filter((x) => x.id !== id),
            auditLog: sc ? [entry(s.currentUser, "Config", "Deleted scenario", sc.name), ...s.auditLog] : s.auditLog,
          }
        }),

      swaps: [],
      proposeSwap: (fromAgentId, toAgentId, slImpact, autoApprove) =>
        set((s) => {
          const a = s.agents.find((x) => x.id === fromAgentId)
          const b = s.agents.find((x) => x.id === toAgentId)
          if (!a || !b) return s
          const swap: SwapRequest = {
            id: "sw" + uid(),
            fromAgentId,
            toAgentId,
            slImpact,
            status: autoApprove ? "Auto-Approved" : "Pending",
            applied: autoApprove,
            ts: Date.now(),
          }
          const impact = `${(slImpact * 100).toFixed(1)}pp SL impact`
          return {
            swaps: [swap, ...s.swaps],
            agents: autoApprove ? swapShifts(s.agents, fromAgentId, toAgentId) : s.agents,
            auditLog: [
              entry(
                s.currentUser,
                "Schedule",
                autoApprove ? "Shift swap auto-approved" : "Shift swap escalated",
                `${a.name} (${a.shift}) ↔ ${b.name} (${b.shift}) · ${impact}`,
              ),
              ...s.auditLog,
            ],
          }
        }),
      setSwapStatus: (id, status) =>
        set((s) => {
          const swap = s.swaps.find((x) => x.id === id)
          if (!swap || swap.status !== "Pending") return s
          const a = s.agents.find((x) => x.id === swap.fromAgentId)
          const b = s.agents.find((x) => x.id === swap.toAgentId)
          const apply = status === "Approved" && !!a && !!b
          return {
            swaps: s.swaps.map((x) => (x.id === id ? { ...x, status, applied: apply } : x)),
            agents: apply ? swapShifts(s.agents, swap.fromAgentId, swap.toAgentId) : s.agents,
            auditLog: [
              entry(s.currentUser, "Schedule", `Shift swap ${status.toLowerCase()}`, a && b ? `${a.name} ↔ ${b.name}` : id),
              ...s.auditLog,
            ],
          }
        }),

      scheduleDate: localISODate(),
      dayStore: {},
      setScheduleDate: (date) =>
        set((s) => {
          if (date === s.scheduleDate) return s
          const parked: DaySlices = {
            shifts: Object.fromEntries(s.agents.map((a) => [a.id, a.shift])),
            breakOverrides: s.breakOverrides,
            channelPlan: s.channelPlan,
            overtimePlan: s.overtimePlan,
            activityPlan: s.activityPlan,
          }
          const next = scheduleForDate(s, date)
          const keepFrom = addDays(localISODate(), -DAY_STORE_KEEP_PAST_DAYS)
          const dayStore = Object.fromEntries(
            Object.entries({ ...s.dayStore, [s.scheduleDate]: parked }).filter(([d]) => d !== date && d >= keepFrom),
          )
          return { scheduleDate: date, dayStore, ...next }
        }),

      breakOverrides: {},
      applyBreakOverrides: (overrides, detail) =>
        set((s) => ({
          breakOverrides: overrides,
          auditLog: [entry(s.currentUser, "Schedule", "Optimised breaks", detail), ...s.auditLog],
        })),
      resetBreakOverrides: () =>
        set((s) => ({
          breakOverrides: {},
          auditLog: [entry(s.currentUser, "Schedule", "Reset break plan", "Reverted to shift-pattern break placements"), ...s.auditLog],
        })),

      updateAgentDay: (agentId, patch, detail) => {
        const name = get().agents.find((a) => a.id === agentId)?.name ?? agentId
        get().updateAgentDays([{ agentId, patch }], `${name} · ${detail}`)
      },
      applyServerDays: (items) =>
        set((s) => {
          const known = new Set(s.agents.map((a) => a.id))
          const patches = items.filter((i) => known.has(i.agentId))
          if (!patches.length) return s
          return { ...dayPatchSlices(s, patches) }
        }),
      updateAgentDays: (items, detail) =>
        set((s) => {
          if (!items.length) return s
          return {
            ...dayPatchSlices(s, items),
            auditLog: [entry(s.currentUser, "Schedule", items.length > 1 ? "Bulk-edited schedules" : "Edited schedule on timeline", detail), ...s.auditLog],
          }
        }),
      applyDayPatches: (date, items, detail) =>
        set((s) => {
          if (!items.length) return s
          const audit = [entry(s.currentUser, "Schedule", "Bulk-edited schedules", `${date} · ${items.length} schedule${items.length === 1 ? "" : "s"} · ${detail}`), ...s.auditLog]
          if (date === s.scheduleDate) return { ...dayPatchSlices(s, items), auditLog: audit }
          const next = dayPatchSlices(scheduleForDate(s, date), items)
          const parked: DaySlices = {
            shifts: Object.fromEntries(next.agents.map((a) => [a.id, a.shift])),
            breakOverrides: next.breakOverrides,
            channelPlan: next.channelPlan,
            overtimePlan: next.overtimePlan,
            activityPlan: next.activityPlan,
          }
          return { dayStore: { ...s.dayStore, [date]: parked }, auditLog: audit }
        }),
      channelPlan: {},
      overtimePlan: {},
      setAgentSchedule: (agentId, channels, overtime) =>
        set((s) => {
          const name = s.agents.find((a) => a.id === agentId)?.name ?? agentId
          const otMins = overtime.reduce((t, o) => t + o.end - o.start, 0)
          const overtimePlan = { ...s.overtimePlan }
          if (overtime.length) overtimePlan[agentId] = overtime
          else delete overtimePlan[agentId]
          return {
            channelPlan: { ...s.channelPlan, [agentId]: channels },
            overtimePlan,
            auditLog: [
              entry(s.currentUser, "Schedule", "Updated channel schedule", `${name} · ${channels.length} channel block(s)${otMins ? ` · ${(otMins / 60).toFixed(2)}h OT` : ""}`),
              ...s.auditLog,
            ],
          }
        }),
      addOvertime: (items, detail) =>
        set((s) => {
          if (!items.length) return s
          const overtimePlan = { ...s.overtimePlan }
          for (const { agentId, segment } of items) {
            overtimePlan[agentId] = withOvertimeAdded(overtimePlan[agentId] ?? [], segment)
          }
          return {
            overtimePlan,
            auditLog: [entry(s.currentUser, "Schedule", "Added OT", detail), ...s.auditLog],
          }
        }),
      labourLaw: { country: null, overrides: {} },
      setLabourLawCountry: (country) =>
        set((s) => ({
          // A new country starts from its statute; overrides belong to the old one.
          labourLaw: { country, overrides: {} },
          auditLog: [
            entry(s.currentUser, "Schedule", "Set labour law", country ? `${LABOUR_LAW_BY_CODE[country]?.name ?? country}` : "None"),
            ...s.auditLog,
          ],
        })),
      setLabourLawOverrides: (overrides) =>
        set((s) => ({
          labourLaw: { ...s.labourLaw, overrides },
          auditLog: [
            entry(
              s.currentUser,
              "Schedule",
              "Adjusted labour-law rules",
              Object.keys(overrides).length ? Object.entries(overrides).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ") : "Reset to statute",
            ),
            ...s.auditLog,
          ],
        })),
      applyServerLabourLaw: (law) => set({ labourLaw: law }),

      activityPlan: {},
      addActivities: (items, detail) =>
        set((s) => {
          if (!items.length) return s
          const activityPlan = { ...s.activityPlan }
          for (const { agentId, segment } of items) {
            activityPlan[agentId] = [...(activityPlan[agentId] ?? []), segment].sort((a, b) => a.start - b.start)
          }
          return { activityPlan, auditLog: [entry(s.currentUser, "Schedule", "Added activity", detail), ...s.auditLog] }
        }),
      updateActivity: (agentId, segment) =>
        set((s) => {
          const name = s.agents.find((a) => a.id === agentId)?.name ?? agentId
          const list = (s.activityPlan[agentId] ?? []).map((x) => (x.id === segment.id ? segment : x)).sort((a, b) => a.start - b.start)
          return {
            activityPlan: { ...s.activityPlan, [agentId]: list },
            auditLog: [
              entry(s.currentUser, "Schedule", "Updated activity", `${name} · ${ACTIVITY_BY_ID[segment.type].label} ${fmtHM(segment.start)}–${fmtHM(segment.end)}`),
              ...s.auditLog,
            ],
          }
        }),
      removeActivity: (agentId, activityId) =>
        set((s) => {
          const name = s.agents.find((a) => a.id === agentId)?.name ?? agentId
          const gone = s.activityPlan[agentId]?.find((x) => x.id === activityId)
          const activityPlan = { ...s.activityPlan }
          const rest = (activityPlan[agentId] ?? []).filter((x) => x.id !== activityId)
          if (rest.length) activityPlan[agentId] = rest
          else delete activityPlan[agentId]
          return {
            activityPlan,
            auditLog: [
              entry(
                s.currentUser,
                "Schedule",
                "Removed activity",
                gone ? `${name} · ${ACTIVITY_BY_ID[gone.type].label} ${fmtHM(gone.start)}–${fmtHM(gone.end)}` : `${name} · ${activityId}`,
              ),
              ...s.auditLog,
            ],
          }
        }),

      resetAgentSchedule: (agentId) =>
        set((s) => {
          const channelPlan = { ...s.channelPlan }
          const overtimePlan = { ...s.overtimePlan }
          delete channelPlan[agentId]
          delete overtimePlan[agentId]
          const name = s.agents.find((a) => a.id === agentId)?.name ?? agentId
          return {
            channelPlan,
            overtimePlan,
            auditLog: [entry(s.currentUser, "Schedule", "Reset channel schedule", `${name} · default alignment, OT removed`), ...s.auditLog],
          }
        }),

      thresholds: DEFAULT_THRESHOLDS,
      setThreshold: (key, value) =>
        set((s) => {
          const meta = THRESHOLD_META.find((m) => m.key === key)
          const fmt = (v: number) => (meta?.kind === "pct" ? `${(v * 100).toFixed(0)}%` : meta?.kind === "mins" ? `${v} min` : `${v}pp`)
          return {
            thresholds: { ...s.thresholds, [key]: value },
            auditLog: [
              entry(s.currentUser, "Config", "Changed threshold", `${meta?.label ?? key}: ${fmt(s.thresholds[key])} → ${fmt(value)}`),
              ...s.auditLog,
            ],
          }
        }),

      ruleState: DEFAULT_RULE_STATE,
      setRuleEnabled: (id, enabled) =>
        set((s) => {
          const rule = RULES.find((r) => r.id === id)
          return {
            ruleState: { ...s.ruleState, [id]: enabled },
            auditLog: [
              entry(s.currentUser, "Config", `${enabled ? "Enabled" : "Disabled"} automation rule`, rule?.name ?? id),
              ...s.auditLog,
            ],
          }
        }),

      pipelineAutoRun: {},
      setPipelineAutoRun: (jobId, on) =>
        set((s) => {
          const job = PIPELINE.find((j) => j.id === jobId)
          return {
            pipelineAutoRun: { ...s.pipelineAutoRun, [jobId]: on },
            auditLog: [
              entry(s.currentUser, "Config", on ? "Enabled scheduled run" : "Disabled scheduled run", job?.name ?? jobId),
              ...s.auditLog,
            ],
          }
        }),
      runPipelineJob: (jobId, scheduled = false) =>
        set((s) => {
          const trigger = scheduled ? "scheduled" : "manual"
          const jobName = PIPELINE.find((j) => j.id === jobId)?.name ?? jobId

          if (jobId === "ingest") {
            return {
              auditLog: [entry(s.currentUser, "Config", "Ran data ingest", `${s.queues.length} queue(s) refreshed · ${trigger} run`), ...s.auditLog],
            }
          }

          if (jobId === "forecast") {
            const forecasts = { ...s.forecasts }
            const forecastMethod = { ...s.forecastMethod }
            const refreshed: string[] = []
            for (const q of s.queues) {
              const overlay = s.importedActuals[q.id]
              if (!overlay || overlay.length === 0) continue
              const bt = backtest(q.id, overlay)
              forecasts[q.id] = generate(q.id, bt.best.id, overlay)
              forecastMethod[q.id] = bt.best.id
              refreshed.push(`${q.name} (${bt.best.name})`)
            }
            const detail = refreshed.length
              ? `Retrained ${refreshed.length} queue(s): ${refreshed.join(", ")} · ${trigger} run`
              : `No queues had imported actuals to retrain against · ${trigger} run`
            return {
              ...(refreshed.length ? { forecasts, forecastMethod } : {}),
              auditLog: [entry(s.currentUser, "Forecast", "Ran forecast refresh", detail), ...s.auditLog],
            }
          }

          if (jobId === "capacity") {
            const totals = s.queues.reduce(
              (acc, q) => {
                const sum = summarisePlan(buildPlan(s.forecasts[q.id] ?? [], q.aht, q, s.shrinkage, s.agents))
                return { req: acc.req + sum.reqHours, sched: acc.sched + sum.schedHours }
              },
              { req: 0, sched: 0 },
            )
            return {
              auditLog: [
                entry(s.currentUser, "Config", "Ran capacity rebuild", `${totals.req.toFixed(0)} required vs ${totals.sched.toFixed(0)} scheduled agent-hrs across ${s.queues.length} queue(s) · ${trigger} run`),
                ...s.auditLog,
              ],
            }
          }

          if (jobId === "schedule") {
            const res = optimiseBreaks(s.queues, s.forecasts, s.shrinkage, s.agents, s.shiftPatterns, s.breakOverrides)
            const detail = res.moved
              ? `${res.moved} break move(s) · under-target ${res.beforeUnder} → ${res.afterUnder} · ${trigger} run`
              : `No beneficial break moves found · ${trigger} run`
            return {
              ...(res.moved ? { breakOverrides: res.overrides } : {}),
              auditLog: [entry(s.currentUser, "Schedule", "Ran schedule optimiser", detail), ...s.auditLog],
            }
          }

          if (jobId === "rta") {
            const escalated = s.rta.filter(
              (r) => !inAdherence(r.actual, r.scheduled) && liveSecs(r) >= s.thresholds.escalateMins * 60,
            ).length
            return {
              auditLog: [
                entry(s.currentUser, "Real-Time", "Ran RTA monitor", `${s.rta.length} agent(s) polled · ${escalated} escalation(s) at grace ${s.thresholds.graceMins}min/escalate ${s.thresholds.escalateMins}min · ${trigger} run`),
                ...s.auditLog,
              ],
            }
          }

          return { auditLog: [entry(s.currentUser, "Config", "Ran automation job", `${jobName} · ${trigger} run`), ...s.auditLog] }
        }),

      alerts: [],
      recomputeAlerts: () => {
        // Auto-scan for skill re-balancing candidates first (SL dropping or a
        // volume spike on some queue) so a real recommendation is already
        // waiting — not gated behind someone manually clicking "Scan" on RTA.
        get().scanSkillRecommendations()
        set((s) => ({
          alerts: computeAlerts({
            queues: s.queues,
            forecasts: s.forecasts,
            shrinkage: s.shrinkage,
            agents: s.agents,
            rta: s.rta,
            nowIdx: s.nowIdx,
            thresholds: s.thresholds,
            ptoPending: s.ptoRequests.filter((r) => r.status === "Pending").length,
            swapsPending: s.swaps.filter((r) => r.status === "Pending").length,
            skillChangePending: s.skillChangeRecommendations.filter((r) => r.status === "Pending").length,
          }),
        }))
      },

      exceptions: seedExceptions(AGENTS),
      addException: (e) =>
        set((s) => {
          const agent = s.agents.find((a) => a.id === e.agentId)
          const fmt = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`
          const ex: AdherenceException = { ...e, id: "ex" + uid(), status: "Pending" }
          return {
            exceptions: [ex, ...s.exceptions],
            auditLog: [
              entry(s.currentUser, "Real-Time", "Raised adherence exception", `${agent?.name ?? e.agentId} · ${e.reason} · ${fmt(e.startMin)}–${fmt(e.endMin)}`),
              ...s.auditLog,
            ],
          }
        }),
      setExceptionStatus: (id, status) =>
        set((s) => {
          const ex = s.exceptions.find((x) => x.id === id)
          const agent = ex ? s.agents.find((a) => a.id === ex.agentId) : undefined
          return {
            exceptions: s.exceptions.map((x) => (x.id === id ? { ...x, status } : x)),
            auditLog: ex
              ? [entry(s.currentUser, "Real-Time", `${status} adherence exception`, `${agent?.name ?? ex.agentId} · ${ex.reason}`), ...s.auditLog]
              : s.auditLog,
          }
        }),
      applyException: (id) =>
        set((s) => {
          const ex = s.exceptions.find((x) => x.id === id)
          if (!ex || ex.status !== "Approved") return s
          const agent = s.agents.find((a) => a.id === ex.agentId)
          if (!agent) return s

          let breakOverrides = s.breakOverrides
          if (ex.kind === "breakChange") {
            const [shiftStartS] = agent.shift.split("–")
            const [h, m] = shiftStartS.split(":").map(Number)
            const shiftStart = h * 60 + m
            const current = effectiveSegments(agent, s.shiftPatterns, s.breakOverrides)
            const newSeg = {
              id: ex.segId && ex.segId !== "new" ? ex.segId : "seg" + uid(),
              type: ex.segType ?? "break",
              label: ex.segType === "lunch" ? "Lunch" : "Break",
              offsetMinutes: ex.startMin - shiftStart,
              durationMinutes: ex.endMin - ex.startMin,
            }
            const nextSegs =
              ex.segId && ex.segId !== "new"
                ? current.map((seg) => (seg.id === ex.segId ? newSeg : seg))
                : [...current, newSeg]
            breakOverrides = { ...s.breakOverrides, [agent.id]: nextSegs }
          }

          return {
            breakOverrides,
            exceptions: s.exceptions.map((x) => (x.id === id ? { ...x, status: "Applied" as ExceptionStatus } : x)),
            auditLog: [
              entry(
                s.currentUser,
                "Real-Time",
                ex.kind === "breakChange" ? "Applied break/shrinkage change" : "Applied adherence exception",
                `${agent.name} · ${ex.reason}`,
              ),
              ...s.auditLog,
            ],
          }
        }),

      messages: [],
      sendMessage: (m) =>
        set((s) => {
          const msg: TeamMessage = {
            id: "msg" + uid(),
            fromName: s.currentUser,
            fromRole: s.currentRole,
            audience: m.audience,
            agentId: m.agentId,
            team: m.team,
            text: m.text,
            urgent: m.urgent,
            ts: Date.now(),
            dismissedBy: [],
          }
          const target =
            m.audience === "agent"
              ? (s.agents.find((a) => a.id === m.agentId)?.name ?? m.agentId)
              : m.audience === "team"
                ? `Team ${m.team}`
                : "everyone"
          return {
            messages: [msg, ...s.messages],
            auditLog: [
              entry(s.currentUser, "Real-Time", "Sent message", `To ${target}${m.urgent ? " · urgent" : ""} · ${m.text}`),
              ...s.auditLog,
            ],
          }
        }),
      dismissMessage: (id, viewerKey) =>
        set((s) => ({
          messages: s.messages.map((m) =>
            m.id === id && !m.dismissedBy.includes(viewerKey)
              ? { ...m, dismissedBy: [...m.dismissedBy, viewerKey] }
              : m,
          ),
        })),

      skillChangeRecommendations: [],
      scanSkillRecommendations: () => {
        let added = 0
        set((s) => {
          const candidates = recommendSkillChanges(s.queues, s.forecasts, s.shrinkage, s.agents, s.nowIdx)
          const existingPending = new Set(
            s.skillChangeRecommendations
              .filter((r) => r.status === "Pending")
              .map((r) => `${r.agentId}:${r.toQueueId}`),
          )
          const fresh = candidates.filter((c) => !existingPending.has(`${c.agentId}:${c.toQueueId}`))
          added = fresh.length
          if (!fresh.length) return s
          const now = Date.now()
          const newRecs: SkillChangeRecommendation[] = fresh.map((c) => ({
            id: "sc" + uid(),
            agentId: c.agentId,
            agentName: c.agentName,
            fromQueueId: c.fromQueueId,
            fromQueueName: c.fromQueueName,
            toQueueId: c.toQueueId,
            toQueueName: c.toQueueName,
            reason: c.reason,
            generatedAt: now,
            status: "Pending",
          }))
          return {
            skillChangeRecommendations: [...newRecs, ...s.skillChangeRecommendations],
            auditLog: [
              entry(s.currentUser, "Real-Time", "Scanned for skill re-balancing", `${newRecs.length} new recommendation(s)`),
              ...s.auditLog,
            ],
          }
        })
        return added
      },
      approveSkillChange: (id, tier) =>
        set((s) => {
          const rec = s.skillChangeRecommendations.find((r) => r.id === id)
          if (!rec || rec.status !== "Pending") return s
          const updated: SkillChangeRecommendation = {
            ...rec,
            wfmApprovedBy: tier === "wfm" ? s.currentUser : rec.wfmApprovedBy,
            opsApprovedBy: tier === "ops" ? s.currentUser : rec.opsApprovedBy,
          }
          const bothApproved = !!updated.wfmApprovedBy && !!updated.opsApprovedBy

          if (!bothApproved) {
            return {
              skillChangeRecommendations: s.skillChangeRecommendations.map((r) => (r.id === id ? updated : r)),
              auditLog: [
                entry(
                  s.currentUser,
                  "Real-Time",
                  `${tier === "wfm" ? "WFM" : "Ops"} approved skill switch`,
                  `${rec.agentName} · ${rec.fromQueueName} → ${rec.toQueueName}`,
                ),
                ...s.auditLog,
              ],
            }
          }

          updated.status = "Applied"
          const agent = s.agents.find((a) => a.id === rec.agentId)
          return {
            agents: s.agents.map((a) =>
              a.id === rec.agentId
                ? { ...a, skills: [...new Set(a.skills.map((sk) => (sk === rec.fromQueueId ? rec.toQueueId : sk)))] }
                : a,
            ),
            skillChangeRecommendations: s.skillChangeRecommendations.map((r) => (r.id === id ? updated : r)),
            auditLog: [
              entry(
                s.currentUser,
                "Real-Time",
                "Applied RTA skill switch",
                `${agent?.name ?? rec.agentName} · ${rec.fromQueueName} → ${rec.toQueueName}`,
              ),
              ...s.auditLog,
            ],
          }
        }),
      rejectSkillChange: (id) =>
        set((s) => {
          const rec = s.skillChangeRecommendations.find((r) => r.id === id)
          return {
            skillChangeRecommendations: s.skillChangeRecommendations.map((r) =>
              r.id === id ? { ...r, status: "Rejected" as SkillChangeStatus } : r,
            ),
            auditLog: rec
              ? [
                  entry(s.currentUser, "Real-Time", "Rejected skill switch recommendation", `${rec.agentName} · ${rec.fromQueueName} → ${rec.toQueueName}`),
                  ...s.auditLog,
                ]
              : s.auditLog,
          }
        }),
    }),
    {
      name: "flowforce-wfm",
      // v6: Planner's Adherence access dropped to view (apply-only, via the
      // request workflow below) and Team Leader's dropped from edit to view
      // (they raise requests, not edit adherence directly) — another
      // values-only DEFAULT_PERMISSIONS change that needs an explicit reset,
      // same as v2-v4 before it. Also: AdherenceException gained a required
      // `kind` field — persisted exceptions from pre-v6 sessions lack it
      // entirely, which silently breaks the Applied-exception adherence
      // credit (scoreAgentDay filters on `e.kind === "exception"`), so those
      // get reseeded fresh rather than patched in place. (Bumped straight to
      // v6 because a v5 build without the exceptions reseed already shipped
      // and wrote version 5 into some browsers' localStorage.)
      // v7: schedules became per-date (scheduleDate + dayStore). Older state's
      // single day is taken to be today's.
      version: 7,
      migrate: (persisted, fromVersion) => {
        let state = persisted as Partial<{ permissions: PermissionMatrix; exceptions: AdherenceException[] }> | undefined
        if (state && fromVersion < 6) {
          state = { ...state, permissions: DEFAULT_PERMISSIONS, exceptions: seedExceptions(AGENTS) }
        }
        if (state && fromVersion < 7) {
          state = { ...state, scheduleDate: localISODate(), dayStore: {} } as typeof state
        }
        return state
      },
      // Every page outside Scheduling shows today, so a reload always starts there.
      onRehydrateStorage: () => (state) => {
        if (state && state.scheduleDate !== localISODate()) state.setScheduleDate(localISODate())
      },
      // persist everything a user changes so nothing is lost on refresh
      partialize: (s) => ({
        currentUser: s.currentUser,
        currentRole: s.currentRole,
        currentAgentId: s.currentAgentId,
        permissions: s.permissions,
        queues: s.queues,
        queueId: s.queueId,
        lobs: s.lobs,
        agents: s.agents,
        employeeProfiles: s.employeeProfiles,
        formerEmployees: s.formerEmployees,
        employeeChanges: s.employeeChanges,
        dataSources: s.dataSources,
        rta: s.rta,
        shiftPatterns: s.shiftPatterns,
        workRules: s.workRules,
        workCompliance: s.workCompliance,
        shrinkage: s.shrinkage,
        nowIdx: s.nowIdx,
        forecasts: s.forecasts,
        forecastMethod: s.forecastMethod,
        importedActuals: s.importedActuals,
        externalFactors: s.externalFactors,
        forecastDrivers: s.forecastDrivers,
        forecastPeriod: s.forecastPeriod,
        forecastTargets: s.forecastTargets,
        forecastAutomation: s.forecastAutomation,
        publishedForecasts: s.publishedForecasts,
        seasonalDistributions: s.seasonalDistributions,
        manualIntervalPatterns: s.manualIntervalPatterns,
        auditLog: s.auditLog,
        ptoRequests: s.ptoRequests,
        users: s.users,
        scenarios: s.scenarios,
        swaps: s.swaps,
        scheduleDate: s.scheduleDate,
        dayStore: s.dayStore,
        breakOverrides: s.breakOverrides,
        channelPlan: s.channelPlan,
        overtimePlan: s.overtimePlan,
        activityPlan: s.activityPlan,
        labourLaw: s.labourLaw,
        thresholds: s.thresholds,
        ruleState: s.ruleState,
        exceptions: s.exceptions,
        pipelineAutoRun: s.pipelineAutoRun,
        messages: s.messages,
        skillChangeRecommendations: s.skillChangeRecommendations,
      }),
    },
  ),
)
