import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import type { RepoNote, SessionDetail, SessionStateValue } from "@vde-monitor/shared";

import type {
  ActivityInterval,
  CompletedRun,
  CoverageGap,
  PersistedRepositoryActivity,
} from "./repository-activity/store";
import type { TimelineEvent } from "./state-timeline/timeline-restore";
import type { ChangeSet } from "./utils/change-set";

export type PersistedLifecycle = Exclude<SessionStateValue, "DONE">;

export type PersistedAgentIdentity = "codex" | "claude" | "unknown";

export type PersistedCompletionCursor = {
  epoch: string;
  paneInstanceKey: string | null;
  agent: "codex" | "claude";
  agentSessionId: string | null;
  identityConfirmedAt: string | null;
  agentPresent: boolean;
  syntheticCompletionArmed: boolean;
  consecutiveAbsentObservations: number;
  runSeq: number;
  openRunSeq: number | null;
  completedSeq: number;
  acknowledgedSeq: number;
};

export type PersistedSessionRuntimeState = {
  lifecycle: PersistedLifecycle;
  completionCursor: PersistedCompletionCursor | null;
  lastAgent: PersistedAgentIdentity;
  lastRunStartedRunId: string | null;
};

export type PersistedSession = {
  paneId: string;
  lastOutputAt: string | null;
  lastEventAt: string | null;
  lastMessage: string | null;
  lastInputAt: string | null;
  lastRunStartedAt?: string | null;
  lastRunStartedAtVerified?: boolean;
  lastRunStartedRunId?: string | null;
  manualSortAt?: string | null;
  agentSessionId?: string | null;
  agentSessionSource?: "hook" | "lsof" | "history" | null;
  agentSessionConfidence?: "high" | "medium" | "low" | null;
  agentSessionObservedAt?: string | null;
  customTitle: string | null;
  lifecycle: PersistedLifecycle;
  completionCursor: PersistedCompletionCursor | null;
  lastAgent: PersistedAgentIdentity;
  stateReason: string;
  repoRoot?: string | null;
};

export type PersistedTimelineMap = Map<string, TimelineEvent[]>;
export type PersistedSessionMap = Map<string, PersistedSession>;
export type PersistedRepoNotesMap = Map<string, RepoNote[]>;

export type RestoredPersistedState = {
  sessions: PersistedSessionMap;
  timeline: PersistedTimelineMap;
  repoNotes: PersistedRepoNotesMap;
  repositoryActivity: PersistedRepositoryActivity | null;
};

const isLifecycle = (value: unknown): value is PersistedLifecycle =>
  value === "RUNNING" ||
  value === "WAITING_INPUT" ||
  value === "WAITING_PERMISSION" ||
  value === "SHELL" ||
  value === "UNKNOWN";

const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

const isOptionalNullableString = (value: unknown): value is string | null | undefined =>
  value == null || typeof value === "string";

const isNullableTimestamp = (value: unknown): value is string | null =>
  value === null || (typeof value === "string" && !Number.isNaN(Date.parse(value)));

const isNonNegativeSafeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isPersistedAgentIdentity = (value: unknown): value is PersistedAgentIdentity =>
  value === "codex" || value === "claude" || value === "unknown";

const isPersistedCompletionCursor = (value: unknown): value is PersistedCompletionCursor => {
  if (!value || typeof value !== "object") {
    return false;
  }
  const cursor = value as Partial<PersistedCompletionCursor>;
  if (
    typeof cursor.epoch !== "string" ||
    cursor.epoch.length === 0 ||
    !isNullableString(cursor.paneInstanceKey) ||
    (cursor.agent !== "codex" && cursor.agent !== "claude") ||
    !isNullableString(cursor.agentSessionId) ||
    !isNullableTimestamp(cursor.identityConfirmedAt) ||
    typeof cursor.agentPresent !== "boolean" ||
    typeof cursor.syntheticCompletionArmed !== "boolean" ||
    !isNonNegativeSafeInteger(cursor.consecutiveAbsentObservations) ||
    !isNonNegativeSafeInteger(cursor.runSeq) ||
    !isNonNegativeSafeInteger(cursor.completedSeq) ||
    !isNonNegativeSafeInteger(cursor.acknowledgedSeq) ||
    (cursor.openRunSeq != null && !isNonNegativeSafeInteger(cursor.openRunSeq))
  ) {
    return false;
  }
  if (
    cursor.acknowledgedSeq > cursor.completedSeq ||
    cursor.completedSeq > cursor.runSeq ||
    (cursor.openRunSeq != null && cursor.openRunSeq !== cursor.runSeq)
  ) {
    return false;
  }
  return (
    !cursor.syntheticCompletionArmed ||
    (cursor.runSeq === 0 && cursor.openRunSeq == null && cursor.completedSeq === 0)
  );
};

