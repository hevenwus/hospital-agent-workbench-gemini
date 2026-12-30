import { afterEach, describe, expect, it, vi } from "vitest";
import { getHealth, listPatients, logoutSession, setApiAuthToken } from "./api";

describe("api auth token helper", () => {
  afterEach(() => {
    setApiAuthToken(null);
    vi.restoreAllMocks();
  });

  it("attaches active Bearer token automatically to protected requests", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ patients: [], total: 0 }),
    });
    vi.stubGlobal("fetch", fetchMock);

    setApiAuthToken("doc-jwt-token");
    await listPatients("陈建国", 20);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/api/v1/patients?q=");
    expect((init.headers as Record<string, string>)["Authorization"]).toBe(
      "Bearer doc-jwt-token"
    );
  });

  it("prefers explicit token argument over active token", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ status: "logged_out", user_id: "DR-002" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    setApiAuthToken("old-token");
    await logoutSession("explicit-token");

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>)["Authorization"]).toBe(
      "Bearer explicit-token"
    );
    expect(init.method).toBe("POST");
  });

  it("omits Authorization header when no token is set", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ status: "healthy" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await getHealth();
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>)["Authorization"]).toBeUndefined();
  });
});
