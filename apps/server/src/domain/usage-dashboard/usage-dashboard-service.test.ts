import { configDefaults } from "@vde-monitor/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { UsageProviderError } from "../usage-shared/usage-error";
import { createUsageDashboardService } from "./usage-dashboard-service";

const mocks = vi.hoisted(() => ({
  fetchCodexRateLimits: vi.fn(),
  fetchClaudeOauthUsageWithFallback: vi.fn(),
}));

vi.mock("../codex-usage/codex-usage-service", () => ({
  fetchCodexRateLimits: mocks.fetchCodexRateLimits,
}));

vi.mock("../claude-usage/claude-usage-service", () => ({
  fetchClaudeOauthUsageWithFallback: mocks.fetchClaudeOauthUsageWithFallback,
}));

const codexRateLimitsResponse = {
  rateLimits: {
    limitId: "limit-primary",
    limitName: "Codex Pro",
    planType: "pro",
    credits: {
      hasCredits: true,
      unlimited: false,
      balance: "100",
    },
    primary: {
      usedPercent: 12,
      windowDurationMins: 300,
      resetsAt: 1_700_000_000,
    },
    secondary: {
      usedPercent: 45,
      windowDurationMins: 10_080,
      resetsAt: 1_700_500_000,
    },
  },
  rateLimitsByLimitId: null,
};

const codexWeeklyOnlyRateLimitsResponse = {
  rateLimits: {
    ...codexRateLimitsResponse.rateLimits,
    primary: codexRateLimitsResponse.rateLimits.secondary,
    secondary: null,
  },
  rateLimitsByLimitId: null,
};

const createCostResult = (updatedAt: string) => ({
  today: {
    usd: 1.2,
    tokens: 1200,
  },
  last30days: {
    usd: 12.3,
    tokens: 12300,
  },
  source: "actual" as const,
  sourceLabel: "test-source",
  confidence: "high" as const,
  updatedAt,
  reasonCode: null,
  reasonMessage: null,
  modelBreakdown: [],
  dailyBreakdown: [],
});

