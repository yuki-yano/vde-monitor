import { createChangeSet } from "../utils/change-set";

import { type ClosePaneInput, closePane as closePaneEvent, prunePane } from "./prune";
import {
  DEFAULT_RETENTION_MS,
  type GetRepoTimelineInput,
  type GetTimelineInput,
  getTimeline as queryPaneTimeline,
  getRepoTimeline as queryRepoTimeline,
} from "./query";
import { type RecordStateTransitionInput, recordStateTransition } from "./record";
import {
  type SessionTimelinePersistedEvent,
  type SessionTimelinePersistedEvents,
  type TimelineEvent,
  normalizeRestoredPaneEvents,
} from "./timeline-restore";
import type { TimelineState } from "./types";

type StoreOptions = {
  now?: () => Date;
  retentionMs?: number;
};

const isSamePersistedEvent = (persisted: SessionTimelinePersistedEvent, event: TimelineEvent) =>
  persisted.paneId === event.paneId &&
  persisted.state === event.state &&
  persisted.reason === event.reason &&
  (persisted.repoRoot ?? null) === event.repoRoot &&
  persisted.startedAt === event.startedAt &&
  (persisted.endedAt ?? null) === event.endedAt &&
  persisted.source === event.source;

export const createSessionTimelineStore = (options: StoreOptions = {}) => {
  const timelineState: TimelineState = {
    eventsByPane: new Map(),
    sequence: 0,
    now: options.now ?? (() => new Date()),
    retentionMs: options.retentionMs ?? DEFAULT_RETENTION_MS,
    changes: createChangeSet<TimelineEvent>(),
  };

  const record = (input: RecordStateTransitionInput) => recordStateTransition(timelineState, input);

  const closePane = (input: ClosePaneInput) => closePaneEvent(timelineState, input);

  const getTimeline = (input: GetTimelineInput) => queryPaneTimeline(timelineState, input);

  const getRepoTimeline = (input: GetRepoTimelineInput) => queryRepoTimeline(timelineState, input);

  const reset = () => {
    timelineState.eventsByPane.forEach((events) => {
      events.forEach((event) => timelineState.changes.remove(event.id, event));
    });
    timelineState.eventsByPane.clear();
  };

  // Recording prunes only the pane it touches, so panes that stopped changing
  // are pruned here.
  const pruneExpired = () => {
    const nowMs = timelineState.now().getTime();
    timelineState.eventsByPane.forEach((_events, paneId) => {
      prunePane(timelineState, paneId, nowMs);
    });
  };

  const serialize = (): SessionTimelinePersistedEvents => {
    pruneExpired();
    const output: SessionTimelinePersistedEvents = {};
    timelineState.eventsByPane.forEach((events, paneId) => {
      if (events.length === 0) {
        return;
      }
      output[paneId] = events.map((event) => ({ ...event }));
    });
    return output;
  };

  const restore = (
    persisted:
      | SessionTimelinePersistedEvents
      | Map<string, SessionTimelinePersistedEvent[]>
      | null
      | undefined,
  ) => {
    timelineState.eventsByPane.clear();
    timelineState.sequence = 0;
    timelineState.changes.clear();
    if (!persisted) {
      return;
    }

    const loadedById = new Map<string, SessionTimelinePersistedEvent>();
    const entries =
      persisted instanceof Map ? Array.from(persisted.entries()) : Object.entries(persisted);
    entries.forEach(([paneId, events]) => {
      if (!paneId || !Array.isArray(events)) {
        return;
      }
      events.forEach((event) => loadedById.set(event.id, event));
      const { events: restored, maxSequence } = normalizeRestoredPaneEvents(paneId, events);
      if (restored.length > 0) {
        timelineState.eventsByPane.set(paneId, restored);
      }
      timelineState.sequence = Math.max(timelineState.sequence, maxSequence);
    });

    pruneExpired();

    // Normalization merges, clamps and closes events; persist that result once
    // so the stored history matches memory.
    timelineState.eventsByPane.forEach((events) => {
      events.forEach((event) => {
        const loaded = loadedById.get(event.id);
        loadedById.delete(event.id);
        if (loaded == null || !isSamePersistedEvent(loaded, event)) {
          timelineState.changes.upsert(event.id, event);
        }
      });
    });
    loadedById.forEach((event, id) => {
      timelineState.changes.remove(id, { ...event, repoRoot: event.repoRoot ?? null });
    });
  };

  return {
    record,
    closePane,
    getTimeline,
    getRepoTimeline,
    reset,
    pruneExpired,
    serialize,
    restore,
    changes: timelineState.changes,
  };
};