const isPersistedSession = (value: unknown): value is PersistedSession => {
  if (!value || typeof value !== "object") {
    return false;
  }
  const session = value as Partial<PersistedSession>;
  return (
    typeof session.paneId === "string" &&
    isNullableString(session.lastOutputAt) &&
    isNullableString(session.lastEventAt) &&
    isNullableString(session.lastMessage) &&
    isNullableString(session.lastInputAt) &&
    isOptionalNullableString(session.lastRunStartedAt) &&
    (session.lastRunStartedAtVerified == null ||
      typeof session.lastRunStartedAtVerified === "boolean") &&
    isOptionalNullableString(session.lastRunStartedRunId) &&
    isOptionalNullableString(session.manualSortAt) &&
    isOptionalNullableString(session.agentSessionId) &&
    (session.agentSessionSource == null ||
      session.agentSessionSource === "hook" ||
      session.agentSessionSource === "lsof" ||
      session.agentSessionSource === "history") &&
    (session.agentSessionConfidence == null ||
      session.agentSessionConfidence === "high" ||
      session.agentSessionConfidence === "medium" ||
      session.agentSessionConfidence === "low") &&
    isOptionalNullableString(session.agentSessionObservedAt) &&
    isNullableString(session.customTitle) &&
    isLifecycle(session.lifecycle) &&
    (session.completionCursor == null || isPersistedCompletionCursor(session.completionCursor)) &&
    isPersistedAgentIdentity(session.lastAgent) &&
    typeof session.stateReason === "string" &&
    isOptionalNullableString(session.repoRoot)
  );
};

// Restored sessions carry a run start only when it was verified against the
// run that produced it; anything else would revive a stale timestamp.
const sanitizeRunStart = (session: PersistedSession): PersistedSession => {
  const verified =
    session.lastRunStartedAtVerified === true &&
    session.lastRunStartedAt != null &&
    session.lastRunStartedRunId != null;
  return {
    ...session,
    lastRunStartedAt: verified ? (session.lastRunStartedAt ?? null) : null,
    lastRunStartedAtVerified: verified,
    lastRunStartedRunId: verified ? (session.lastRunStartedRunId ?? null) : null,
  };
};

export const buildPersistedSessions = (
  sessions: SessionDetail[],
  {
    runtimeStateByPaneId,
    retainedSessions,
  }: {
    runtimeStateByPaneId: ReadonlyMap<string, PersistedSessionRuntimeState>;
    retainedSessions: ReadonlyMap<string, PersistedSession>;
  },
): PersistedSessionMap => {
  const output: PersistedSessionMap = new Map();
  retainedSessions.forEach((session, paneId) => {
    output.set(paneId, {
      ...sanitizeRunStart(session),
      manualSortAt: session.manualSortAt ?? null,
    });
  });
  sessions.forEach((session) => {
    const runtimeState = runtimeStateByPaneId.get(session.paneId);
    if (runtimeState == null) {
      throw new Error(`missing persisted runtime state for pane ${session.paneId}`);
    }
    output.set(session.paneId, {
      paneId: session.paneId,
      lastOutputAt: session.lastOutputAt,
      lastEventAt: session.lastEventAt,
      lastMessage: session.lastMessage,
      lastInputAt: session.lastInputAt,
      lastRunStartedAt: runtimeState.lastRunStartedRunId != null ? session.lastRunStartedAt : null,
      lastRunStartedAtVerified:
        session.lastRunStartedAt != null && runtimeState.lastRunStartedRunId != null,
      lastRunStartedRunId: runtimeState.lastRunStartedRunId,
      manualSortAt: session.manualSortAt,
      agentSessionId: session.agentSessionId ?? null,
      agentSessionSource: session.agentSessionSource ?? null,
      agentSessionConfidence: session.agentSessionConfidence ?? null,
      agentSessionObservedAt: session.agentSessionObservedAt ?? null,
      customTitle: session.customTitle ?? null,
      lifecycle: runtimeState.lifecycle,
      completionCursor: runtimeState.completionCursor,
      lastAgent: runtimeState.lastAgent,
      stateReason: session.stateReason,
      repoRoot: session.repoRoot ?? null,
    });
  });
  return output;
};

