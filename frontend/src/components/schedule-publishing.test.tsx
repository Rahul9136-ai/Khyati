import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { SchedulePopup } from "@/components/layout/schedule-popup"
import { MySchedule } from "@/components/my-schedule"
import { ScheduleDateBar } from "@/components/schedule-date-bar"
import { ScheduleOverview } from "@/components/schedule-overview"
import { api } from "@/lib/api"
import { addDays, datesBetween, fmtDay, localISODate, scheduleHorizon, schedulingWeekStart } from "@/lib/domain/horizon"
import { AGENTS } from "@/lib/domain/seed"
import { useScheduleSync } from "@/lib/scheduleSync"
import { useAuth } from "@/store/auth"
import { useWfm } from "@/store/wfm"

vi.mock("@/lib/api", () => ({
  api: { get: vi.fn(), put: vi.fn(), post: vi.fn() },
  setSessionExpiredHandler: vi.fn(),
  tokenStore: { access: null, refresh: null, set: vi.fn(), clear: vi.fn() },
}))
const get = vi.mocked(api.get)
const post = vi.mocked(api.post)

const today = localISODate()
const tomorrow = addDays(today, 1)
const [a01, a02] = AGENTS

function Where() {
  return <span data-testid="where">{useLocation().pathname + useLocation().search}</span>
}

function renderWith(ui: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route path="*" element={<>{ui}<Where /></>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  get.mockReset()
  post.mockReset()
  post.mockResolvedValue({ data: { data: {} } })
  useWfm.setState({ agents: AGENTS, breakOverrides: {}, channelPlan: {}, overtimePlan: {}, activityPlan: {}, scheduleDate: today, dayStore: {} })
  useScheduleSync.setState({ status: "synced", canWrite: true, planDate: today, serverAgents: {} })
  useAuth.setState({ user: { id: "u", email: "admin@x", full_name: "Admin", is_superuser: true, role_names: [], permission_codes: [] } })
})

describe("schedule change pop-up", () => {
  const note = (over: object) => ({ id: "n1", kind: "schedule_changed", title: "Your schedule changed · Mon 26 Oct", body: "Lunch 11:00 → 11:30", link: "/scheduling?date=2026-10-26", read_at: null, created_at: "2026-10-24T10:00:00Z", ...over })

  it("pops up schedule news (not other notifications) and marks it read on Got it", async () => {
    get.mockResolvedValue({ data: { data: [note({}), note({ id: "x", kind: "request_decided", title: "Leave approved" })] } })
    renderWith(<SchedulePopup />)
    const dialog = await screen.findByRole("dialog")
    expect(within(dialog).getByText("Your schedule changed · Mon 26 Oct")).toBeInTheDocument()
    expect(within(dialog).getByText("Lunch 11:00 → 11:30")).toBeInTheDocument()
    expect(screen.queryByText("Leave approved")).not.toBeInTheDocument()
    expect(get).toHaveBeenCalledWith("/notifications", { params: { unread_only: true } })

    fireEvent.click(within(dialog).getByRole("button", { name: "Got it" }))
    await waitFor(() => expect(post).toHaveBeenCalledWith("/notifications/n1/read"))
  })

  it("shows a TL digest line per agent and opens the day from View schedule", async () => {
    get.mockResolvedValue({ data: { data: [note({ title: "Team schedule changed · Mon 26 Oct", body: "Ava Mendez: Lunch 11:00 → 11:30\nLiam Carter: + Meeting 13:00–14:00" }), note({ id: "n2", kind: "schedule_published", title: "Team schedules published" })] } })
    renderWith(<SchedulePopup />)
    const dialog = await screen.findByRole("dialog")
    expect(within(dialog).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "Ava Mendez: Lunch 11:00 → 11:30",
      "Liam Carter: + Meeting 13:00–14:00",
    ])
    expect(within(dialog).getByText(/1 of 2 schedule updates/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole("button", { name: "View schedule" }))
    expect(screen.getByTestId("where").textContent).toBe("/scheduling?date=2026-10-26")
    await waitFor(() => expect(post).toHaveBeenCalledWith("/notifications/n1/read"))
  })
})

