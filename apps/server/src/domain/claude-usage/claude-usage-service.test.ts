import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  writeFile: vi.fn(),
  execa: vi.fn(),
}));

vi.mock("node:fs/promises", () => ({
  default: {
    readFile: mocks.readFile,
    writeFile: mocks.writeFile,
  },
  readFile: mocks.readFile,
  writeFile: mocks.writeFile,
}));

vi.mock("execa", () => ({
  execa: mocks.execa,
}));

import { fetchClaudeOauthUsageWithFallback } from "./claude-usage-service";

const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");

const setProcessPlatform = (platform: NodeJS.Platform) => {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
};

const toHex = (value: string) => Buffer.from(value, "utf8").toString("hex");

describe("fetchClaudeOauthUsageWithFallback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    setProcessPlatform("linux");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalPlatformDescriptor) {
      Object.defineProperty(process, "platform", originalPlatformDescriptor);
    }
  });

  const setupStaleCredentials = () => {
    mocks.readFile.mockResolvedValue(
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "file-stale-token",
        },
      }),
    );
  };

  const setupFetchMock401Then200 = (utilization: { fiveHour: number; sevenDay: number }) => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: "error",
            error: { type: "authentication_error", message: "Invalid bearer token" },
          }),
          {
            status: 401,
            headers: {
              "content-type": "application/json",
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            five_hour: {
              utilization: utilization.fiveHour,
              resets_at: "2026-02-25T10:00:00.000Z",
            },
            seven_day: {
              utilization: utilization.sevenDay,
              resets_at: "2026-03-01T10:00:00.000Z",
            },
            seven_day_sonnet: null,
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
            },
          },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };

  it("reads ~/.claude/.credentials.json first and uses its token for usage API", async () => {
    mocks.readFile.mockResolvedValue(
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "file-token",
          refreshToken: "file-refresh-token",
        },
      }),
    );

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          five_hour: {
            utilization: 10,
            resets_at: "2026-02-25T10:00:00.000Z",
          },
          seven_day: {
            utilization: 20,
            resets_at: "2026-03-01T10:00:00.000Z",
          },
          seven_day_sonnet: null,
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
          },
        },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const usage = await fetchClaudeOauthUsageWithFallback({ timeoutMs: 1_000 });

    expect(usage.fiveHour?.utilizationPercent).toBe(10);
    expect(usage.sevenDay.utilizationPercent).toBe(20);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string> | undefined;
    expect(headers?.Authorization).toBe("Bearer file-token");
    expect(mocks.execa).not.toHaveBeenCalled();
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it("accepts a usage response without a 5-hour limit", async () => {
    mocks.readFile.mockResolvedValue(
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "file-token",
        },
      }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            five_hour: null,
            seven_day: {
              utilization: 20,
              resets_at: "2026-03-01T10:00:00.000Z",
            },
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
            },
          },
        ),
      ),
    );

    const usage = await fetchClaudeOauthUsageWithFallback({ timeoutMs: 1_000 });

    expect(usage.fiveHour).toBeNull();
    expect(usage.sevenDay.utilizationPercent).toBe(20);
  });

  it("parses weekly scoped model limits from the usage response", async () => {
    mocks.readFile.mockResolvedValue(
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "file-token",
        },
      }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            five_hour: {
              utilization: 10,
              resets_at: "2026-02-25T10:00:00.000Z",
            },
            seven_day: {
              utilization: 20,
              resets_at: "2026-03-01T10:00:00.000Z",
            },
            limits: [
              {
                kind: "weekly_all",
                percent: 20,
                resets_at: "2026-03-01T10:00:00.000Z",
                scope: null,
              },
              {
                kind: "weekly_scoped",
                percent: 42,
                resets_at: "2026-03-01T10:00:00.000Z",
                scope: {
                  model: {
                    id: null,
                    display_name: "Fable",
                  },
                  surface: null,
                },
              },
            ],
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
            },
          },
        ),
      ),
    );

    const usage = await fetchClaudeOauthUsageWithFallback({ timeoutMs: 1_000 });

    expect(usage.modelWindows).toEqual([
      {
        modelLabel: "Fable",
        utilizationPercent: 42,
        resetsAt: "2026-03-01T10:00:00.000Z",
        windowDurationMins: 10_080,
      },
    ]);
  });

  it("falls back to Keychain when .credentials.json token fails and saves retrieved credentials", async () => {
    setProcessPlatform("darwin");
    setupStaleCredentials();

    const keychainPayload =
      `"claudeAiOauth":${JSON.stringify({
        accessToken: "keychain-token",
        refreshToken: "keychain-refresh-token",
        expiresAt: 1_773_000_000_000,
        clientId: "client-from-keychain",
      })},` + `"mcpOAuth":{"cloudflare-browser":{"resource_name":0`;
    mocks.execa.mockImplementation(async () => ({ stdout: toHex(keychainPayload), stderr: "" }));

    const fetchMock = setupFetchMock401Then200({ fiveHour: 30, sevenDay: 40 });

    const usage = await fetchClaudeOauthUsageWithFallback({ timeoutMs: 1_000 });

    expect(usage.fiveHour?.utilizationPercent).toBe(30);
    expect(usage.sevenDay.utilizationPercent).toBe(40);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstHeaders = fetchMock.mock.calls[0]?.[1]?.headers as
      | Record<string, string>
      | undefined;
    const secondHeaders = fetchMock.mock.calls[1]?.[1]?.headers as
      | Record<string, string>
      | undefined;
    expect(firstHeaders?.Authorization).toBe("Bearer file-stale-token");
    expect(secondHeaders?.Authorization).toBe("Bearer keychain-token");
    expect(mocks.writeFile).toHaveBeenCalledTimes(1);
    const [writtenPath, writtenContent] = mocks.writeFile.mock.calls[0] ?? [];
    expect(String(writtenPath)).toContain(".claude/.credentials.json");
    expect(String(writtenContent)).toContain("keychain-token");
    expect(String(writtenContent)).toContain("keychain-refresh-token");
  });

  it("extracts keychain oauth credentials from json array payload", async () => {
    setProcessPlatform("darwin");
    setupStaleCredentials();

    mocks.execa.mockImplementation(async () => ({
      stdout: JSON.stringify([
        { kind: "metadata", value: "ignored" },
        {
          claudeAiOauth: {
            accessToken: "keychain-array-token",
            refreshToken: "keychain-array-refresh-token",
          },
        },
      ]),
      stderr: "",
    }));

    const fetchMock = setupFetchMock401Then200({ fiveHour: 31, sevenDay: 41 });

    const usage = await fetchClaudeOauthUsageWithFallback({ timeoutMs: 1_000 });

    expect(usage.fiveHour?.utilizationPercent).toBe(31);
    expect(usage.sevenDay.utilizationPercent).toBe(41);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondHeaders = fetchMock.mock.calls[1]?.[1]?.headers as
      | Record<string, string>
      | undefined;
    expect(secondHeaders?.Authorization).toBe("Bearer keychain-array-token");
    const [, writtenContent] = mocks.writeFile.mock.calls[0] ?? [];
    expect(String(writtenContent)).toContain("keychain-array-token");
    expect(String(writtenContent)).toContain("keychain-array-refresh-token");
  });

  it("extracts keychain oauth credentials from embedded balanced json and normalizes epoch seconds", async () => {
    setProcessPlatform("darwin");
    setupStaleCredentials();

    const embeddedCredential = JSON.stringify({
      accessToken: "keychain-embedded-token",
      refreshToken: "keychain-embedded-refresh-token",
      expiresAt: "1773000000",
      clientId: "client-with-}brace-and-\\escape",
    });
    mocks.execa.mockImplementation(async () => ({
      stdout: `prefix "claudeAiOauth": ${embeddedCredential}, "mcpOAuth":{"cloudflare":{"resource":0`,
      stderr: "",
    }));

    const fetchMock = setupFetchMock401Then200({ fiveHour: 32, sevenDay: 42 });

    const usage = await fetchClaudeOauthUsageWithFallback({ timeoutMs: 1_000 });

    expect(usage.fiveHour?.utilizationPercent).toBe(32);
    const secondHeaders = fetchMock.mock.calls[1]?.[1]?.headers as
      | Record<string, string>
      | undefined;
    expect(secondHeaders?.Authorization).toBe("Bearer keychain-embedded-token");
    const [, writtenContent] = mocks.writeFile.mock.calls[0] ?? [];
    const parsed = JSON.parse(String(writtenContent));
    expect(parsed.claudeAiOauth).toMatchObject({
      accessToken: "keychain-embedded-token",
      refreshToken: "keychain-embedded-refresh-token",
      expiresAt: 1_773_000_000_000,
      clientId: "client-with-}brace-and-\\escape",
    });
  });

  it("discovers suffixed Claude keychain service via dump-keychain and uses it", async () => {
    setProcessPlatform("darwin");
    setupStaleCredentials();

    const keychainDump = `class: "genp"
attributes:
    "mdat"<timedate>=0x32303236303330313132353235345A00  "20260301125254Z\\000"
    "svce"<blob>="Claude Code-credentials"
class: "genp"
attributes:
    "mdat"<timedate>=0x32303236303330313132353034365A00  "20260301125046Z\\000"
    "svce"<blob>="Claude Code-credentials-d9c45eec"`;

    mocks.execa.mockImplementation(async (_file: string, args: string[]) => {
      if (args[0] === "dump-keychain") {
        return { stdout: keychainDump, stderr: "" };
      }
      if (args[0] !== "find-generic-password") {
        throw new Error(`unexpected command: ${args.join(" ")}`);
      }

      const serviceName = args.at(-1);
      if (serviceName === "Claude Code-credentials-d9c45eec") {
        return {
          stdout: JSON.stringify({
            claudeAiOauth: {
              accessToken: "keychain-fresh-token",
              refreshToken: "keychain-fresh-refresh-token",
              expiresAt: 1_773_000_000_000,
            },
          }),
          stderr: "",
        };
      }

      throw new Error("service not found");
    });

    const fetchMock = setupFetchMock401Then200({ fiveHour: 12, sevenDay: 34 });

    const usage = await fetchClaudeOauthUsageWithFallback({ timeoutMs: 1_000 });

    expect(usage.fiveHour?.utilizationPercent).toBe(12);
    expect(usage.sevenDay.utilizationPercent).toBe(34);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstHeaders = fetchMock.mock.calls[0]?.[1]?.headers as
      | Record<string, string>
      | undefined;
    const secondHeaders = fetchMock.mock.calls[1]?.[1]?.headers as
      | Record<string, string>
      | undefined;
    expect(firstHeaders?.Authorization).toBe("Bearer file-stale-token");
    expect(secondHeaders?.Authorization).toBe("Bearer keychain-fresh-token");
    expect(mocks.execa).toHaveBeenCalledWith("security", ["dump-keychain", "login.keychain-db"]);
    expect(
      mocks.execa.mock.calls.some(
        (call) =>
          Array.isArray(call[1]) &&
          (call[1] as string[])[0] === "dump-keychain" &&
          !(call[1] as string[]).includes("-d"),
      ),
    ).toBe(true);
    const [writtenPath, writtenContent] = mocks.writeFile.mock.calls[0] ?? [];
    expect(String(writtenPath)).toContain(".claude/.credentials.json");
    expect(String(writtenContent)).toContain("keychain-fresh-token");
    expect(String(writtenContent)).toContain("keychain-fresh-refresh-token");
  });

  it("refreshes with Keychain refresh token when Keychain access token is invalid", async () => {
    setProcessPlatform("darwin");
    setupStaleCredentials();
    mocks.execa.mockImplementation(async () => ({
      stdout: JSON.stringify({
        claudeAiOauth: {
          accessToken: "keychain-stale-token",
          refreshToken: "keychain-refresh-token",
          clientId: "keychain-client-id",
        },
      }),
      stderr: "",
    }));

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: "error",
            error: { type: "authentication_error", message: "Invalid bearer token" },
          }),
          {
            status: 401,
            headers: {
              "content-type": "application/json",
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: "error",
            error: { type: "authentication_error", message: "Invalid bearer token" },
          }),
          {
            status: 401,
            headers: {
              "content-type": "application/json",
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: "refreshed-token",
            refresh_token: "refreshed-refresh-token",
            expires_in: 3600,
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            five_hour: {
              utilization: 55,
              resets_at: "2026-02-25T10:00:00.000Z",
            },
            seven_day: {
              utilization: 65,
              resets_at: "2026-03-01T10:00:00.000Z",
            },
            seven_day_sonnet: null,
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
            },
          },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const usage = await fetchClaudeOauthUsageWithFallback({ timeoutMs: 1_000 });

    expect(usage.fiveHour?.utilizationPercent).toBe(55);
    expect(usage.sevenDay.utilizationPercent).toBe(65);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const refreshBody = fetchMock.mock.calls[2]?.[1]?.body;
    expect(typeof refreshBody).toBe("string");
    expect(refreshBody).toContain("refresh_token=keychain-refresh-token");
    expect(refreshBody).toContain("client_id=keychain-client-id");
    expect(mocks.writeFile).toHaveBeenCalledTimes(1);
    const [, writtenContent] = mocks.writeFile.mock.calls[0] ?? [];
    expect(String(writtenContent)).toContain("refreshed-token");
    expect(String(writtenContent)).toContain("refreshed-refresh-token");
  });

  it("throws TOKEN_NOT_FOUND when .credentials.json and Keychain are both unavailable", async () => {
    setProcessPlatform("darwin");
    mocks.readFile.mockRejectedValue(new Error("not found"));
    mocks.execa.mockImplementation(async () => {
      throw new Error("not found");
    });
    vi.stubGlobal("fetch", vi.fn<typeof fetch>());

    await expect(fetchClaudeOauthUsageWithFallback({ timeoutMs: 1_000 })).rejects.toMatchObject({
      code: "TOKEN_NOT_FOUND",
    });
  });
});
