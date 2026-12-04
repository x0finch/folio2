import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ReactNode, Suspense } from "react";
import { IntlProvider } from "use-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InputError } from "@/lib/core/input-error";
import { BalancePrivacyProvider } from "@/lib/hooks/use-balance-privacy";
import { messages } from "@/lib/i18n/messages";
import type {
  MemoryItem,
  MemoryView,
  SeriesItem,
  TaskItem,
  TasksView,
} from "@/lib/queries/assistant";
import { endOfLocalDay } from "@/routes/_authed/-assistant/memory-view";
import { readableText } from "./helpers/readable-text";

// The memory screen as its owner uses it: what the assistant keeps and where each memory came from,
// searching and filtering on the server, adding, correcting and forgetting, the goals and profile as
// text, and the secret it refuses to keep.

const server = vi.hoisted(() => ({
  getMemory: vi.fn(),
  addMemory: vi.fn(),
  updateMemory: vi.fn(),
  deleteMemory: vi.fn(),
  clearMemories: vi.fn(),
  setGoals: vi.fn(),
  setProfile: vi.fn(),
  getSkills: vi.fn(),
  getSkillVersions: vi.fn(),
  saveSkill: vi.fn(),
  setSkillEnabled: vi.fn(),
  restoreSkill: vi.fn(),
  deleteSkill: vi.fn(),
  getTasks: vi.fn(),
  runTask: vi.fn(),
  pauseTask: vi.fn(),
  resumeTask: vi.fn(),
  removeTask: vi.fn(),
  getSeries: vi.fn(),
  getSeriesPoints: vi.fn(),
  deleteSeries: vi.fn(),
  getFiles: vi.fn(),
  getFile: vi.fn(),
  deleteFile: vi.fn(),
}));
vi.mock("@/lib/server/assistant", () => server);
const toastError = vi.hoisted(() => vi.fn());
vi.mock("@folio/ui", async (orig) => ({
  ...(await orig<object>()),
  toast: { error: toastError, success: vi.fn() },
}));

const { MemoryBody } = await import("@/routes/_authed/-assistant/memory-sheet");
const { SkillsTab } = await import("@/routes/_authed/-assistant/skills-tab");

const AT = Date.UTC(2026, 11, 1, 9, 30);

const memory = (over: Partial<MemoryItem> = {}): MemoryItem => ({
  id: "m1",
  text: "Reports in EUR, not USD",
  source: "owner",
  importance: 4,
  expiresAt: null,
  createdAt: AT,
  updatedAt: AT,
  lastUsedAt: null,
  ...over,
});

const view = (over: Partial<MemoryView> = {}): MemoryView => ({
  memories: [
    memory(),
    memory({
      id: "m2",
      text: "Travelling until the 12th",
      source: "bot",
      importance: 2,
      expiresAt: Date.UTC(2026, 11, 12, 23, 59),
    }),
  ],
  total: 2,
  goals: "Watch my BTC allocation",
  profile: "",
  ...over,
});

const task = (over: Partial<TaskItem> = {}): TaskItem => ({
  id: "t1",
  note: "Send the weekly summary",
  nextAt: Date.UTC(2026, 11, 6, 8),
  repeats: { at: 9 * 60, days: ["sun"] },
  memory: "m1",
  memoryText: "Wants a summary every Sunday",
  skill: "s1",
  skillName: "Weekly review",
  channel: null,
  routine: false,
  paused: false,
  history: [],
  ...over,
});

const tasks = (over: Partial<TasksView> = {}): TasksView => ({
  tasks: [
    task({
      channel: "telegram",
      history: [
        { at: AT, byOwner: true, outcome: "sent", sent: ["Net value $12,400, up 3%."], why: null },
        {
          at: AT - 7 * 86_400_000,
          byOwner: false,
          outcome: "silent",
          sent: [],
          why: "Nothing had moved since Friday.",
        },
      ],
    }),
    task({
      id: "t2",
      note: "Check the ETH move",
      nextAt: null,
      repeats: null,
      memory: null,
      memoryText: null,
      skill: null,
      skillName: null,
      paused: true,
    }),
    task({
      id: "look-around",
      note: "This is your regular look around",
      nextAt: AT + 6 * 3_600_000,
      repeats: null,
      memory: null,
      memoryText: null,
      skill: null,
      skillName: null,
      routine: true,
    }),
  ],
  timeZone: "Europe/Berlin",
  ...over,
});

