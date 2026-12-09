import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { apiDecideIdentity } from "../api/client";

function installWindow(opts: { device?: boolean; officer?: boolean }) {
  const store = new Map<string, string>();
  if (opts.device) {
    store.set(
      "afvs.device.state",
      JSON.stringify({
        status: "approved",
        token: "dev-tok",
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
  }
  if (opts.officer) store.set("afvs.api.token", "op-tok");
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  });
}

const fetchMock = vi.fn();
const authOf = (call: unknown[]) =>
  new Headers((call[1] as RequestInit).headers).get("Authorization");
const reply = (status: number) =>
  new Response(JSON.stringify(status === 200 ? { ok: true } : { message: "Not Found" }), {
    status,
    headers: { "Content-Type": "application/json" },
  });

describe("keputusan cek KTP dikirim dengan token perangkat", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("utamakan token perangkat walau petugas login", async () => {
    installWindow({ device: true, officer: true });
    fetchMock.mockResolvedValue(reply(200));
    const r = await apiDecideIdentity("scn_1", { match: true, decidedAt: "2026-12-09T01:00:00Z" });
    expect(r.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(authOf(fetchMock.mock.calls[0])).toBe("Bearer dev-tok");
  });

  it("ditolak 404 dengan token perangkat → coba sekali dengan token petugas", async () => {
    installWindow({ device: true, officer: true });
    fetchMock.mockResolvedValueOnce(reply(404)).mockResolvedValueOnce(reply(200));
    const r = await apiDecideIdentity("scn_1", { match: false, decidedAt: "2026-12-09T01:00:00Z" });
    expect(r.ok).toBe(true);
    expect(fetchMock.mock.calls.map(authOf)).toEqual(["Bearer dev-tok", "Bearer op-tok"]);
  });

  it("tanpa perangkat terdaftar → token petugas seperti biasa", async () => {
    installWindow({ officer: true });
    fetchMock.mockResolvedValue(reply(200));
    await apiDecideIdentity("scn_1", { match: true, decidedAt: "2026-12-09T01:00:00Z" });
    expect(authOf(fetchMock.mock.calls[0])).toBe("Bearer op-tok");
  });
});