// Session rows hold flat values plus the flat completion cursor.
const isSameRecord = (left: object, right: object): boolean => {
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)]);
  return [...keys].every((key) => {
    const leftValue = leftRecord[key];
    const rightValue = rightRecord[key];
    if (leftValue === rightValue) return true;
    if (
      leftValue != null &&
      rightValue != null &&
      typeof leftValue === "object" &&
      typeof rightValue === "object"
    ) {
      return isSameRecord(leftValue, rightValue);
    }
    return false;
  });
};

const SCHEMA_VERSION = 1;

const SCHEMA_V1 = `
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
CREATE TABLE sessions (
  pane_id TEXT PRIMARY KEY,
  data TEXT NOT NULL
) STRICT;
CREATE TABLE repo_notes (
  id TEXT PRIMARY KEY,
  repo_root TEXT NOT NULL,
  title TEXT,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE timeline_events (
  id TEXT PRIMARY KEY,
  pane_id TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT NOT NULL,
  repo_root TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  source TEXT NOT NULL
) STRICT;
CREATE INDEX timeline_events_pane_started ON timeline_events (pane_id, started_at);
CREATE INDEX timeline_events_ended ON timeline_events (ended_at);
CREATE TABLE activity_intervals (
  id TEXT PRIMARY KEY,
  pane_id TEXT NOT NULL,
  repo_root TEXT,
  run_id TEXT,
  verified INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT
) STRICT;
CREATE INDEX activity_intervals_ended ON activity_intervals (ended_at);
CREATE INDEX activity_intervals_pane_run ON activity_intervals (pane_id, run_id);
CREATE TABLE completed_runs (
  epoch TEXT NOT NULL,
  run_seq INTEGER NOT NULL,
  repo_root TEXT,
  completed_at TEXT NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (epoch, run_seq)
) STRICT;
CREATE INDEX completed_runs_completed_at ON completed_runs (completed_at);
CREATE TABLE coverage_gaps (
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  PRIMARY KEY (started_at, ended_at)
) STRICT;
`;

const META_TRACKING_STARTED_AT = "tracking_started_at";
const META_SAVED_AT = "saved_at";

type Row = Record<string, SQLInputValue>;

const asString = (value: SQLInputValue | undefined) => (typeof value === "string" ? value : null);

const asRequiredString = (value: SQLInputValue | undefined) => asString(value) ?? "";

// SQLite creates the -wal and -shm files with the database file's mode, so
// owner-only access on the database file carries over to them.
const prepareDatabaseFile = (dbPath: string) => {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  fs.closeSync(fs.openSync(dbPath, "a", 0o600));
  [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].forEach((filePath) => {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  });
};

const readUserVersion = (db: DatabaseSync, dbPath: string): number => {
  try {
    const row = db.prepare("PRAGMA user_version").get() as Row | undefined;
    return Number(row?.user_version ?? 0);
  } catch (error) {
    throw new Error(`persisted state is corrupt: ${dbPath}`, { cause: error });
  }
};

const runInTransaction = (db: DatabaseSync, run: () => void) => {
  db.exec("BEGIN IMMEDIATE");
  try {
    run();
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // A failed COMMIT may already have rolled the transaction back.
    }
    throw error;
  }
};

