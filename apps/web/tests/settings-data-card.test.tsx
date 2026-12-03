import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@/lib/i18n/messages";
import { settingsKeys } from "@/lib/queries/keys";

const { getDataStats } = vi.hoisted(() => ({ getDataStats: vi.fn() }));

vi.mock("@/lib/server/settings", () => ({
  getDataStats,
  getDataVersion: vi.fn(),
  getProviderKeyStatus: vi.fn(),
  getValuationSettings: vi.fn(),
}));

const { DataCard } = await import("@/routes/_authed/-settings/data-card");

const fetchMock = vi.fn();

function mount(stats?: { hasData: boolean }, locale: "en" | "zh" = "en") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (stats) client.setQueryData(settingsKeys.dataStats(), stats);
  const utils = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={messages[locale]} timeZone="UTC" now={new Date(0)}>
        <DataCard />
      </IntlProvider>
    </QueryClientProvider>,
  );
  const fileInput = () => utils.container.querySelector('input[type="file"]') as HTMLInputElement;
  const pick = (file: File) => fireEvent.change(fileInput(), { target: { files: [file] } });
  return { ...utils, fileInput, pick };
}

const FILE = new File(['{"kind":"account"}\n'], "folio-export.ndjson", {
  type: "application/x-ndjson",
});

const okResponse = (body: unknown) =>
  ({ ok: true, json: async () => body, text: async () => JSON.stringify(body) }) as Response;

beforeEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = "";
  vi.stubGlobal("fetch", fetchMock);
  getDataStats.mockImplementation(() => new Promise(() => {}));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("export", () => {
  it("export is a download link to /api/export", () => {
    mount({ hasData: true });
    const link = screen.getByRole("link", { name: "Export data" });
    expect(link.getAttribute("href")).toBe("/api/export");
    expect(link.hasAttribute("download")).toBe(true);
  });
});

describe("import", () => {
  const ZERO = {
    tokens: 0,
    portfolios: 0,
    accounts: 0,
    memberships: 0,
    tags: 0,
    accountTags: 0,
    snapshots: 0,
    activities: 0,
    tabPins: 0,
    settings: 0,
  };
  const result = (
    imported: Partial<typeof ZERO>,
    added: Partial<typeof ZERO> = imported,
    unknown = 0,
  ) => ({ imported: { ...ZERO, ...imported }, added: { ...ZERO, ...added }, unknown });
  const CHECKED = okResponse({ checked: true });
  const refused = (text: string) => ({ ok: false, text: async () => text }) as Response;

  it("empty library: picking a file POSTs straight to /api/import and says what was added", async () => {
    fetchMock.mockResolvedValue(okResponse(result({ accounts: 2, snapshots: 5, memberships: 2 })));
    const { pick } = mount({ hasData: false });

    pick(FILE);

    await screen.findByText("Added 2 accounts and 5 snapshots.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/import", { method: "POST", body: FILE });
    expect(screen.queryByText("Import into existing data?")).toBeNull();
  });

  it("library has data: checks the file, asks, imports only after confirming", async () => {
    fetchMock
      .mockResolvedValueOnce(CHECKED)
      .mockResolvedValueOnce(okResponse(result({ accounts: 6 }, { accounts: 2 })));
    const { pick } = mount({ hasData: true });

    pick(FILE);
    await screen.findByText("Import into existing data?");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/import?check", { method: "POST", body: FILE });

    fireEvent.click(screen.getByRole("button", { name: "Import" }));

    await screen.findByText("Added 2 accounts; already here: 4 accounts.");
    expect(fetchMock).toHaveBeenLastCalledWith("/api/import", { method: "POST", body: FILE });
  });

  it("a file the check refuses: its reason, and no merge question", async () => {
    fetchMock.mockResolvedValue(
      refused("This backup is incomplete (it ends early). Nothing was imported."),
    );
    const { pick } = mount({ hasData: true });

    pick(FILE);

    await screen.findByText("This backup is incomplete (it ends early). Nothing was imported.");
    expect(screen.queryByText("Import into existing data?")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("re-importing what's already here says nothing new; unknown records are counted", async () => {
    fetchMock.mockResolvedValue(
      okResponse(result({ accounts: 4, snapshots: 12, tokens: 3 }, {}, 2)),
    );
    const { pick } = mount({ hasData: false });

    pick(FILE);

    await screen.findByText(
      "Nothing new: everything in this file is already here. 2 records of a kind this version doesn't know were skipped.",
    );
  });

  it("in Chinese too", async () => {
    fetchMock.mockResolvedValue(okResponse(result({ accounts: 6 }, { accounts: 2 })));
    const { pick } = mount({ hasData: false }, "zh");

    pick(FILE);

    await screen.findByText("已添加 2 个账户;已在库中:4 个账户。");
  });

  it("library has data: cancelling sends no import", async () => {
    fetchMock.mockResolvedValue(CHECKED);
    const { pick } = mount({ hasData: true });

    pick(FILE);
    await screen.findByText("Import into existing data?");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByText("Import into existing data?")).toBeNull());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/import?check", { method: "POST", body: FILE });
  });

  it("stats not loaded yet: asks as if possibly non-empty, does not write directly", async () => {
    fetchMock.mockResolvedValue(CHECKED);
    const { pick } = mount();

    pick(FILE);

    await screen.findByText("Import into existing data?");
    expect(fetchMock).not.toHaveBeenCalledWith("/api/import", expect.anything());
  });

  it("server rejects: shows its error text verbatim", async () => {
    fetchMock.mockResolvedValue(refused("bad line 3: unknown kind"));
    const { pick } = mount({ hasData: false });

    pick(FILE);

    await screen.findByText("bad line 3: unknown kind");
  });

  it("while the import is in flight the button is disabled and shows progress", async () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    const { pick } = mount({ hasData: false });

    pick(FILE);

    const busy = (await screen.findByRole("button", { name: "Verifying…" })) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
  });

  it("a long import says what it is doing: how many records it is checking, then importing", async () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    const three = new File(['{"kind":"a"}\n{"kind":"b"}\n\n{"kind":"c"}\n'], "big.ndjson");
    const { pick } = mount({ hasData: true });
    pick(three);
    expect(await screen.findByText("Checking 3 records…")).toBeTruthy();
    cleanup();

    const fresh = mount({ hasData: false }, "zh");
    fresh.pick(three);
    expect(await screen.findByText("正在导入 3 条记录…大文件需要一会儿。")).toBeTruthy();
  });
});
