import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ReactNode, Suspense } from "react";
import { IntlProvider } from "use-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InputError } from "@/lib/core/input-error";
import { BalancePrivacyProvider } from "@/lib/hooks/use-balance-privacy";
import { messages } from "@/lib/i18n/messages";
import type { MemoryItem, MemoryView } from "@/lib/queries/assistant";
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
}));
vi.mock("@/lib/server/assistant", () => server);
const toastError = vi.hoisted(() => vi.fn());
vi.mock("@folio/ui", async (orig) => ({
  ...(await orig<object>()),
  toast: { error: toastError },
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

function mount(children: ReactNode = <MemoryBody />) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages.en} timeZone="UTC" now={new Date(AT)}>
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