function mount(children: ReactNode = <MemoryBody />, locale: "en" | "zh" = "en") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={messages[locale]} timeZone="UTC" now={new Date(AT)}>
        <Suspense fallback={<p>loading</p>}>{children}</Suspense>
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const rowOf = (text: string) => screen.getByText(text).closest("li") as HTMLElement;

beforeEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = "";
  server.getMemory.mockResolvedValue(view());
  server.getTasks.mockResolvedValue(tasks());
  server.getFiles.mockResolvedValue([]);
  for (const write of [
    server.addMemory,
    server.updateMemory,
    server.deleteMemory,
    server.clearMemories,
    server.setGoals,
    server.setProfile,
    server.saveSkill,
    server.setSkillEnabled,
    server.restoreSkill,
    server.deleteSkill,
    server.runTask,
    server.pauseTask,
    server.resumeTask,
    server.removeTask,
    server.deleteSeries,
    server.deleteFile,
  ])
    write.mockResolvedValue({});
});

describe("the memory list", () => {
  it("shows each memory with where it came from, how much it matters and how long it lasts", async () => {
    mount();
    await screen.findByText("Reports in EUR, not USD");
    expect(
      within(rowOf("Reports in EUR, not USD")).getByText(
        "You told it · High importance · Permanent",
      ),
    ).toBeTruthy();
    expect(
      within(rowOf("Travelling until the 12th")).getByText(
        "It noticed · Low importance · Until Dec 12",
      ),
    ).toBeTruthy();
    expect(screen.getByText("2 memories")).toBeTruthy();
  });

  it("searches and filters on the server", async () => {
    mount();
    await screen.findByText("Reports in EUR, not USD");
    server.getMemory.mockResolvedValue(view({ memories: [memory()] }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Search memories" }), {
      target: { value: "euro" },
    });
    await waitFor(() =>
      expect(server.getMemory).toHaveBeenLastCalledWith({
        data: { query: "euro", source: undefined, durability: undefined },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "All sources" }));
    fireEvent.click(await screen.findByRole("option", { name: "You added" }));
    await waitFor(() =>
      expect(server.getMemory).toHaveBeenLastCalledWith({
        data: { query: "euro", source: "manual", durability: undefined },
      }),
    );
    server.getMemory.mockResolvedValue(view({ memories: [] }));
    fireEvent.click(screen.getByRole("button", { name: "Any duration" }));
    fireEvent.click(await screen.findByRole("option", { name: "Temporary" }));
    expect(await screen.findByText("No memories match.")).toBeTruthy();
  });

  it("says when nothing is remembered yet, without the clear button", async () => {
    server.getMemory.mockResolvedValue(view({ memories: [], total: 0 }));
    mount();
    expect(await screen.findByText("Nothing remembered yet.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Clear all" })).toBeNull();
  });

  it("with balances hidden, what it remembers is masked until tapped", async () => {
    const { container } = mount(
      <BalancePrivacyProvider hideBalances>
        <MemoryBody />
      </BalancePrivacyProvider>,
    );
    await screen.findByText("2 memories");
    expect(readableText(container)).not.toContain("Reports in EUR");
    fireEvent.click(
      screen.getAllByRole("button", { name: "Balance hidden — tap to reveal" })[0] as HTMLElement,
    );
    expect(readableText(container)).toContain("Reports in EUR, not USD");
  });
});