export type RepositoryActivityChanges = {
  trackingStartedAt: string;
  intervals: ChangeSet<ActivityInterval>;
  completedRuns: ChangeSet<CompletedRun>;
  gaps: ChangeSet<CoverageGap>;
};

export type StateWriteInput = {
  savedAt: string;
  sessions: ReadonlyMap<string, PersistedSession>;
  repoNotes: ChangeSet<RepoNote>;
  timeline: ChangeSet<TimelineEvent>;
  repositoryActivity: RepositoryActivityChanges;
};

export type StateDatabase = {
  restored: RestoredPersistedState;
  /**
   * Writes the pending changes in one transaction and clears them only after
   * COMMIT succeeds, so a failed write is retried by the next call.
   */
  write: (input: StateWriteInput, options?: { durable?: boolean }) => void;
  /** Checkpoints the WAL into the database file and closes the connection. */
  close: () => void;
};

const loadState = (db: DatabaseSync, dbPath: string) => {
  const sessions: PersistedSessionMap = new Map();
  const storedSessions = new Map<string, PersistedSession>();
  (db.prepare("SELECT pane_id, data FROM sessions").all() as Row[]).forEach((row) => {
    const paneId = asRequiredString(row.pane_id);
    let session: unknown;
    try {
      session = JSON.parse(asRequiredString(row.data));
    } catch (error) {
      throw new Error(`persisted state is corrupt: invalid session ${paneId} in ${dbPath}`, {
        cause: error,
      });
    }
    if (!isPersistedSession(session) || session.paneId !== paneId) {
      throw new Error(`persisted state is corrupt: invalid session ${paneId} in ${dbPath}`);
    }
    storedSessions.set(paneId, session);
    sessions.set(paneId, sanitizeRunStart(session));
  });

  const timeline: PersistedTimelineMap = new Map();
  (
    db
      .prepare(
        "SELECT id, pane_id, state, reason, repo_root, started_at, ended_at, source FROM timeline_events ORDER BY pane_id, started_at",
      )
      .all() as Row[]
  ).forEach((row) => {
    const paneId = asRequiredString(row.pane_id);
    const events = timeline.get(paneId) ?? [];
    events.push({
      id: asRequiredString(row.id),
      paneId,
      state: asRequiredString(row.state) as TimelineEvent["state"],
      reason: asRequiredString(row.reason),
      repoRoot: asString(row.repo_root),
      startedAt: asRequiredString(row.started_at),
      endedAt: asString(row.ended_at),
      source: asRequiredString(row.source) as TimelineEvent["source"],
    });
    timeline.set(paneId, events);
  });

  const repoNotes: PersistedRepoNotesMap = new Map();
  (
    db
      .prepare("SELECT id, repo_root, title, body, created_at, updated_at FROM repo_notes")
      .all() as Row[]
  ).forEach((row) => {
    const repoRoot = asRequiredString(row.repo_root);
    const notes = repoNotes.get(repoRoot) ?? [];
    notes.push({
      id: asRequiredString(row.id),
      repoRoot,
      title: asString(row.title),
      body: asRequiredString(row.body),
      createdAt: asRequiredString(row.created_at),
      updatedAt: asRequiredString(row.updated_at),
    });
    repoNotes.set(repoRoot, notes);
  });

  const meta = new Map(
    (db.prepare("SELECT key, value FROM meta").all() as Row[]).map((row) => [
      asRequiredString(row.key),
      asRequiredString(row.value),
    ]),
  );
  const trackingStartedAt = meta.get(META_TRACKING_STARTED_AT);
  const repositoryActivity: PersistedRepositoryActivity | null =
    trackingStartedAt == null
      ? null
      : {
          trackingStartedAt,
          savedAt: meta.get(META_SAVED_AT) ?? null,
          intervals: (
            db
              .prepare(
                "SELECT id, pane_id, repo_root, run_id, started_at, ended_at FROM activity_intervals ORDER BY started_at",
              )
              .all() as Row[]
          ).map((row) => ({
            id: asRequiredString(row.id),
            paneId: asRequiredString(row.pane_id),
            repoRoot: asString(row.repo_root),
            runId: asString(row.run_id),
            verified: true,
            startedAt: asRequiredString(row.started_at),
            endedAt: asString(row.ended_at),
          })),
          completedRuns: (
            db
              .prepare(
                "SELECT epoch, run_seq, repo_root, completed_at, source FROM completed_runs ORDER BY completed_at",
              )
              .all() as Row[]
          ).map((row) => ({
            epoch: asRequiredString(row.epoch),
            runSeq: Number(row.run_seq),
            repoRoot: asString(row.repo_root),
            completedAt: asRequiredString(row.completed_at),
            source: asRequiredString(row.source) as CompletedRun["source"],
          })),
          gaps: (
            db
              .prepare("SELECT started_at, ended_at FROM coverage_gaps ORDER BY started_at")
              .all() as Row[]
          ).map((row) => ({
            startedAt: asRequiredString(row.started_at),
            endedAt: asRequiredString(row.ended_at),
          })),
        };

  return {
    restored: { sessions, timeline, repoNotes, repositoryActivity },
    storedSessions,
  };
};

