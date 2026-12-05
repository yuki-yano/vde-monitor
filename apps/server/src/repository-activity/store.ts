import path from "node:path";

import type {
  SessionStateTimelineRange,
  UsageRepositoryActivityResponse,
} from "@vde-monitor/shared";

import { RANGE_MS } from "../state-timeline/query";
import { createChangeSet } from "../utils/change-set";
import { parseIsoToMs } from "../utils/time";

export type ActivityInterval = {
  id: string;
  paneId: string;
  repoRoot: string | null;
  runId: string | null;
  verified: true;
  startedAt: string;
  endedAt: string | null;
};

export type CompletedRun = {
  epoch: string;
  runSeq: number;
  repoRoot: string | null;
  completedAt: string;
  source: ReliableCompletionSource;
};

type ReliableCompletionSource = "hook:stop" | "herdr:done";

export type CoverageGap = {
  startedAt: string;
  endedAt: string;
};

export type PersistedRepositoryActivity = {
  trackingStartedAt: string;
  // Null until the first save after the store was created.
  savedAt: string | null;
  intervals: ActivityInterval[];
  completedRuns: CompletedRun[];
  gaps: CoverageGap[];
};

type StoreOptions = {
  now?: () => Date;
  retentionMs?: number;
  maxIntervals?: number;
};

// Pane observations arrive on every poll for every pane, so pruning there must
// not rescan the whole history each time. Retention is measured in days, so a
// minute of extra retention between prunes is not observable.
const PRUNE_INTERVAL_MS = 60_000;
// Bounds persisted state size. Short agent runs can produce thousands of
// intervals per day, so the 30 day retention alone does not bound the store.
const DEFAULT_MAX_INTERVALS = 10_000;

type ObservePaneInput = {
  paneId: string;
  running: boolean;
  repoRoot: string | null;
  runId: string | null;
  verified: boolean;
  at?: string;
};

type RecordCompletedRunInput = {
  epoch: string;
  runSeq: number;
  repoRoot: string | null;
  source: ReliableCompletionSource;
  at?: string;
};

type RecordCoverageGapInput = {
  startedAt: string;
  endedAt: string;
};

type MutableRepoMetrics = {
  repoRoot: string;
  agentTimeMs: number;
  completedRunCount: number;
  lastActiveAtMs: number;
  intervals: Array<{ startedAtMs: number; endedAtMs: number }>;
};

const toIso = (ms: number) => new Date(ms).toISOString();

const resolveAtMs = (at: string | undefined, fallbackMs: number) => parseIsoToMs(at) ?? fallbackMs;

const completionKey = (epoch: string, runSeq: number) => `${epoch}\0${String(runSeq)}`;

const gapKey = (gap: CoverageGap) => `${gap.startedAt}\0${gap.endedAt}`;

const mergeDuration = (intervals: Array<{ startedAtMs: number; endedAtMs: number }>) => {
  if (intervals.length === 0) return 0;
  intervals.sort(
    (left, right) => left.startedAtMs - right.startedAtMs || left.endedAtMs - right.endedAtMs,
  );
  let durationMs = 0;
  let currentStartMs = intervals[0]?.startedAtMs ?? 0;
  let currentEndMs = intervals[0]?.endedAtMs ?? currentStartMs;
  for (let index = 1; index < intervals.length; index += 1) {
    const interval = intervals[index];
    if (!interval) continue;
    if (interval.startedAtMs <= currentEndMs) {
      currentEndMs = Math.max(currentEndMs, interval.endedAtMs);
      continue;
    }
    durationMs += currentEndMs - currentStartMs;
    currentStartMs = interval.startedAtMs;
    currentEndMs = interval.endedAtMs;
  }
  return durationMs + currentEndMs - currentStartMs;
};