describe("changing what it remembers", () => {
  it("adds a memory of the owner's own, lasting or until the end of a day", async () => {
    mount();
    await screen.findByText("2 memories");
    fireEvent.click(screen.getByRole("button", { name: "Add a memory" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Memory" }), {
      target: { value: "  Never trades perps  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(server.addMemory).toHaveBeenCalledWith({
        data: { text: "Never trades perps", importance: 3, expiresAt: null },
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Add a memory" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Memory" }), {
      target: { value: "On holiday" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Permanent" }));
    fireEvent.click(await screen.findByRole("option", { name: "Temporary" }));
    fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2026-12-20" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(server.addMemory).toHaveBeenLastCalledWith({
        data: { text: "On holiday", importance: 3, expiresAt: endOfLocalDay("2026-12-20") },
      }),
    );
  });

  it("corrects a memory in place: text, importance, and lasting instead of temporary", async () => {
    mount();
    await screen.findByText("Travelling until the 12th");
    fireEvent.click(
      within(rowOf("Travelling until the 12th")).getByRole("button", { name: "Edit memory" }),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Memory" }), {
      target: { value: "Lives in Lisbon" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Low importance" }));
    fireEvent.click(await screen.findByRole("option", { name: "Top importance" }));
    fireEvent.click(screen.getByRole("button", { name: "Temporary" }));
    fireEvent.click(await screen.findByRole("option", { name: "Permanent" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(server.updateMemory).toHaveBeenCalledWith({
        data: { id: "m2", text: "Lives in Lisbon", importance: 5, expiresAt: null },
      }),
    );
  });

  it("forgets one memory, and all of them only once confirmed", async () => {
    mount();
    await screen.findByText("Reports in EUR, not USD");
    fireEvent.click(
      within(rowOf("Reports in EUR, not USD")).getByRole("button", { name: "Delete memory" }),
    );
    await waitFor(() => expect(server.deleteMemory).toHaveBeenCalledWith({ data: { id: "m1" } }));

    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    expect(await screen.findByText("Forget all 2 memories? This can't be undone.")).toBeTruthy();
    expect(server.clearMemories).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Forget all" }));
    await waitFor(() => expect(server.clearMemories).toHaveBeenCalled());
  });

  it("says plainly when the server refuses to keep a secret", async () => {
    server.addMemory.mockRejectedValue(
      new InputError("memory: this looks like a secret", { code: "secret" }),
    );
    mount();
    await screen.findByText("2 memories");
    fireEvent.click(screen.getByRole("button", { name: "Add a memory" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Memory" }), {
      target: { value: "my password is hunter22" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        "This looks like a key, password or seed phrase. Secrets are never remembered.",
      ),
    );
  });
});

describe("goals and profile", () => {
  it("edits the goals and the assistant's picture of the owner as plain text", async () => {
    mount();
    await screen.findByText("2 memories");
    fireEvent.click(screen.getByRole("tab", { name: "Goals" }));
    expect(await screen.findByText("Watch my BTC allocation")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Tell me about big moves " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(server.setGoals).toHaveBeenCalledWith({ data: { text: "Tell me about big moves" } }),
    );

    fireEvent.click(screen.getByRole("tab", { name: "About you" }));
    expect(await screen.findByText("Your assistant hasn't written this yet.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "A patient long-term holder" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(server.setProfile).toHaveBeenCalledWith({
        data: { text: "A patient long-term holder" },
      }),
    );
  });
});

describe("the skills tab", () => {
  const skill = {
    id: "s1",
    name: "Weekly review",
    description: "When the Monday review is due.",
    body: "1. Holdings.\n2. Three bullets.",
    tools: ["get_holdings"],
    attachments: [],
    enabled: true,
    writtenBy: "bot" as const,
    version: 2,
    updatedAt: AT,
    lastUsedAt: AT,
  };
  const version = (n: number, writtenBy: "owner" | "bot") => ({
    version: n,
    name: skill.name,
    description: skill.description,
    body: skill.body,
    writtenBy,
    updatedAt: AT,
  });
  beforeEach(() => {
    server.getSkills.mockResolvedValue([
      skill,
      { ...skill, id: "s2", name: "Morning news", writtenBy: "owner", lastUsedAt: null },
    ]);
    server.getSkillVersions.mockResolvedValue([version(2, "owner"), version(1, "bot")]);
  });

  it("lists each skill with who wrote it and when it was last followed", async () => {
    mount(<SkillsTab />);
    await screen.findByText("Weekly review");
    expect(within(rowOf("Weekly review")).getByText("It wrote it · used Dec 1")).toBeTruthy();
    expect(within(rowOf("Morning news")).getByText("You wrote it · not used yet")).toBeTruthy();
  });

  it("disables one, edits its text, and restores an earlier version", async () => {
    mount(<SkillsTab />);
    await screen.findByText("Weekly review");
    fireEvent.click(screen.getByRole("switch", { name: "Use this skill: Weekly review" }));
    await waitFor(() =>
      expect(server.setSkillEnabled).toHaveBeenCalledWith({ data: { id: "s1", enabled: false } }),
    );
    fireEvent.click(within(rowOf("Weekly review")).getByRole("button", { name: "Edit skill" }));
    fireEvent.change(
      screen.getByRole("textbox", { name: "Steps, and what the result should look like" }),
      { target: { value: `${skill.body}\n3. End with a question.` } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(server.saveSkill).toHaveBeenCalledWith({
        data: {
          id: "s1",
          name: "Weekly review",
          description: "When the Monday review is due.",
          body: "1. Holdings.\n2. Three bullets.\n3. End with a question.",
        },
      }),
    );
    fireEvent.click(within(rowOf("Weekly review")).getByRole("button", { name: "Edit skill" }));
    expect(await screen.findByText("Version 1 · It wrote it · Dec 1, 9:30 AM")).toBeTruthy();
    expect(screen.queryByText(/^Version 2/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(() =>
      expect(server.restoreSkill).toHaveBeenCalledWith({ data: { id: "s1", version: 1 } }),
    );
  });
});

describe("the tasks", () => {
  const openTasks = async (locale: "en" | "zh" = "en") => {
    mount(<MemoryBody />, locale);
    await screen.findByText("Reports in EUR, not USD");
    fireEvent.click(screen.getByRole("tab", { name: locale === "en" ? "Tasks" : "任务" }));
    await screen.findByText("Send the weekly summary");
  };

  it("shows each task's next time in the assistant's zone, how it repeats and the memory it serves", async () => {
    await openTasks();
    const weekly = rowOf("Send the weekly summary");
    // 08:00 UTC is 09:00 in Berlin, the zone the assistant keeps its schedule in.
    expect(
      within(weekly).getByText("Next Sun, Dec 6, 09:00 · Every Sun at 09:00 · Sent via Telegram"),
    ).toBeTruthy();
    expect(within(weekly).getByText("For: Wants a summary every Sunday")).toBeTruthy();
    expect(within(weekly).getByText("How: skill Weekly review")).toBeTruthy();
    expect(within(rowOf("Check the ETH move")).getByText("Paused · Once")).toBeTruthy();
    expect(screen.getByText("Regular look around")).toBeTruthy();
    expect(screen.queryByText("This is your regular look around")).toBeNull();
  });

  it("shows what each past run sent, or why it sent nothing", async () => {
    await openTasks();
    const weekly = rowOf("Send the weekly summary");
    expect(within(weekly).queryByText("Net value $12,400, up 3%.")).toBeNull();
    fireEvent.click(within(weekly).getByRole("button", { name: "2 past runs" }));
    expect(within(weekly).getByText("Tue, Dec 1, 10:30 · Sent · run by you")).toBeTruthy();
    expect(within(weekly).getByText("Net value $12,400, up 3%.")).toBeTruthy();
    expect(within(weekly).getByText("Tue, Nov 24, 10:30 · Nothing to say")).toBeTruthy();
    expect(within(weekly).getByText("Nothing had moved since Friday.")).toBeTruthy();
    expect(within(rowOf("Check the ETH move")).getByText("Not run yet")).toBeTruthy();
  });

  it("runs, pauses, resumes and removes a task by its id; the look around has no such controls", async () => {
    await openTasks();
    const weekly = rowOf("Send the weekly summary");
    fireEvent.click(within(weekly).getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(server.runTask).toHaveBeenCalledWith({ data: { id: "t1" } }));
    fireEvent.click(within(weekly).getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(server.pauseTask).toHaveBeenCalledWith({ data: { id: "t1" } }));
    const paused = rowOf("Check the ETH move");
    expect(within(paused).queryByRole("button", { name: "Pause" })).toBeNull();
    fireEvent.click(within(paused).getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(server.resumeTask).toHaveBeenCalledWith({ data: { id: "t2" } }));
    fireEvent.click(within(paused).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(server.removeTask).toHaveBeenCalledWith({ data: { id: "t2" } }));
    const lookAround = screen.getByText("Regular look around").parentElement as HTMLElement;
    expect(within(lookAround).queryAllByRole("button", { name: /Run now|Pause|Remove/ })).toEqual(
      [],
    );
  });

  it("says plainly when a task change fails", async () => {
    server.removeTask.mockRejectedValue(new Error("gone"));
    await openTasks();
    fireEvent.click(
      within(rowOf("Send the weekly summary")).getByRole("button", { name: "Remove" }),
    );
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("Couldn't change the task. Try again."),
    );
  });

  it("words the schedule in Chinese too", async () => {
    await openTasks("zh");
    expect(
      within(rowOf("Send the weekly summary")).getByText(/每周日 09:00 · 通过 Telegram 发送/),
    ).toBeTruthy();
  });

  it("says what a task is when there are none", async () => {
    server.getTasks.mockResolvedValue(tasks({ tasks: [] }));
    mount();
    await screen.findByText("Reports in EUR, not USD");
    fireEvent.click(screen.getByRole("tab", { name: "Tasks" }));
    expect(
      await screen.findByText(
        "No tasks. Ask your assistant for a reminder or a regular report and it shows here.",
      ),
    ).toBeTruthy();
  });
});

describe("the data tab", () => {
  const HOUR = 3_600_000;
  const kept = (over: Partial<SeriesItem> = {}): SeriesItem => ({
    name: "fear-greed",
    unit: "points",
    description: "The fear and greed index, 0 to 100.",
    source: "the index page, headline number",
    updatedAt: AT,
    points: 3,
    last: { at: AT, value: 52 },
    recent: [
      { at: AT - 2 * 24 * HOUR, value: 40 },
      { at: AT - 24 * HOUR, value: 44 },
      { at: AT, value: 52 },
    ],
    ...over,
  });
  const btcValue = kept({
    name: "btc-value",
    unit: "USD",
    description: "What my BTC is worth.",
    source: "get_holdings, value_usd",
    points: 2,
    last: { at: AT, value: 64_250 },
    recent: [
      { at: AT - HOUR, value: 63_100 },
      { at: AT, value: 64_250 },
    ],
  });

  beforeEach(() => {
    server.getSeries.mockResolvedValue([kept(), btcValue]);
    server.getSeriesPoints.mockResolvedValue([
      { at: AT, value: 52, source: "a news article quoting it" },
      { at: AT - 24 * HOUR, value: 44, source: "the index page" },
      { at: AT - 48 * HOUR, value: 40, source: "the index page" },
    ]);
  });

  const openData = async (children: ReactNode = <MemoryBody />, locale: "en" | "zh" = "en") => {
    const mounted = mount(children, locale);
    fireEvent.click(await screen.findByRole("tab", { name: locale === "en" ? "Data" : "数据" }));
    await screen.findByText("fear-greed");
    return mounted;
  };

  it("shows what each series is, how many readings it holds and its latest, with a trend", async () => {
    await openData();
    const row = rowOf("fear-greed");
    expect(within(row).getByText("The fear and greed index, 0 to 100.")).toBeTruthy();
    expect(readableText(row)).toContain("3 points · latest 52 points · Dec 1, 9:30 AM");
    expect(within(row).getByRole("img", { name: /fear-greed, recent readings/ })).toBeTruthy();
  });

  it("opens a series to every reading, newest first, with where one was read when it differs", async () => {
    await openData();
    const row = rowOf("fear-greed");
    fireEvent.click(within(row).getByRole("button", { name: "Show readings of fear-greed" }));
    expect(await within(row).findByText("a news article quoting it")).toBeTruthy();
    expect(within(row).queryByText("the index page")).toBeNull();
    expect(within(row).getByText("Read from: the index page, headline number")).toBeTruthy();
    expect(server.getSeriesPoints).toHaveBeenCalledWith({ data: { name: "fear-greed" } });
  });

  it("deletes a series by its name", async () => {
    await openData();
    fireEvent.click(
      within(rowOf("fear-greed")).getByRole("button", {
        name: "Delete fear-greed and its readings",
      }),
    );
    await waitFor(() =>
      expect(server.deleteSeries).toHaveBeenCalledWith({ data: { name: "fear-greed" } }),
    );
  });

  it("with balances hidden, masks a series of money but not an index", async () => {
    const { container } = await openData(
      <BalancePrivacyProvider hideBalances>
        <MemoryBody />
      </BalancePrivacyProvider>,
    );
    expect(readableText(container)).toContain("latest 52 points");
    expect(readableText(container)).not.toContain("64,250");
    expect(screen.queryByRole("img", { name: /btc-value/ })).toBeNull();
  });

  it("says what the tab holds when nothing is kept, in Chinese too", async () => {
    server.getSeries.mockResolvedValue([]);
    mount(<MemoryBody />, "zh");
    await screen.findByText("Reports in EUR, not USD");
    fireEvent.click(screen.getByRole("tab", { name: "数据" }));
    expect(await screen.findByText(/还没有记录的数字/)).toBeTruthy();
    expect(await screen.findByText(/还没有文件/)).toBeTruthy();
  });

  describe("its files", () => {
    const REPORT = "# Week 49\nETF mentions: 3";
    beforeEach(() => {
      server.getFiles.mockResolvedValue([
        { path: "reports/w49.md", size: 26, updatedAt: AT, writtenBy: "bot" },
        { path: "pages/etf.html", size: 2_400, updatedAt: AT, writtenBy: "bot" },
      ]);
      server.getFile.mockResolvedValue({
        path: "reports/w49.md",
        content: REPORT,
        size: 26,
        updatedAt: AT,
      });
    });

    it("lists each file with its size and time, and opens one to its text", async () => {
      await openData();
      const row = rowOf("reports/w49.md");
      expect(readableText(row)).toContain("0.03 KB · Dec 1, 9:30 AM");
      expect(readableText(rowOf("pages/etf.html"))).toContain("2.4 KB");
      fireEvent.click(within(row).getByRole("button", { name: "Show reports/w49.md" }));
      expect(await within(row).findByText(/ETF mentions: 3/)).toBeTruthy();
      expect(server.getFile).toHaveBeenCalledWith({ data: { path: "reports/w49.md" } });
    });

    it("downloads a file under its own name, and deletes one by its path", async () => {
      await openData();
      const made = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:report");
      vi.spyOn(URL, "revokeObjectURL").mockReturnValue(undefined);
      const clicked = vi.spyOn(HTMLAnchorElement.prototype, "click").mockReturnValue(undefined);
      const row = rowOf("reports/w49.md");
      fireEvent.click(within(row).getByRole("button", { name: "Download reports/w49.md" }));
      await waitFor(() => expect(clicked).toHaveBeenCalled());
      const link = clicked.mock.contexts[0] as HTMLAnchorElement;
      expect(link.download).toBe("w49.md");
      expect(await (made.mock.calls[0]?.[0] as Blob).text()).toBe(REPORT);

      fireEvent.click(within(row).getByRole("button", { name: "Delete reports/w49.md" }));
      await waitFor(() =>
        expect(server.deleteFile).toHaveBeenCalledWith({ data: { path: "reports/w49.md" } }),
      );
    });
  });
});
