import { parseIsoToMs } from "../utils/time";

import { type TimelineEvent, toIso } from "./timeline-restore";
import type { TimelineState } from "./types";

export type ClosePaneInput = {
  paneId: string;
  at?: string;
};

export const resolveAtMs = (at: string | undefined, fallbackMs: number) => {
  const parsed = parseIsoToMs(at);
  return parsed == null ? fallbackMs : parsed;
};

export const prunePane = (timelineState: TimelineState, paneId: string, nowMs: number) => {
  const events = timelineState.eventsByPane.get(paneId);
  if (!events || events.length === 0) {
    return;
  }
  const thresholdMs = nowMs - timelineState.retentionMs;
  const retained = events.filter((event) => {
    if (!event.endedAt) {
      return true;
    }
    const endedAtMs = parseIsoToMs(event.endedAt);
    if (endedAtMs == null) {
      return true;
    }
    return endedAtMs >= thresholdMs;
  });

  events.splice(0, events.length, ...retained);
};

// Evicts the oldest closed events across all panes once the store holds more
// than `maxEvents`. Open events are the current state of a pane and are kept.
export const evictOverflowEvents = (timelineState: TimelineState) => {
  let total = 0;
  timelineState.eventsByPane.forEach((events) => {
    total += events.length;
  });
  const overflow = total - timelineState.maxEvents;
  if (overflow <= 0) {
    return;
  }
  const closed: Array<{ event: TimelineEvent; endedAtMs: number }> = [];
  timelineState.eventsByPane.forEach((events) => {
    events.forEach((event) => {
      const endedAtMs = parseIsoToMs(event.endedAt);
      if (endedAtMs != null) {
        closed.push({ event, endedAtMs });
      }
    });
  });
  closed.sort((left, right) => left.endedAtMs - right.endedAtMs);
  const evicted = new Set(closed.slice(0, overflow).map(({ event }) => event));
  timelineState.eventsByPane.forEach((events, paneId) => {
    const retained = events.filter((event) => !evicted.has(event));
    if (retained.length === 0) {
      timelineState.eventsByPane.delete(paneId);
      return;
    }
    events.splice(0, events.length, ...retained);
  });
};

export const closePane = (timelineState: TimelineState, { paneId, at }: ClosePaneInput) => {
  if (!paneId) {
    return;
  }
  const events = timelineState.eventsByPane.get(paneId);
  if (!events || events.length === 0) {
    return;
  }
  const last = events.at(-1);
  if (!last || last.endedAt) {
    return;
  }
  const nowMs = timelineState.now().getTime();
  const startedAtMs = parseIsoToMs(last.startedAt) ?? nowMs;
  const atMs = resolveAtMs(at, nowMs);
  last.endedAt = toIso(Math.max(startedAtMs, atMs));
  prunePane(timelineState, paneId, nowMs);
};