describe("3-month overview", () => {
  it("defaults to the Sunday–Saturday week and pages one week at a time", async () => {
    get.mockResolvedValue({ data: { data: [] } })
    const open = vi.fn()
    renderWith(<ScheduleOverview agents={[a01]} onOpenDate={open} mode="week" />)
    const sunday = schedulingWeekStart(today)
    const saturday = addDays(sunday, 6)
    expect(screen.getByRole("region", { name: "Weekly schedule overview" })).toBeInTheDocument()
    for (const date of datesBetween(sunday, saturday)) expect(screen.getByRole("button", { name: `Open ${fmtDay(date)}` })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: `Open ${fmtDay(addDays(saturday, 1))}` })).not.toBeInTheDocument()
    await waitFor(() => expect(get).toHaveBeenCalledWith("/scheduling/day-plans", { params: { start: sunday, end: saturday } }))
    fireEvent.click(screen.getByRole("button", { name: /Next week/ }))
    expect(screen.getByRole("button", { name: `Open ${fmtDay(addDays(sunday, 7))}` })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "This week" }))
    fireEvent.click(screen.getByRole("button", { name: `Open ${fmtDay(saturday)}` }))
    expect(open).toHaveBeenCalledWith(saturday)
    expect(schedulingWeekStart("2027-01-01")).toBe("2026-12-27")
    expect(schedulingWeekStart("2026-11-01")).toBe("2026-11-01")
  })

  it("opens the week containing a specifically selected date from the past year", () => {
    get.mockResolvedValue({ data: { data: [] } })
    renderWith(<ScheduleOverview agents={[a01]} onOpenDate={() => {}} mode="week" />)
    const requested = addDays(today, -180)
    act(() => useWfm.setState({ scheduleDate: requested }))
    const start = schedulingWeekStart(requested)
    expect(screen.getByRole("button", { name: `Open ${fmtDay(start)}` })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: `Open ${fmtDay(addDays(start, 6))}` })).toBeInTheDocument()
  })

  it("does not show drafts in the weekly view to a view-only user", async () => {
    useScheduleSync.setState({ canWrite: false, serverAgents: {} })
    get.mockResolvedValue({ data: { data: [{ plan_date: tomorrow, agent_key: a01.id, agent_name: a01.name, team: a01.team,
      shift_start: 540, shift_end: 1020, ot_minutes: 0, activities: [], version: 1, published: false }] } })
    renderWith(<ScheduleOverview agents={[a01]} onOpenDate={() => {}} mode="week" />)
    await waitFor(() => expect(get).toHaveBeenCalled())
    expect(screen.queryByRole("button", { name: new RegExp(`^${a01.name} · .* · 09:00–17:00 · draft$`) })).not.toBeInTheDocument()
  })

  it("draws the past 12 weeks and next 3 months 4 weeks at a time, published vs draft, and opens a day on click", async () => {
    const lastMonth = addDays(today, -10)
    get.mockResolvedValue({ data: { data: [
      { plan_date: tomorrow, agent_key: a01.id, agent_name: a01.name, team: a01.team, shift_start: 9 * 60, shift_end: 17 * 60 + 30, ot_minutes: 60, activities: ["meeting"], version: 2, published: true },
      { plan_date: lastMonth, agent_key: a01.id, agent_name: a01.name, team: a01.team, shift_start: 8 * 60, shift_end: 16 * 60 + 30, ot_minutes: 0, activities: [], version: 1, published: true },
    ] } })
    const onOpen = vi.fn()
    renderWith(<ScheduleOverview agents={[a01, a02]} onOpenDate={onOpen} />)
    const end = addDays(schedulingWeekStart(scheduleHorizon(today).end), 6)
    const start = addDays(schedulingWeekStart(today), -12 * 7)
    expect(get).toHaveBeenCalledWith("/scheduling/day-plans", { params: { start, end } })

    // ~190 cells: allow for a slow role query when the whole suite runs in parallel.
    const published = await screen.findByRole(
      "button",
      { name: new RegExp(`^${a01.name} · .* · 09:00–17:30 · Meeting · OT 1h · published$`) },
      { timeout: 5000 },
    )
    expect(published).toHaveTextContent("09:00")
    // Not saved on the server → the shift-pattern default, as a draft.
    const draft = () => screen.getAllByRole("button", { name: new RegExp(`^${a02.name} · .* · 07:00–15:30 · draft$`) })
    expect(draft()).toHaveLength(28 - new Date(`${today}T12:00:00`).getDay()) // no invented past days
    const total = Math.ceil(datesBetween(start, end).length / 7)
    // opens on the 4 weeks from today (weeks 13–16: twelve past weeks come first)
    expect(screen.getByText(`· weeks 13–16 of ${total}`)).toBeInTheDocument()

    // Step through the horizon and back.
    fireEvent.click(screen.getByRole("button", { name: /Next 4 weeks/ }))
    expect(screen.getByText(`· weeks 17–20 of ${total}`)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: `Open ${fmtDay(addDays(schedulingWeekStart(today), 28))}` })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: `Open ${fmtDay(tomorrow)}` })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "This week" }))
    expect(screen.getByText(`· weeks 13–16 of ${total}`)).toBeInTheDocument()

    // Look back: past days show what was saved then; nothing is made up for the rest.
    fireEvent.click(screen.getByRole("button", { name: /Previous 4 weeks/ }))
    expect(screen.getByText(`· weeks 9–12 of ${total}`)).toBeInTheDocument()
    expect(screen.getByText(/Past days show what was saved then/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: new RegExp(`^${a01.name} · .* · 08:00–16:30 · published$`) })).toBeInTheDocument()
    expect(screen.queryAllByRole("button", { name: new RegExp(`^${a02.name} · .* · draft$`) })).toHaveLength(0)
    fireEvent.click(screen.getByRole("button", { name: /Previous 4 weeks/ }))
    fireEvent.click(screen.getByRole("button", { name: /Previous 4 weeks/ }))
    expect(screen.getByText(`· weeks 1–4 of ${total}`)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Previous 4 weeks/ })).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "This week" }))

    // Paging redraws the cells — find it again.
    fireEvent.click(screen.getByRole("button", { name: published.getAttribute("aria-label")! }))
    expect(onOpen).toHaveBeenCalledWith(tomorrow)
    fireEvent.click(screen.getByRole("button", { name: /Schedules — past 12 weeks and next 3 months/ })) // collapses
    expect(screen.queryByRole("table")).not.toBeInTheDocument()
  })

  it("shows week offs, leave and absence in place of the shift, with totals", async () => {
    const day = (date: string, activities: string[]) => ({ plan_date: date, agent_key: a01.id, agent_name: a01.name, team: a01.team, shift_start: 540, shift_end: 1020, ot_minutes: 0, activities, version: 1, published: true })
    get.mockResolvedValue({ data: { data: [day(tomorrow, ["leave"]), day(addDays(today, 2), ["absence", "meeting"]), day(addDays(today, 3), ["meeting"])] } })
    // a02 has Sat–Sun off by work rule: unsaved dates show OFF from the rule.
    useWfm.setState({ agents: AGENTS.map((a) => (a.id === a02.id ? { ...a, weekOff: [5, 6], weekOffMode: "fixed" as const } : a)) })
    renderWith(<ScheduleOverview agents={[a01, useWfm.getState().agents[1]]} onOpenDate={() => {}} />)

    const leave = await screen.findByRole("button", { name: new RegExp(`^${a01.name} · .* · Leave · published$`) }, { timeout: 5000 })
    expect(leave).toHaveTextContent("LV")
    const absent = screen.getByRole("button", { name: new RegExp(`^${a01.name} · .* · Absence · Meeting · published$`) })
    expect(absent).toHaveTextContent("ABS")
    expect(screen.getByRole("button", { name: new RegExp(`^${a01.name} · .* · 09:00–17:00 · Meeting · published$`) })).toHaveTextContent("09:00")

    const start = schedulingWeekStart(today)
    // Today comes from the live timeline (no week off marked there), so it's left out.
    // Counted over the 4 weeks on screen.
    const weekends = datesBetween(start, addDays(start, 27)).filter((d) => d > today && [0, 6].includes(new Date(`${d}T00:00:00`).getDay())).length
    const offs = screen.getAllByRole("button", { name: new RegExp(`^${a02.name} · .* · Week off · draft$`) })
    expect(offs).toHaveLength(weekends)
    expect(offs[0]).toHaveTextContent("OFF")
    expect(screen.getByText(`${weekends} OFF`)).toBeInTheDocument() // a02's tally
    expect(screen.getByText("1 ABS · 1 LV")).toBeInTheDocument() // a01's tally
  })

  it("view-only users see only published days", async () => {
    useScheduleSync.setState({ canWrite: false, serverAgents: {} })
    get.mockResolvedValue({ data: { data: [] } })
    renderWith(<ScheduleOverview agents={[a02]} onOpenDate={() => {}} />)
    await waitFor(() => expect(get).toHaveBeenCalled())
    expect(screen.getAllByRole("button", { name: new RegExp(`^${a02.name} · .* · not published$`) }).length).toBeGreaterThanOrEqual(27)
  })

  it("identifies each activity colour and shows every activity on a shift", async () => {
    get.mockResolvedValue({ data: { data: [{ plan_date: tomorrow, agent_key: a01.id, agent_name: a01.name, team: a01.team, shift_start: 540, shift_end: 1020, ot_minutes: 0, activities: ["meeting", "training", "coaching", "vto"], version: 1, published: true }] } })
    renderWith(<ScheduleOverview agents={[a01]} onOpenDate={() => {}} />)
    const legend = screen.getByLabelText("Activity colour legend")
    for (const name of ["Meeting", "Training", "Coaching", "VTO"]) expect(within(legend).getAllByText(name).length).toBeGreaterThan(0)
    const shift = await screen.findByRole("button", { name: new RegExp(`^${a01.name} · .* · 09:00–17:00 · Meeting, Training, Coaching, VTO · published$`) })
    expect(shift.querySelectorAll("i")).toHaveLength(4)
  })

  it("uses readable labels and distinct colours for week off and activities in the weekly view", async () => {
    const nextSunday = addDays(schedulingWeekStart(today), 7)
    const day = (date: string, activities: string[]) => ({ plan_date: date, agent_key: a01.id, agent_name: a01.name, team: a01.team, shift_start: 540, shift_end: 1020, ot_minutes: 0, activities, version: 1, published: true })
    get.mockResolvedValue({ data: { data: [day(nextSunday, ["off"]), day(addDays(nextSunday, 1), ["meeting", "training"])] } })
    renderWith(<ScheduleOverview agents={[a01]} onOpenDate={() => {}} mode="week" />)
    fireEvent.click(screen.getByRole("button", { name: /Next week/ }))
    const off = await screen.findByRole("button", { name: new RegExp(`^${a01.name} · .* · Week off · published$`) })
    expect(off).toHaveTextContent("Week off")
    expect(off).toHaveStyle({ background: "#1d4ed8" })
    const shift = screen.getByRole("button", { name: new RegExp(`^${a01.name} · .* · 09:00–17:00 · Meeting, Training · published$`) })
    expect(shift).toHaveTextContent("MTG")
    expect(shift).toHaveTextContent("TRN")
  })
})