export const openStateDatabase = (dbPath: string): StateDatabase => {
  const inMemory = dbPath === ":memory:";
  if (!inMemory) {
    prepareDatabaseFile(dbPath);
  }
  const db = new DatabaseSync(dbPath);
  try {
    // The first statement reads the header, so a corrupt file fails here.
    const userVersion = readUserVersion(db, dbPath);
    if (userVersion !== 0 && userVersion !== SCHEMA_VERSION) {
      throw new Error(
        `persisted state has unsupported schema version ${String(userVersion)}: ${dbPath}`,
      );
    }
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    // The API is synchronous and blocks the event loop while it waits.
    db.exec("PRAGMA busy_timeout = 500");
    if (userVersion === 0) {
      runInTransaction(db, () => {
        db.exec(SCHEMA_V1);
        db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run(
          META_TRACKING_STARTED_AT,
          new Date().toISOString(),
        );
        db.exec(`PRAGMA user_version = ${String(SCHEMA_VERSION)}`);
      });
    }
    return createStateDatabase(db, loadState(db, dbPath));
  } catch (error) {
    db.close();
    throw error;
  }
};

const createStateDatabase = (
  db: DatabaseSync,
  { restored, storedSessions }: ReturnType<typeof loadState>,
): StateDatabase => {
  const statements = {
    upsertMeta: db.prepare(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE value IS NOT excluded.value",
    ),
    upsertSession: db.prepare(
      "INSERT INTO sessions (pane_id, data) VALUES (?, ?) ON CONFLICT (pane_id) DO UPDATE SET data = excluded.data",
    ),
    deleteSession: db.prepare("DELETE FROM sessions WHERE pane_id = ?"),
    upsertRepoNote: db.prepare(
      "INSERT INTO repo_notes (id, repo_root, title, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET repo_root = excluded.repo_root, title = excluded.title, body = excluded.body, created_at = excluded.created_at, updated_at = excluded.updated_at",
    ),
    deleteRepoNote: db.prepare("DELETE FROM repo_notes WHERE id = ?"),
    upsertTimelineEvent: db.prepare(
      "INSERT INTO timeline_events (id, pane_id, state, reason, repo_root, started_at, ended_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET pane_id = excluded.pane_id, state = excluded.state, reason = excluded.reason, repo_root = excluded.repo_root, started_at = excluded.started_at, ended_at = excluded.ended_at, source = excluded.source",
    ),
    deleteTimelineEvent: db.prepare("DELETE FROM timeline_events WHERE id = ?"),
    upsertInterval: db.prepare(
      "INSERT INTO activity_intervals (id, pane_id, repo_root, run_id, verified, started_at, ended_at) VALUES (?, ?, ?, ?, 1, ?, ?) ON CONFLICT (id) DO UPDATE SET pane_id = excluded.pane_id, repo_root = excluded.repo_root, run_id = excluded.run_id, started_at = excluded.started_at, ended_at = excluded.ended_at",
    ),
    deleteInterval: db.prepare("DELETE FROM activity_intervals WHERE id = ?"),
    upsertCompletedRun: db.prepare(
      "INSERT INTO completed_runs (epoch, run_seq, repo_root, completed_at, source) VALUES (?, ?, ?, ?, ?) ON CONFLICT (epoch, run_seq) DO UPDATE SET repo_root = excluded.repo_root, completed_at = excluded.completed_at, source = excluded.source",
    ),
    deleteCompletedRun: db.prepare("DELETE FROM completed_runs WHERE epoch = ? AND run_seq = ?"),
    insertGap: db.prepare(
      "INSERT INTO coverage_gaps (started_at, ended_at) VALUES (?, ?) ON CONFLICT DO NOTHING",
    ),
    deleteGap: db.prepare("DELETE FROM coverage_gaps WHERE started_at = ? AND ended_at = ?"),
  };

  const write: StateDatabase["write"] = (input, { durable = false } = {}) => {
    const changedSessions = [...input.sessions].filter(([paneId, session]) => {
      const stored = storedSessions.get(paneId);
      return stored == null || !isSameRecord(stored, session);
    });
    const removedPaneIds = [...storedSessions.keys()].filter(
      (paneId) => !input.sessions.has(paneId),
    );
    const { repoNotes, timeline, repositoryActivity } = input;
    const { intervals, completedRuns, gaps } = repositoryActivity;

    // synchronous cannot change inside a transaction.
    if (durable) db.exec("PRAGMA synchronous = FULL");
    try {
      runInTransaction(db, () => {
        removedPaneIds.forEach((paneId) => statements.deleteSession.run(paneId));
        changedSessions.forEach(([paneId, session]) => {
          statements.upsertSession.run(paneId, JSON.stringify(session));
        });
        repoNotes.deletes.forEach((_note, id) => statements.deleteRepoNote.run(id));
        repoNotes.upserts.forEach((note) => {
          statements.upsertRepoNote.run(
            note.id,
            note.repoRoot,
            note.title ?? null,
            note.body,
            note.createdAt,
            note.updatedAt,
          );
        });
        timeline.deletes.forEach((_event, id) => statements.deleteTimelineEvent.run(id));
        timeline.upserts.forEach((event) => {
          statements.upsertTimelineEvent.run(
            event.id,
            event.paneId,
            event.state,
            event.reason,
            event.repoRoot,
            event.startedAt,
            event.endedAt,
            event.source,
          );
        });
        intervals.deletes.forEach((_interval, id) => statements.deleteInterval.run(id));
        intervals.upserts.forEach((interval) => {
          statements.upsertInterval.run(
            interval.id,
            interval.paneId,
            interval.repoRoot,
            interval.runId,
            interval.startedAt,
            interval.endedAt,
          );
        });
        completedRuns.deletes.forEach((run) => {
          statements.deleteCompletedRun.run(run.epoch, run.runSeq);
        });
        completedRuns.upserts.forEach((run) => {
          statements.upsertCompletedRun.run(
            run.epoch,
            run.runSeq,
            run.repoRoot,
            run.completedAt,
            run.source,
          );
        });
        gaps.deletes.forEach((gap) => statements.deleteGap.run(gap.startedAt, gap.endedAt));
        gaps.upserts.forEach((gap) => statements.insertGap.run(gap.startedAt, gap.endedAt));
        statements.upsertMeta.run(META_TRACKING_STARTED_AT, repositoryActivity.trackingStartedAt);
        statements.upsertMeta.run(META_SAVED_AT, input.savedAt);
      });
    } finally {
      if (durable) db.exec("PRAGMA synchronous = NORMAL");
    }

    removedPaneIds.forEach((paneId) => storedSessions.delete(paneId));
    changedSessions.forEach(([paneId, session]) => storedSessions.set(paneId, session));
    [repoNotes, timeline, intervals, completedRuns, gaps].forEach((changes) => changes.clear());
  };

  const close = () => {
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
  };

  return { restored, write, close };
};