export const createRepositoryActivityStore = (options: StoreOptions = {}) => {
  const now = options.now ?? (() => new Date());
  const retentionMs = options.retentionMs ?? RANGE_MS["30d"];
  const maxIntervals = options.maxIntervals ?? DEFAULT_MAX_INTERVALS;
  let lastPrunedAtMs: number | null = null;
  let trackingStartedAt = now().toISOString();
  let sequence = 0;
  const intervals: ActivityInterval[] = [];
  const completedRuns: CompletedRun[] = [];
  const completedRunIds = new Set<string>();
  const verifiedRunIds = new Set<string>();
  const gaps: CoverageGap[] = [];
  const openIntervalByPane = new Map<string, ActivityInterval>();
  const changes = {
    intervals: createChangeSet<ActivityInterval>(),
    completedRuns: createChangeSet<CompletedRun>(),
    gaps: createChangeSet<CoverageGap>(),
  };

  // Evicts the oldest closed intervals beyond the capacity and moves the
  // tracking start past them, so ranges that reach into the evicted history
  // report partial coverage instead of silently undercounting. Returns the
  // retained intervals and the end of the evicted history, if any.
  const evictOverflowIntervals = (retainedIntervals: ActivityInterval[]) => {
    const overflow = retainedIntervals.length - maxIntervals;
    if (overflow <= 0) return { retainedIntervals, evictedThroughMs: null };
    const evicted = retainedIntervals
      .flatMap((interval) => {
        const endedAtMs = parseIsoToMs(interval.endedAt);
        return endedAtMs == null ? [] : [{ interval, endedAtMs }];
      })
      .sort((left, right) => left.endedAtMs - right.endedAtMs)
      .slice(0, overflow);
    const evictedThroughMs = evicted.at(-1)?.endedAtMs;
    if (evictedThroughMs == null) return { retainedIntervals, evictedThroughMs: null };
    const trackingStartedAtMs = parseIsoToMs(trackingStartedAt) ?? evictedThroughMs;
    trackingStartedAt = toIso(Math.max(trackingStartedAtMs, evictedThroughMs));
    const evictedIntervals = new Set(evicted.map(({ interval }) => interval));
    return {
      retainedIntervals: retainedIntervals.filter((interval) => !evictedIntervals.has(interval)),
      evictedThroughMs,
    };
  };

  const prune = (nowMs: number) => {
    lastPrunedAtMs = nowMs;
    const thresholdMs = nowMs - retentionMs;
    const { retainedIntervals, evictedThroughMs } = evictOverflowIntervals(
      intervals.filter((interval) => {
        if (interval.endedAt == null) return true;
        return (parseIsoToMs(interval.endedAt) ?? nowMs) >= thresholdMs;
      }),
    );
    if (retainedIntervals.length !== intervals.length) {
      const retainedSet = new Set(retainedIntervals);
      intervals.forEach((interval) => {
        if (!retainedSet.has(interval)) changes.intervals.remove(interval.id, interval);
      });
    }
    intervals.splice(0, intervals.length, ...retainedIntervals);
    verifiedRunIds.clear();
    intervals.forEach((interval) => {
      if (interval.runId != null) verifiedRunIds.add(interval.runId);
    });

    // Completions inside the evicted history lost their intervals and would
    // otherwise be reported as unverified.
    const retainedRuns = completedRuns.filter((run) => {
      const completedAtMs = parseIsoToMs(run.completedAt) ?? nowMs;
      const retained =
        completedAtMs >= thresholdMs &&
        (evictedThroughMs == null || completedAtMs > evictedThroughMs);
      if (!retained) changes.completedRuns.remove(completionKey(run.epoch, run.runSeq), run);
      return retained;
    });
    completedRuns.splice(0, completedRuns.length, ...retainedRuns);
    completedRunIds.clear();
    completedRuns.forEach((run) => completedRunIds.add(completionKey(run.epoch, run.runSeq)));

    const retainedGaps = gaps.filter((gap) => {
      const retained = (parseIsoToMs(gap.endedAt) ?? nowMs) >= thresholdMs;
      if (!retained) changes.gaps.remove(gapKey(gap), gap);
      return retained;
    });
    gaps.splice(0, gaps.length, ...retainedGaps);
  };

  const pruneIfDue = (nowMs: number) => {
    if (
      lastPrunedAtMs != null &&
      nowMs >= lastPrunedAtMs &&
      nowMs - lastPrunedAtMs < PRUNE_INTERVAL_MS
    ) {
      return;
    }
    prune(nowMs);
  };

  const closeOpenInterval = (paneId: string, atMs: number) => {
    const current = openIntervalByPane.get(paneId);
    if (!current) return atMs;
    const startedAtMs = parseIsoToMs(current.startedAt) ?? atMs;
    const endedAtMs = Math.max(startedAtMs, atMs);
    current.endedAt = toIso(endedAtMs);
    changes.intervals.upsert(current.id, current);
    openIntervalByPane.delete(paneId);
    return endedAtMs;
  };

  const observePane = ({ paneId, running, repoRoot, runId, verified, at }: ObservePaneInput) => {
    if (!paneId) return;
    const nowMs = now().getTime();
    const atMs = Math.min(nowMs, resolveAtMs(at, nowMs));
    const current = openIntervalByPane.get(paneId);
    if (!running) {
      closeOpenInterval(paneId, atMs);
      pruneIfDue(nowMs);
      return;
    }
    const runWasPreviouslyVerified = runId != null && verifiedRunIds.has(runId);
    if (!verified && !runWasPreviouslyVerified) {
      closeOpenInterval(paneId, atMs);
      pruneIfDue(nowMs);
      return;
    }
    if (current?.repoRoot === repoRoot && current.runId === runId) return;
    const latestClosedAtMs =
      current == null && runId != null
        ? intervals.reduce<number | null>((latest, interval) => {
            if (interval.paneId !== paneId || interval.runId !== runId) return latest;
            const endedAtMs = parseIsoToMs(interval.endedAt);
            if (endedAtMs == null) return latest;
            return latest == null ? endedAtMs : Math.max(latest, endedAtMs);
          }, null)
        : null;
    const safeAtMs =
      latestClosedAtMs != null && atMs < latestClosedAtMs
        ? Math.max(nowMs, latestClosedAtMs)
        : atMs;
    const startedAtMs = closeOpenInterval(paneId, safeAtMs);
    sequence += 1;
    const interval: ActivityInterval = {
      id: `${paneId}:${startedAtMs}:${sequence}`,
      paneId,
      repoRoot,
      runId,
      verified: true,
      startedAt: toIso(startedAtMs),
      endedAt: null,
    };
    intervals.push(interval);
    changes.intervals.upsert(interval.id, interval);
    if (runId != null) verifiedRunIds.add(runId);
    openIntervalByPane.set(paneId, interval);
    pruneIfDue(nowMs);
  };

  const closePane = (paneId: string, at?: string) => {
    const nowMs = now().getTime();
    closeOpenInterval(paneId, Math.min(nowMs, resolveAtMs(at, nowMs)));
    pruneIfDue(nowMs);
  };

  const recordCompletedRun = ({ epoch, runSeq, repoRoot, source, at }: RecordCompletedRunInput) => {
    if (!epoch || !Number.isSafeInteger(runSeq) || runSeq <= 0) return;
    const key = completionKey(epoch, runSeq);
    if (completedRunIds.has(key)) return;
    const nowMs = now().getTime();
    const run: CompletedRun = {
      epoch,
      runSeq,
      repoRoot,
      completedAt: toIso(Math.min(nowMs, resolveAtMs(at, nowMs))),
      source,
    };
    completedRuns.push(run);
    changes.completedRuns.upsert(key, run);
    completedRunIds.add(key);
    pruneIfDue(nowMs);
  };

  const recordCoverageGap = ({ startedAt, endedAt }: RecordCoverageGapInput) => {
    const nowMs = now().getTime();
    let startedAtMs = Math.min(nowMs, resolveAtMs(startedAt, nowMs));
    let endedAtMs = Math.min(nowMs, resolveAtMs(endedAt, nowMs));
    if (endedAtMs < startedAtMs) {
      [startedAtMs, endedAtMs] = [endedAtMs, startedAtMs];
    }
    if (endedAtMs === startedAtMs) return;

    const retained: CoverageGap[] = [];
    gaps.forEach((gap) => {
      const gapStartMs = parseIsoToMs(gap.startedAt) ?? startedAtMs;
      const gapEndMs = parseIsoToMs(gap.endedAt) ?? endedAtMs;
      if (gapEndMs < startedAtMs || gapStartMs > endedAtMs) {
        retained.push(gap);
        return;
      }
      startedAtMs = Math.min(startedAtMs, gapStartMs);
      endedAtMs = Math.max(endedAtMs, gapEndMs);
      changes.gaps.remove(gapKey(gap), gap);
    });
    const merged = { startedAt: toIso(startedAtMs), endedAt: toIso(endedAtMs) };
    retained.push(merged);
    changes.gaps.upsert(gapKey(merged), merged);
    gaps.splice(0, gaps.length, ...retained);
    pruneIfDue(nowMs);
  };

  const serialize = (): PersistedRepositoryActivity => {
    const nowMs = now().getTime();
    prune(nowMs);
    return {
      trackingStartedAt,
      savedAt: toIso(nowMs),
      intervals: intervals.map((interval) => ({ ...interval })),
      completedRuns: completedRuns.map((run) => ({ ...run })),
      gaps: gaps.map((gap) => ({ ...gap })),
    };
  };

  const restore = (persisted: PersistedRepositoryActivity | null) => {
    intervals.splice(0);
    completedRuns.splice(0);
    gaps.splice(0);
    completedRunIds.clear();
    verifiedRunIds.clear();
    openIntervalByPane.clear();
    changes.intervals.clear();
    changes.completedRuns.clear();
    changes.gaps.clear();
    sequence = 0;
    const restoredAtMs = now().getTime();
    trackingStartedAt = toIso(restoredAtMs);
    if (persisted == null) return;
    const persistedTrackingStartedAtMs = parseIsoToMs(persisted.trackingStartedAt);
    if (persistedTrackingStartedAtMs != null) {
      trackingStartedAt = toIso(Math.min(persistedTrackingStartedAtMs, restoredAtMs));
    }
    const savedAtMs = parseIsoToMs(persisted.savedAt);
    persisted.intervals.forEach((loaded) => {
      const interval = { ...loaded };
      if (interval.endedAt == null) {
        const startedAtMs = parseIsoToMs(interval.startedAt) ?? restoredAtMs;
        const closedAtMs = Math.min(savedAtMs ?? restoredAtMs, restoredAtMs);
        interval.endedAt = toIso(Math.max(startedAtMs, closedAtMs));
        changes.intervals.upsert(interval.id, interval);
      }
      intervals.push(interval);
      if (interval.runId != null) verifiedRunIds.add(interval.runId);
      const parsedSequence = Number.parseInt(interval.id.split(":").at(-1) ?? "0", 10);
      if (Number.isSafeInteger(parsedSequence)) sequence = Math.max(sequence, parsedSequence);
    });
    persisted.completedRuns.forEach((run) => {
      const key = completionKey(run.epoch, run.runSeq);
      if (completedRunIds.has(key)) return;
      completedRunIds.add(key);
      completedRuns.push({ ...run });
    });
    persisted.gaps.forEach((gap) => gaps.push({ ...gap }));
    if (savedAtMs != null && restoredAtMs > savedAtMs) {
      const restartGap = { startedAt: toIso(savedAtMs), endedAt: toIso(restoredAtMs) };
      gaps.push(restartGap);
      changes.gaps.upsert(gapKey(restartGap), restartGap);
    }
    prune(restoredAtMs);
  };

  const getActivity = (
    range: SessionStateTimelineRange = "24h",
  ): UsageRepositoryActivityResponse => {
    const rangeEndMs = now().getTime();
    const rangeStartMs = rangeEndMs - RANGE_MS[range];
    prune(rangeEndMs);
    const metricsByRepo = new Map<string, MutableRepoMetrics>();
    let unattributedRunningMs = 0;
    let unattributedCompletedRunCount = 0;
    let unverifiedCompletedRunCount = 0;

    const getMetrics = (repoRoot: string) => {
      let metrics = metricsByRepo.get(repoRoot);
      if (!metrics) {
        metrics = {
          repoRoot,
          agentTimeMs: 0,
          completedRunCount: 0,
          lastActiveAtMs: rangeStartMs,
          intervals: [],
        };
        metricsByRepo.set(repoRoot, metrics);
      }
      return metrics;
    };

    intervals.forEach((interval) => {
      const rawStartMs = parseIsoToMs(interval.startedAt);
      const rawEndMs = parseIsoToMs(interval.endedAt) ?? rangeEndMs;
      if (rawStartMs == null || rawEndMs <= rangeStartMs || rawStartMs >= rangeEndMs) return;
      const startedAtMs = Math.max(rangeStartMs, rawStartMs);
      const endedAtMs = Math.min(rangeEndMs, rawEndMs);
      if (endedAtMs <= startedAtMs) return;
      const durationMs = endedAtMs - startedAtMs;
      if (interval.repoRoot == null) {
        unattributedRunningMs += durationMs;
        return;
      }
      const metrics = getMetrics(interval.repoRoot);
      metrics.agentTimeMs += durationMs;
      metrics.lastActiveAtMs = Math.max(metrics.lastActiveAtMs, endedAtMs);
      metrics.intervals.push({ startedAtMs, endedAtMs });
    });

    completedRuns.forEach((run) => {
      const completedAtMs = parseIsoToMs(run.completedAt);
      if (completedAtMs == null || completedAtMs < rangeStartMs || completedAtMs > rangeEndMs) {
        return;
      }
      if (!verifiedRunIds.has(`${run.epoch}:${run.runSeq}`)) {
        unverifiedCompletedRunCount += 1;
      }
      if (run.repoRoot == null) {
        unattributedCompletedRunCount += 1;
        return;
      }
      const metrics = getMetrics(run.repoRoot);
      metrics.completedRunCount += 1;
      metrics.lastActiveAtMs = Math.max(metrics.lastActiveAtMs, completedAtMs);
    });

    const coverageIntervals: Array<{ startedAtMs: number; endedAtMs: number }> = [];
    const trackingStartedAtMs = parseIsoToMs(trackingStartedAt) ?? rangeEndMs;
    if (trackingStartedAtMs > rangeStartMs) {
      coverageIntervals.push({
        startedAtMs: rangeStartMs,
        endedAtMs: Math.min(rangeEndMs, trackingStartedAtMs),
      });
    }
    gaps.forEach((gap) => {
      const startedAtMs = Math.max(rangeStartMs, parseIsoToMs(gap.startedAt) ?? rangeEndMs);
      const endedAtMs = Math.min(rangeEndMs, parseIsoToMs(gap.endedAt) ?? rangeStartMs);
      if (endedAtMs > startedAtMs) coverageIntervals.push({ startedAtMs, endedAtMs });
    });
    const gapDurationMs = mergeDuration(coverageIntervals);
    const rangeEnd = toIso(rangeEndMs);
    return {
      range,
      rangeStart: toIso(rangeStartMs),
      rangeEnd,
      coverage: {
        status: gapDurationMs > 0 || unverifiedCompletedRunCount > 0 ? "partial" : "complete",
        trackingStartedAt,
        gapDurationMs,
        unattributedRunningMs,
        unattributedCompletedRunCount,
        unverifiedCompletedRunCount,
      },
      items: [...metricsByRepo.values()]
        .map((metrics) => ({
          repoKey: metrics.repoRoot,
          repoRoot: metrics.repoRoot,
          repoName: path.basename(metrics.repoRoot) || metrics.repoRoot,
          activeTimeMs: mergeDuration(metrics.intervals),
          agentTimeMs: metrics.agentTimeMs,
          completedRunCount: metrics.completedRunCount,
          lastActiveAt: toIso(metrics.lastActiveAtMs),
        }))
        .sort(
          (left, right) =>
            right.activeTimeMs - left.activeTimeMs || left.repoRoot.localeCompare(right.repoRoot),
        ),
      fetchedAt: rangeEnd,
    };
  };

  return {
    observePane,
    closePane,
    recordCompletedRun,
    recordCoverageGap,
    serialize,
    restore,
    getActivity,
    getTrackingStartedAt: () => trackingStartedAt,
    changes,
  };
};