describe("createUsageDashboardService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetchCodexRateLimits.mockResolvedValue(codexRateLimitsResponse);
    mocks.fetchClaudeOauthUsageWithFallback.mockResolvedValue({
      fiveHour: {
        utilizationPercent: 10,
        resetsAt: "2026-02-24T12:00:00.000Z",
        windowDurationMins: 300,
      },
      sevenDay: {
        utilizationPercent: 30,
        resetsAt: "2026-02-28T12:00:00.000Z",
        windowDurationMins: 10_080,
      },
      modelWindows: [],
    });
  });

  it("hides session window when usage.session provider is disabled", async () => {
    const service = createUsageDashboardService({
      usageConfig: {
        ...configDefaults.usage,
        session: {
          providers: {
            ...configDefaults.usage.session.providers,
            codex: {
              enabled: false,
            },
          },
        },
      },
    });

    const dashboard = await service.getDashboard({ provider: "codex" });
    expect(dashboard.providers).toHaveLength(1);
    expect(dashboard.providers[0]?.windows.some((window) => window.id === "session")).toBe(false);
    expect(dashboard.providers[0]?.capabilities.session).toBe(false);

    const provider = await service.getProviderSnapshot("codex");
    expect(provider.windows.some((window) => window.id === "session")).toBe(false);
    expect(provider.capabilities.session).toBe(false);
  });

  it("keeps session window when usage.session provider is enabled", async () => {
    const service = createUsageDashboardService({
      usageConfig: configDefaults.usage,
    });

    const provider = await service.getProviderSnapshot("codex");

    expect(provider.windows.some((window) => window.id === "session")).toBe(true);
    expect(provider.capabilities.session).toBe(true);
  });

  it("shows scoped Claude model limits as weekly windows", async () => {
    mocks.fetchClaudeOauthUsageWithFallback.mockResolvedValue({
      fiveHour: {
        utilizationPercent: 10,
        resetsAt: "2026-02-24T12:00:00.000Z",
        windowDurationMins: 300,
      },
      sevenDay: {
        utilizationPercent: 30,
        resetsAt: "2026-02-28T12:00:00.000Z",
        windowDurationMins: 10_080,
      },
      modelWindows: [
        {
          modelLabel: "Fable",
          utilizationPercent: 42,
          resetsAt: "2026-02-28T12:00:00.000Z",
          windowDurationMins: 10_080,
        },
      ],
    });
    const service = createUsageDashboardService({
      usageConfig: configDefaults.usage,
    });

    const provider = await service.getProviderSnapshot("claude");

    expect(provider.windows).toContainEqual(
      expect.objectContaining({
        id: "model",
        title: "Fable Weekly",
        utilizationPercent: 42,
        resetsAt: "2026-02-28T12:00:00.000Z",
      }),
    );
    expect(provider.capabilities.modelWindows).toBe(true);
  });

  it("omits the Claude session window when the plan has no 5-hour limit", async () => {
    mocks.fetchClaudeOauthUsageWithFallback.mockResolvedValue({
      fiveHour: null,
      sevenDay: {
        utilizationPercent: 30,
        resetsAt: "2026-02-28T12:00:00.000Z",
        windowDurationMins: 10_080,
      },
      modelWindows: [],
    });
    const service = createUsageDashboardService({
      usageConfig: configDefaults.usage,
    });

    const provider = await service.getProviderSnapshot("claude");

    expect(provider.status).toBe("ok");
    expect(provider.windows).toEqual([
      expect.objectContaining({ id: "weekly", utilizationPercent: 30 }),
    ]);
    expect(provider.capabilities.session).toBe(false);
  });

  it("refreshes weekly usage when the Codex session limit disappears", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-02-24T00:00:00.000Z"));
      const service = createUsageDashboardService({
        cacheTtlMs: 1_000,
        usageConfig: configDefaults.usage,
      });

      const initial = await service.getDashboard({ provider: "codex" });
      expect(initial.providers[0]?.windows.some((window) => window.id === "session")).toBe(true);

      mocks.fetchCodexRateLimits.mockResolvedValue({
        ...codexWeeklyOnlyRateLimitsResponse,
        rateLimits: {
          ...codexWeeklyOnlyRateLimitsResponse.rateLimits,
          primary: {
            ...codexWeeklyOnlyRateLimitsResponse.rateLimits.primary,
            usedPercent: 46,
          },
        },
      });
      vi.setSystemTime(new Date("2026-02-24T00:00:01.001Z"));

      const refreshed = await service.getDashboard({ provider: "codex" });
      const provider = refreshed.providers[0];
      expect(provider?.status).toBe("ok");
      expect(provider?.fetchedAt).toBe("2026-02-24T00:00:01.001Z");
      expect(provider?.windows).toEqual([
        expect.objectContaining({
          id: "weekly",
          utilizationPercent: 46,
        }),
      ]);
      expect(provider?.capabilities.session).toBe(false);
      expect(provider?.capabilities.weekly).toBe(true);
      expect(mocks.fetchCodexRateLimits).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { providerId: "codex" as const, ttlMs: 600_000 },
    { providerId: "claude" as const, ttlMs: 180_000 },
  ])(
    "keeps $providerId billing cached for $ttlMs ms and supports forced refresh",
    async ({ providerId, ttlMs }) => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-02-24T00:00:00.000Z"));
        const getProviderCost = vi
          .fn()
          .mockResolvedValue(createCostResult("2026-02-24T00:00:00.000Z"));
        const service = createUsageDashboardService({
          usageConfig: configDefaults.usage,
          costProvider: {
            getProviderCost,
          },
        });

        await service.getProviderBillingSnapshot(providerId);
        expect(getProviderCost).toHaveBeenCalledTimes(1);

        vi.setSystemTime(new Date(Date.parse("2026-02-24T00:00:00.000Z") + ttlMs - 1));
        await service.getProviderBillingSnapshot(providerId);
        expect(getProviderCost).toHaveBeenCalledTimes(1);

        vi.setSystemTime(new Date(Date.parse("2026-02-24T00:00:00.000Z") + ttlMs));
        await service.getProviderBillingSnapshot(providerId);
        expect(getProviderCost).toHaveBeenCalledTimes(2);

        const refreshed = await service.getProviderBillingSnapshot(providerId, {
          forceRefresh: true,
        });
        expect(getProviderCost).toHaveBeenCalledTimes(3);
        expect(refreshed.billing.costTodayUsd).toBe(1.2);
        expect(refreshed.windows).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("reuses provider core snapshot until the ttl expires", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-02-24T00:00:00.000Z"));
      const service = createUsageDashboardService({
        cacheTtlMs: 1_000,
      });

      const first = await service.getDashboard({ provider: "codex" });
      expect(first.providers[0]?.fetchedAt).toBe("2026-02-24T00:00:00.000Z");
      expect(mocks.fetchCodexRateLimits).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date("2026-02-24T00:00:00.999Z"));
      const cached = await service.getDashboard({ provider: "codex" });
      expect(cached.providers[0]?.fetchedAt).toBe("2026-02-24T00:00:00.000Z");
      expect(mocks.fetchCodexRateLimits).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date("2026-02-24T00:00:01.001Z"));
      const refreshed = await service.getDashboard({ provider: "codex" });
      expect(refreshed.providers[0]?.fetchedAt).toBe("2026-02-24T00:00:01.001Z");
      expect(mocks.fetchCodexRateLimits).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps upstream credits and core metadata separate from transcript billing", async () => {
    const getProviderCost = vi.fn().mockResolvedValue(createCostResult(new Date().toISOString()));
    const service = createUsageDashboardService({ costProvider: { getProviderCost } });
    const core = await service.getProviderSnapshot("codex");
    expect(core.billing.creditsLeft).toBe(100);
    expect(core.capabilities.credits).toBe(true);
    expect(core.billing.costTodayUsd).toBeNull();
    expect(core.capabilities.cost).toBe(false);
    expect(getProviderCost).not.toHaveBeenCalled();

    const billing = await service.getProviderBillingSnapshot("codex");
    expect(billing).toMatchObject({
      status: core.status,
      issues: core.issues,
      fetchedAt: core.fetchedAt,
      staleAt: core.staleAt,
      windows: [],
      billing: { creditsLeft: 100, costTodayUsd: 1.2, costLast30DaysUsd: 12.3 },
      capabilities: { credits: true, cost: true },
    });
    expect(await service.getProviderSnapshot("codex")).toEqual(core);
    expect((await service.getDashboard({ provider: "codex" })).providers).toEqual([core]);
    expect(getProviderCost).toHaveBeenCalledTimes(1);
    expect(mocks.fetchCodexRateLimits).toHaveBeenCalledTimes(1);
  });

  it.each(["claude", "codex"] as const)(
    "preserves %s usage failures even when billing succeeds",
    async (providerId) => {
      const fetchUsage =
        providerId === "claude"
          ? mocks.fetchClaudeOauthUsageWithFallback
          : mocks.fetchCodexRateLimits;
      const issue = {
        code: "UPSTREAM_UNAVAILABLE",
        message: "upstream unavailable",
        severity: "error",
      };
      const getProviderCost = vi.fn().mockResolvedValue(createCostResult(new Date().toISOString()));
      const service = createUsageDashboardService({ costProvider: { getProviderCost } });
      const healthy = await service.getProviderSnapshot(providerId);
      fetchUsage.mockRejectedValue(new UsageProviderError("UPSTREAM_UNAVAILABLE", issue.message));

      const degraded = await service.getProviderSnapshot(providerId, { forceRefresh: true });
      expect(degraded).toEqual({ ...healthy, status: "degraded", issues: [issue] });
      expect(await service.getProviderBillingSnapshot(providerId)).toMatchObject({
        status: "degraded",
        issues: [issue],
        fetchedAt: healthy.fetchedAt,
        staleAt: healthy.staleAt,
        billing: { costTodayUsd: 1.2 },
      });

      const coldService = createUsageDashboardService({ costProvider: { getProviderCost } });
      const failed = await coldService.getProviderSnapshot(providerId);
      expect(failed).toMatchObject({ status: "error", windows: [], issues: [issue] });
      expect(await coldService.getProviderBillingSnapshot(providerId)).toMatchObject({
        status: "error",
        windows: [],
        issues: [issue],
        billing: { costTodayUsd: 1.2 },
      });
    },
  );

  it("keeps billing failure issues out of the core snapshot", async () => {
    const getProviderCost = vi.fn().mockRejectedValue(new Error("transcript failure"));
    const service = createUsageDashboardService({ costProvider: { getProviderCost } });
    const core = await service.getProviderSnapshot("claude");
    const billing = await service.getProviderBillingSnapshot("claude");
    expect(billing.billing.costTodayUsd).toBeNull();
    expect(billing.issues).toContainEqual(
      expect.objectContaining({ code: "COST_SOURCE_UNAVAILABLE" }),
    );
    expect(await service.getProviderSnapshot("claude")).toEqual(core);
    expect(getProviderCost).toHaveBeenCalledTimes(1);
  });

  it("serves degraded cached data during provider backoff and retries after backoff expires", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-02-24T00:00:00.000Z"));
      const service = createUsageDashboardService({
        cacheTtlMs: 1_000,
        backoffMs: 5_000,
      });

      await service.getDashboard({ provider: "codex" });
      expect(mocks.fetchCodexRateLimits).toHaveBeenCalledTimes(1);

      mocks.fetchCodexRateLimits.mockRejectedValue(new Error("temporary upstream failure"));

      vi.setSystemTime(new Date("2026-02-24T00:00:01.001Z"));
      const degraded = await service.getDashboard({ provider: "codex" });
      expect(degraded.providers[0]?.status).toBe("degraded");
      expect(degraded.providers[0]?.issues.at(-1)?.message).toBe("Usage provider request failed");
      expect(mocks.fetchCodexRateLimits).toHaveBeenCalledTimes(2);

      vi.setSystemTime(new Date("2026-02-24T00:00:04.000Z"));
      const duringBackoff = await service.getDashboard({ provider: "codex" });
      expect(duringBackoff.providers[0]?.status).toBe("degraded");
      expect(duringBackoff.providers[0]?.issues.at(-1)?.message).toBe(
        "Using cached usage data while provider is recovering.",
      );
      expect(mocks.fetchCodexRateLimits).toHaveBeenCalledTimes(2);

      vi.setSystemTime(new Date("2026-02-24T00:00:06.002Z"));
      mocks.fetchCodexRateLimits.mockResolvedValue(codexRateLimitsResponse);
      const recovered = await service.getDashboard({ provider: "codex" });
      expect(recovered.providers[0]?.status).toBe("ok");
      expect(recovered.providers[0]?.fetchedAt).toBe("2026-02-24T00:00:06.002Z");
      expect(mocks.fetchCodexRateLimits).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
