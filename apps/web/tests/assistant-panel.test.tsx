import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ReactNode, Suspense } from "react";
import { IntlProvider } from "use-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BalancePrivacyProvider } from "@/lib/hooks/use-balance-privacy";
import { messages } from "@/lib/i18n/messages";
import type { SeriesItem, TaskItem, TasksView } from "@/lib/queries/assistant";
import { readableText } from "./helpers/readable-text";

// The assistant's panel as its owner uses it: its memory page and its skills as plain text to read
// and edit, with no file name in sight, its tasks, its data, and the tab clicked marked at once.

const server = vi.hoisted(() => ({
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
  saveFile: vi.fn(),
  getPins: vi.fn(),
}));
vi.mock("@/lib/server/assistant", () => server);
const toastError = vi.hoisted(() => vi.fn());
const toastMessage = vi.hoisted(() => vi.fn());
vi.mock("@folio/ui", async (orig) => ({
  ...(await orig<object>()),
  toast: { error: toastError, success: vi.fn(), message: toastMessage },
}));

const { PanelBody } = await import("@/routes/_authed/-assistant/assistant-panel");

const AT = Date.UTC(2026, 11, 1, 9, 30);

const PAGE = "只拿 BTC 和 ETH，持有 $12,400\nThinks in EUR.";
const FILES = [
  { path: "memory/MEMORY.md", size: 60, updatedAt: AT, writtenBy: "bot" as const },
  { path: "skills/weekly-review.md", size: 40, updatedAt: AT, writtenBy: "owner" as const },
  { path: "reports/w49.md", size: 26, updatedAt: AT, writtenBy: "bot" as const },
];
const CONTENT: Record<string, string> = {
  "memory/MEMORY.md": PAGE,
  "skills/weekly-review.md": "The Monday review.\n1. get_holdings.",
  "reports/w49.md": "# Week 49",
};

const task = (over: Partial<TaskItem> = {}): TaskItem => ({
  id: "t1",
  note: "Send the weekly summary",
  nextAt: Date.UTC(2026, 11, 6, 8),
  repeats: { at: 9 * 60, days: ["sun"] },
  requested: true,
  skill: "weekly-review",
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
      requested: false,
      skill: null,
      paused: true,
    }),
    task({
      id: "look-around",
      note: "This is your regular look around",
      nextAt: AT + 6 * 3_600_000,
      repeats: null,
      requested: false,
      skill: null,
      routine: true,
    }),
  ],
  timeZone: "Europe/Berlin",
  ...over,
});

function mount(children: ReactNode = <PanelBody />, locale: "en" | "zh" = "en") {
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
  server.getTasks.mockResolvedValue(tasks());
  server.getFiles.mockResolvedValue(FILES);
  server.getFile.mockImplementation(({ data }: { data: { path: string } }) =>
    Promise.resolve({ path: data.path, content: CONTENT[data.path] ?? "", size: 1, updatedAt: AT }),
  );
  server.saveFile.mockResolvedValue({ path: "", secretsRemoved: 0 });
  for (const write of [
    server.runTask,
    server.pauseTask,
    server.resumeTask,
    server.removeTask,
    server.deleteSeries,
    server.deleteFile,
  ])
    write.mockResolvedValue({});
});

describe("the panel", () => {
  it("marks the tab clicked at once, while its content is still loading", async () => {
    server.getTasks.mockReturnValue(new Promise(() => {}));
    mount();
    await screen.findByText(/Thinks in EUR/);
    const tab = screen.getByRole("tab", { name: "Tasks" });
    fireEvent.click(tab);
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "Memory" }).getAttribute("aria-selected")).toBe("false");
  });

  it("has a tab for each kind it keeps, and no importance, source or expiry, in Chinese too", async () => {
    mount(<PanelBody />, "zh");
    await screen.findByText(/Thinks in EUR/);
    expect(screen.getAllByRole("tab")).toHaveLength(5);
    for (const name of ["记忆", "技能", "任务", "数据", "钉住"])
      expect(screen.getByRole("tab", { name })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/重要|来源|临时|长期/);
  });
});