describe("date bar", () => {
  it("shows the day's publish state and steps through the 3-month range", async () => {
    useScheduleSync.setState({ serverAgents: Object.fromEntries(AGENTS.map((a, i) => [a.id, { published: i < 10 }])) })
    renderWith(<ScheduleDateBar canPublish />)
    expect(screen.getByText(`Published for 10/${AGENTS.length}`)).toBeInTheDocument()
    expect(screen.getByLabelText("Schedule date")).toHaveAttribute("max", scheduleHorizon(today).end)

    fireEvent.click(screen.getByRole("button", { name: "Next day" }))
    await waitFor(() => expect(useWfm.getState().scheduleDate).toBe(tomorrow))
    expect(screen.getByRole("button", { name: "Publish" })).toBeEnabled()
  })

  it("publishes the chosen range from the dialog", async () => {
    get.mockResolvedValue({ data: { data: [] } }) // nothing saved yet → every day gets filled
    post.mockImplementation(async (url: string, body: unknown) => {
      if (url.endsWith("/fill")) return { data: { data: { created: (body as { items: unknown[] }).items.length, existing: 0 } } }
      return { data: { data: { start: today, end: today, days: 1, agents: AGENTS.length, published: AGENTS.length, unchanged: 0, notified: 3 } } }
    })
    useScheduleSync.setState({ serverAgents: {} })
    renderWith(<ScheduleDateBar canPublish />)
    expect(screen.getByText("Draft")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Publish" }))
    const dialog = screen.getByRole("dialog")
    fireEvent.click(within(dialog).getByLabelText(/^This day/))
    fireEvent.click(within(dialog).getByRole("button", { name: "Publish" }))

    expect(await within(dialog).findByText(/agent-days published/)).toHaveTextContent(`${AGENTS.length} agent-days published (1 day · ${AGENTS.length} agents)`)
    expect(within(dialog).getByText("3 agent/team-leader logins notified.")).toBeInTheDocument()
    expect(post).toHaveBeenCalledWith("/scheduling/day-plans/publish", { start: today, end: today, note: "" })
  })

  it("flags changes to published schedules until they're published, then reports them as updated", async () => {
    useScheduleSync.setState({ serverAgents: Object.fromEntries(AGENTS.map((a, i) => [a.id, { published: true, changed: i < 2 }])) })
    get.mockResolvedValue({ data: { data: [] } })
    post.mockImplementation(async (url: string) => (url.endsWith("/fill")
      ? { data: { data: { created: 0, existing: 0 } } }
      : { data: { data: { start: today, end: today, days: 1, agents: AGENTS.length, published: 0, updated: 2, unchanged: AGENTS.length - 2, notified: 3 } } }))
    renderWith(<ScheduleDateBar canPublish />)
    expect(screen.getByText("2 changes not published")).toHaveAttribute("title", expect.stringMatching(/one notification/))

    fireEvent.click(screen.getByRole("button", { name: "Publish" }))
    const dialog = screen.getByRole("dialog")
    expect(within(dialog).getByText(/wait until you publish again; then each agent and their team leader get one notification/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByLabelText(/^This day/))
    fireEvent.click(within(dialog).getByRole("button", { name: "Publish" }))
    expect(await within(dialog).findByText(/agent-days published/)).toHaveTextContent(`· 2 updated with your changes · ${AGENTS.length - 2} already published, unchanged`)
    expect(within(dialog).getByText("3 agent/team-leader logins notified.")).toBeInTheDocument()
  })

  it("hides Publish from people who can't publish", () => {
    renderWith(<ScheduleDateBar canPublish={false} />)
    expect(screen.queryByRole("button", { name: "Publish" })).not.toBeInTheDocument()
  })

  it("generates future weeks as drafts, then offers to publish them", async () => {
    const put = vi.mocked(api.put)
    put.mockReset()
    put.mockResolvedValue({ data: { data: {} } })
    get.mockImplementation(async (url: string) => {
      if (url.endsWith("/schedule_horizon")) throw { status: 404, message: "not saved" }
      return { data: { data: [] } }
    })
    post.mockImplementation(async (url: string, body: unknown) => {
      if (url.endsWith("/fill")) return { data: { data: { created: (body as { items: unknown[] }).items.length, existing: 0 } } }
      return { data: { data: {} } }
    })
    renderWith(<ScheduleDateBar canPublish />)
    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    const dialog = screen.getByRole("dialog")
    const end = addDays(today, 26 * 7 - 1)
    fireEvent.click(within(dialog).getByLabelText(/^Next 26 weeks/))
    fireEvent.click(within(dialog).getByRole("button", { name: "Generate" }))

    expect(await within(dialog).findByText(`${(AGENTS.length * 26 * 7).toLocaleString()} draft schedules created.`, { exact: false })).toBeInTheDocument()
    expect(within(dialog).getByText(/can't see the drafts yet/)).toBeInTheDocument()
    expect(put).toHaveBeenCalledWith("/scheduling/settings/schedule_horizon", { value: { through: end } })
    expect(post).not.toHaveBeenCalledWith("/scheduling/day-plans/publish", expect.anything())

    fireEvent.click(within(dialog).getByRole("button", { name: /Publish these/ }))
    const publish = screen.getByRole("dialog")
    expect(within(publish).getByLabelText("Custom range")).toBeChecked()
    expect(within(publish).getByLabelText("Publish from")).toHaveValue(today)
    expect(within(publish).getByLabelText("Publish to")).toHaveValue(end)
  })

  it("lets the date bar reach the generated weeks", async () => {
    const through = addDays(today, 200)
    get.mockImplementation(async (url: string) => ({ data: { data: url.endsWith("/schedule_horizon") ? { key: "schedule_horizon", value: { through }, version: 1 } : [] } }))
    renderWith(<ScheduleDateBar canPublish />)
    await waitFor(() => expect(screen.getByLabelText("Schedule date")).toHaveAttribute("max", through))
    expect(screen.getByText(/^Past year and generated through/)).toBeInTheDocument()
  })

  it("hides Generate from people who can't edit schedules", () => {
    useScheduleSync.setState({ canWrite: false })
    renderWith(<ScheduleDateBar canPublish={false} />)
    expect(screen.queryByRole("button", { name: "Generate" })).not.toBeInTheDocument()
  })
})

describe("my schedule (agent view)", () => {
  it("opens this Sunday–Saturday week when requested and allows other periods", async () => {
    useAuth.setState({ user: { id: "u", email: "ava@x", full_name: "Ava", is_superuser: false, role_names: ["Employee"], permission_codes: ["schedule:read"] } })
    get.mockImplementation(async (url: string) => ({ data: { data: url === "/scheduling/my-schedule" ? { agent_keys: [a01.id], days: [] } : [] } }))
    renderWith(<MySchedule agentId={a01.id} onOpenDate={() => {}} defaultPeriod="week" />)
    const sunday = schedulingWeekStart(today)
    await waitFor(() => expect(get).toHaveBeenCalledWith("/scheduling/my-schedule", { params: { start: sunday, end: addDays(sunday, 6) } }))
    expect(screen.getByRole("button", { name: "This week" })).toHaveAttribute("aria-pressed", "true")
    expect(await screen.findAllByText("No published schedule")).toHaveLength(7)
    fireEvent.click(screen.getByRole("button", { name: "Previous week" }))
    await waitFor(() => expect(get).toHaveBeenCalledWith("/scheduling/my-schedule", { params: { start: addDays(sunday, -7), end: addDays(sunday, -1) } }))
    fireEvent.click(screen.getByRole("button", { name: "This week" }))
    expect(screen.getByText(/My schedule — week · Sunday–Saturday/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Custom dates" }))
    expect(screen.getByLabelText("Schedule from")).toBeInTheDocument()
  })

  it("lists a signed-in agent's published days", async () => {
    useAuth.setState({ user: { id: "u", email: "ava@x", full_name: "Ava", is_superuser: false, role_names: ["Employee"], permission_codes: ["schedule:read"] } })
    get.mockResolvedValue({ data: { data: { agent_keys: [a01.id], days: [{
      plan_date: tomorrow, agent_key: a01.id, agent_name: a01.name, team: "Alpha", shift_start: 420, shift_end: 930,
      breaks: [{ id: "b2", type: "lunch", label: "Lunch", start: 660, end: 690 }],
      channels: [{ id: "p", channel: "phone", start: 420, end: 660 }, { id: "e", channel: "email", start: 660, end: 930 }],
      overtime: [{ id: "o", channel: "chat", start: 930, end: 990 }],
      activities: [{ id: "m", type: "training", start: 780, end: 840 }],
    }] } } })
    const onOpen = vi.fn()
    renderWith(<MySchedule agentId={a01.id} onOpenDate={onOpen} />)
    const row = await screen.findByRole("button", { name: /07:00–15:30/ })
    expect(row).toHaveTextContent("Phone 07:00–11:00")
    expect(row).toHaveTextContent("Email 11:00–15:30")
    expect(row).toHaveTextContent("Lunch 11:00")
    expect(row).toHaveTextContent("Training 13:00–14:00")
    expect(row).toHaveTextContent("OT Chat 15:30–16:30")
    expect(get.mock.calls.map((c) => c[0])).toContain("/scheduling/my-schedule")
    fireEvent.click(row)
    expect(onOpen).toHaveBeenCalledWith(tomorrow)
  })

  it("shows a whole day off or on leave as that, not as a shift", async () => {
    useAuth.setState({ user: { id: "u", email: "ava@x", full_name: "Ava", is_superuser: false, role_names: ["Employee"], permission_codes: ["schedule:read"] } })
    const base = { agent_key: a01.id, agent_name: a01.name, team: "Alpha", shift_start: 540, shift_end: 1020, breaks: [{ id: "b", type: "break", label: "Break", start: 640, end: 655 }], channels: [{ id: "p", channel: "phone", start: 540, end: 1020 }], overtime: [] }
    get.mockResolvedValue({ data: { data: { agent_keys: [a01.id], days: [
      { ...base, plan_date: tomorrow, activities: [{ id: "week-off", type: "off", start: 540, end: 1020, note: "Week off" }] },
      { ...base, plan_date: addDays(today, 2), activities: [{ id: "l", type: "leave", start: 540, end: 1020, note: "Family wedding" }] },
    ] } } })
    renderWith(<MySchedule agentId={a01.id} onOpenDate={() => {}} />)
    expect(await screen.findByText("Week off — not working")).toBeInTheDocument()
    expect(screen.getByText("Leave — not working · Family wedding")).toBeInTheDocument()
    expect(screen.queryByText(/09:00–17:00/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Phone/)).not.toBeInTheDocument()
  })

  it("staff previewing the Agent view get that agent's published days", async () => {
    get.mockResolvedValue({ data: { data: [] } })
    renderWith(<MySchedule agentId={a01.id} onOpenDate={() => {}} />)
    expect(await screen.findByText(/No published schedule yet/)).toBeInTheDocument()
    expect(get.mock.calls.map((c) => c[0])).toContain(`/scheduling/agent-schedule/${a01.id}`)
  })
})