describe("its memory page", () => {
  it("shows the page as text, with no file name, and saves an edit as the owner's", async () => {
    mount();
    expect(await screen.findByText(/只拿 BTC 和 ETH/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/MEMORY|\.md/);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const text = screen.getByRole("textbox", { name: "Memory" });
    fireEvent.change(text, { target: { value: "Holds BTC and ETH." } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(server.saveFile).toHaveBeenCalledWith({
        data: { path: "memory/MEMORY.md", content: "Holds BTC and ETH." },
      }),
    );
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Memory" })).toBeNull());
  });

  it("says nothing is remembered yet, and starts the page from the same Edit button", async () => {
    server.getFiles.mockResolvedValue([]);
    mount(<PanelBody />, "zh");
    expect(await screen.findByText(/还没有记忆/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByRole("textbox", { name: "记忆" }), {
      target: { value: "以欧元计" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(server.saveFile).toHaveBeenCalledWith({
        data: { path: "memory/MEMORY.md", content: "以欧元计" },
      }),
    );
  });

  it("with balances hidden, the page is masked", async () => {
    mount(
      <BalancePrivacyProvider hideBalances>
        <PanelBody />
      </BalancePrivacyProvider>,
    );
    await screen.findByRole("button", { name: "Edit" });
    await waitFor(() => expect(server.getFile).toHaveBeenCalled());
    expect(document.body.textContent).not.toContain("只拿 BTC 和 ETH，持有 $12,400");
  });

  it("says when a secret was removed before saving", async () => {
    server.saveFile.mockResolvedValue({ path: "memory/MEMORY.md", secretsRemoved: 1 });
    mount();
    await screen.findByText(/Thinks in EUR/);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(toastMessage).toHaveBeenCalledWith("A secret was removed before saving."),
    );
  });
});

describe("its skills", () => {
  const openSkills = async () => {
    mount();
    fireEvent.click(await screen.findByRole("tab", { name: "Skills" }));
    await screen.findByText("The Monday review.");
  };

  it("shows each skill by its first line, opens it to the rest, and never a file name", async () => {
    await openSkills();
    expect(document.body.textContent).not.toMatch(/weekly-review|\.md|Thinks in EUR/);
    fireEvent.click(screen.getByRole("button", { name: "Show The Monday review." }));
    expect(await screen.findByText("1. get_holdings.")).toBeTruthy();
  });

  it("edits a skill's title and body in its own file, and deletes it", async () => {
    await openSkills();
    fireEvent.click(screen.getByRole("button", { name: "Edit The Monday review." }));
    fireEvent.change(screen.getByRole("textbox", { name: "Title" }), {
      target: { value: "周一复盘" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(server.saveFile).toHaveBeenCalledWith({
        data: { path: "skills/weekly-review.md", content: "周一复盘\n\n1. get_holdings.\n" },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete The Monday review." }));
    await waitFor(() =>
      expect(server.deleteFile).toHaveBeenCalledWith({ data: { path: "skills/weekly-review.md" } }),
    );
  });

  it("adds a skill from a title and steps, naming its file itself", async () => {
    await openSkills();
    fireEvent.click(screen.getByRole("button", { name: "New skill" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Title" }), {
      target: { value: "每月 再平衡" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Steps" }), {
      target: { value: "1. 看占比" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(server.saveFile).toHaveBeenCalledWith({
        data: { path: "skills/每月-再平衡.md", content: "每月 再平衡\n\n1. 看占比\n" },
      }),
    );
  });
});

describe("the tasks", () => {
  const openTasks = async (locale: "en" | "zh" = "en") => {
    mount(<PanelBody />, locale);
    await screen.findByText(/Thinks in EUR/);
    fireEvent.click(screen.getByRole("tab", { name: locale === "en" ? "Tasks" : "任务" }));
    await screen.findByText("Send the weekly summary");
  };

  it("shows each task's next time in the assistant's zone, how it repeats and the skill it follows", async () => {
    await openTasks();
    const weekly = rowOf("Send the weekly summary");
    // 08:00 UTC is 09:00 in Berlin, the zone the assistant keeps its schedule in.
    expect(
      within(weekly).getByText("Next Sun, Dec 6, 09:00 · Every Sun at 09:00 · Sent via Telegram"),
    ).toBeTruthy();
    expect(within(weekly).getByText("How: skill weekly-review")).toBeTruthy();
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
    await screen.findByText(/Thinks in EUR/);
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

  const openData = async (children: ReactNode = <PanelBody />, locale: "en" | "zh" = "en") => {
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
        <PanelBody />
      </BalancePrivacyProvider>,
    );
    expect(readableText(container)).toContain("latest 52 points");
    expect(readableText(container)).not.toContain("64,250");
    expect(screen.queryByRole("img", { name: /btc-value/ })).toBeNull();
  });

  it("says what the tab holds when nothing is kept, in Chinese too", async () => {
    server.getSeries.mockResolvedValue([]);
    server.getFiles.mockResolvedValue([]);
    mount(<PanelBody />, "zh");
    await screen.findByText(/还没有记忆/);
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
