import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { SessionDetail } from "@vde-monitor/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createRepoNotesStore } from "./repo-notes/store";
import { createRepositoryActivityStore } from "./repository-activity/store";
import {
  type PersistedCompletionCursor,
  type PersistedSession,
  type PersistedSessionRuntimeState,
  type StateDatabase,
  buildPersistedSessions,
  openStateDatabase,
} from "./state-store";
import { createSessionTimelineStore } from "./state-timeline/store";

const DAY_MS = 24 * 60 * 60 * 1000;

const createSessionDetail = (overrides: Partial<SessionDetail> = {}): SessionDetail => ({
  paneId: "pane-1",
  sessionId: "session",
  sessionName: "session",
  windowId: "window-0",
  windowIndex: 0,
  paneIndex: 0,
  paneActive: true,
  currentCommand: null,
  currentPath: "/tmp",
  paneTty: "tty1",
  title: null,
  customTitle: null,
  repoRoot: null,
  agent: "codex",
  state: "RUNNING",
  stateReason: "reason",
  lastMessage: null,
  lastOutputAt: null,
  lastEventAt: null,
  lastInputAt: null,
  lastRunStartedAt: null,
  manualSortAt: null,
  paneDead: false,
  alternateOn: false,
  pipeAttached: false,
  pipeConflict: false,
  startCommand: null,
  panePid: null,
  completion: null,
  ...overrides,
});

const createRuntimeState = (
  overrides: Partial<PersistedSessionRuntimeState> = {},
): PersistedSessionRuntimeState => ({
  lifecycle: "RUNNING",
  completionCursor: null,
  lastAgent: "codex",
  lastRunStartedRunId: null,
  ...overrides,
});

const completionCursor: PersistedCompletionCursor = {
  epoch: "epoch-1",
  paneInstanceKey: "pane-instance-1",
  agent: "codex",
  agentSessionId: "session-1",
  identityConfirmedAt: "2026-07-10T00:00:00.000Z",
  agentPresent: false,
  syntheticCompletionArmed: false,
  consecutiveAbsentObservations: 2,
  runSeq: 3,
  openRunSeq: null,
  completedSeq: 3,
  acknowledgedSeq: 2,
};

const createHarness = (startMs: number) => {
  let nowMs = startMs;
  const now = () => new Date(nowMs);
  return {
    now,
    advance: (ms: number) => {
      nowMs += ms;
    },
    at: () => new Date(nowMs).toISOString(),
    createStores: () => ({
      timeline: createSessionTimelineStore({ now }),
      activity: createRepositoryActivityStore({ now }),
      notes: createRepoNotesStore({ now: () => now().toISOString() }),
    }),
  };
};

type Stores = ReturnType<ReturnType<typeof createHarness>["createStores"]>;

const write = (
  database: StateDatabase,
  stores: Stores,
  savedAt: string,
  sessions: ReadonlyMap<string, PersistedSession> = new Map(),
  options?: { durable?: boolean },
) => {
  database.write(
    {
      savedAt,
      sessions,
      repoNotes: stores.notes.changes,
      timeline: stores.timeline.changes,
      repositoryActivity: {
        trackingStartedAt: stores.activity.getTrackingStartedAt(),
        ...stores.activity.changes,
      },
    },
    options,
  );
};

const restoreStores = (database: StateDatabase, stores: Stores) => {
  stores.timeline.restore(database.restored.timeline);
  stores.activity.restore(database.restored.repositoryActivity);
  stores.notes.restore(database.restored.repoNotes);
};

let tempDir: string;
let dbPath: string;
const openDatabases: StateDatabase[] = [];
const rawConnections: DatabaseSync[] = [];

const open = (target = dbPath) => {
  const database = openStateDatabase(target);
  openDatabases.push(database);
  return database;
};

const openRaw = () => {
  const connection = new DatabaseSync(dbPath);
  rawConnections.push(connection);
  return connection;
};

const closeDatabase = (database: StateDatabase) => {
  openDatabases.splice(openDatabases.indexOf(database), 1);
  database.close();
};

const count = (table: string) =>
  Number((openRaw().prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vde-monitor-state-db-"));
  dbPath = path.join(tempDir, "nested", "state.db");
});

afterEach(() => {
  rawConnections.splice(0).forEach((connection) => connection.close());
  openDatabases.splice(0).forEach((database) => database.close());
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("buildPersistedSessions", () => {
  it("requires explicit canonical runtime state for every saved session", () => {
    expect(() =>
      buildPersistedSessions([createSessionDetail()], {
        runtimeStateByPaneId: new Map(),
        retainedSessions: new Map(),
      }),
    ).toThrow("missing persisted runtime state for pane pane-1");
  });

  it("prefers committed sessions over retained restored sessions", () => {
    const sessions = buildPersistedSessions([createSessionDetail({ stateReason: "live" })], {
      runtimeStateByPaneId: new Map([["pane-1", createRuntimeState()]]),
      retainedSessions: new Map([
        [
          "pane-1",
          {
            ...buildPersistedSessions([createSessionDetail({ stateReason: "stale" })], {
              runtimeStateByPaneId: new Map([["pane-1", createRuntimeState()]]),
              retainedSessions: new Map(),
            }).get("pane-1")!,
          },
        ],
      ]),
    });

    expect(sessions.get("pane-1")?.stateReason).toBe("live");
  });
});

describe("openStateDatabase", () => {
  it("starts an in-memory database empty with tracking started at initialization", () => {
    const database = open(":memory:");

    expect(database.restored.sessions.size).toBe(0);
    expect(database.restored.timeline.size).toBe(0);
    expect(database.restored.repoNotes.size).toBe(0);
    expect(database.restored.repositoryActivity).toMatchObject({
      savedAt: null,
      intervals: [],
      completedRuns: [],
      gaps: [],
    });
  });

  it("restores the same memory state after operations, flush, close, and reopen", () => {
    const harness = createHarness(Date.parse("2026-07-01T00:00:00.000Z"));
    const database = open();
    const stores = harness.createStores();
    restoreStores(database, stores);

    stores.timeline.record({ paneId: "%1", state: "RUNNING", reason: "old", at: harness.at() });
    stores.activity.observePane({
      paneId: "%1",
      running: true,
      repoRoot: "/repo/a",
      runId: "epoch-a:1",
      verified: true,
      at: harness.at(),
    });
    const removedNote = stores.notes.create("/repo/a", { title: "drop", body: "x" });
    harness.advance(60_000);
    stores.timeline.closePane({ paneId: "%1", at: harness.at() });
    stores.activity.closePane("%1", harness.at());
    stores.activity.recordCompletedRun({
      epoch: "epoch-a",
      runSeq: 1,
      repoRoot: "/repo/a",
      source: "hook:stop",
      at: harness.at(),
    });
    write(database, stores, harness.at());

    // Everything above falls out of the 30 day retention window.
    harness.advance(31 * DAY_MS);
    stores.timeline.record({ paneId: "%2", state: "RUNNING", reason: "run", at: harness.at() });
    stores.activity.observePane({
      paneId: "%2",
      running: true,
      repoRoot: "/repo/b",
      runId: "epoch-b:1",
      verified: true,
      at: harness.at(),
    });
    stores.activity.recordCoverageGap({
      startedAt: new Date(harness.now().getTime() - 10_000).toISOString(),
      endedAt: new Date(harness.now().getTime() - 5_000).toISOString(),
    });
    stores.activity.recordCoverageGap({
      startedAt: new Date(harness.now().getTime() - 7_000).toISOString(),
      endedAt: harness.at(),
    });
    harness.advance(30_000);
    stores.timeline.record({ paneId: "%2", state: "WAITING_INPUT", reason: "idle" });
    const keptNote = stores.notes.create("/repo/b", { title: "keep", body: "first" });
    stores.notes.update("/repo/b", keptNote.id, { title: "keep", body: "second" });
    stores.notes.remove("/repo/a", removedNote.id);
    // Restore closes intervals still open at saved_at, so close it to compare.
    stores.activity.closePane("%2", harness.at());
    stores.timeline.pruneExpired();
    const sessions = buildPersistedSessions(
      [createSessionDetail({ paneId: "%2", lastRunStartedAt: "2026-08-01T00:00:00.000Z" })],
      {
        runtimeStateByPaneId: new Map([
          ["%2", createRuntimeState({ completionCursor, lastRunStartedRunId: "epoch-1:3" })],
        ]),
        retainedSessions: new Map(),
      },
    );
    write(database, stores, harness.at(), sessions);
    closeDatabase(database);

    const reopened = open();
    const restoredStores = harness.createStores();
    restoreStores(reopened, restoredStores);

    expect(restoredStores.timeline.serialize()).toEqual(stores.timeline.serialize());
    expect(restoredStores.activity.serialize()).toEqual(stores.activity.serialize());
    expect(restoredStores.notes.serialize()).toEqual(stores.notes.serialize());
    expect(reopened.restored.sessions).toEqual(sessions);
    expect(stores.activity.serialize().gaps).toHaveLength(1);
    expect(stores.notes.serialize()["/repo/b"]?.[0]?.body).toBe("second");
    expect(count("timeline_events")).toBe(2);
    expect(count("activity_intervals")).toBe(1);
    expect(count("completed_runs")).toBe(0);
    expect(count("repo_notes")).toBe(1);
  });

  it("writes only saved_at when nothing changed", () => {
    const harness = createHarness(Date.parse("2026-07-01T00:00:00.000Z"));
    const database = open();
    const stores = harness.createStores();
    restoreStores(database, stores);
    stores.timeline.record({ paneId: "%1", state: "RUNNING", reason: "run", at: harness.at() });
    stores.notes.create("/repo/a", { body: "note" });
    const sessions = buildPersistedSessions([createSessionDetail()], {
      runtimeStateByPaneId: new Map([["pane-1", createRuntimeState()]]),
      retainedSessions: new Map(),
    });
    write(database, stores, harness.at(), sessions);

    const raw = openRaw();
    raw.exec("CREATE TABLE audit (entry TEXT NOT NULL)");
    [
      "meta",
      "sessions",
      "repo_notes",
      "timeline_events",
      "activity_intervals",
      "completed_runs",
      "coverage_gaps",
    ].forEach((table) => {
      ["INSERT", "UPDATE", "DELETE"].forEach((operation) => {
        const row = operation === "DELETE" ? "OLD" : "NEW";
        const detail = table === "meta" ? `|| ':' || ${row}.key` : "";
        raw.exec(
          `CREATE TRIGGER audit_${table}_${operation} AFTER ${operation} ON ${table} BEGIN INSERT INTO audit (entry) VALUES ('${table}:${operation}' ${detail}); END`,
        );
      });
    });

    harness.advance(30_000);
    write(database, stores, harness.at(), sessions);

    expect(raw.prepare("SELECT entry FROM audit").all()).toEqual([
      { entry: "meta:UPDATE:saved_at" },
    ]);
  });

  it("deletes rows for removed sessions, notes, and pruned history", () => {
    const harness = createHarness(Date.parse("2026-07-01T00:00:00.000Z"));
    const database = open();
    const stores = harness.createStores();
    restoreStores(database, stores);
    stores.timeline.record({ paneId: "%1", state: "RUNNING", reason: "run", at: harness.at() });
    stores.timeline.closePane({ paneId: "%1", at: harness.at() });
    const note = stores.notes.create("/repo/a", { body: "note" });
    const sessions = buildPersistedSessions([createSessionDetail()], {
      runtimeStateByPaneId: new Map([["pane-1", createRuntimeState()]]),
      retainedSessions: new Map(),
    });
    write(database, stores, harness.at(), sessions);
    expect([count("sessions"), count("repo_notes"), count("timeline_events")]).toEqual([1, 1, 1]);

    stores.notes.remove("/repo/a", note.id);
    harness.advance(31 * DAY_MS);
    stores.timeline.pruneExpired();
    write(database, stores, harness.at(), new Map());

    expect([count("sessions"), count("repo_notes"), count("timeline_events")]).toEqual([0, 0, 0]);
  });

  it("keeps changes pending after a failed write and resends them on the next write", () => {
    const harness = createHarness(Date.parse("2026-07-01T00:00:00.000Z"));
    const database = open();
    const stores = harness.createStores();
    restoreStores(database, stores);
    write(database, stores, harness.at());
    const raw = openRaw();
    raw.exec(
      "CREATE TRIGGER block_timeline BEFORE INSERT ON timeline_events BEGIN SELECT RAISE(ABORT, 'blocked'); END",
    );
    stores.timeline.record({ paneId: "%1", state: "RUNNING", reason: "run", at: harness.at() });
    const sessions = buildPersistedSessions([createSessionDetail()], {
      runtimeStateByPaneId: new Map([["pane-1", createRuntimeState()]]),
      retainedSessions: new Map(),
    });

    expect(() => write(database, stores, harness.at(), sessions, { durable: true })).toThrow(
      "blocked",
    );
    expect(stores.timeline.changes.upserts.size).toBe(1);
    expect([count("sessions"), count("timeline_events")]).toEqual([0, 0]);

    raw.exec("DROP TRIGGER block_timeline");
    write(database, stores, harness.at(), sessions, { durable: true });

    expect(stores.timeline.changes.upserts.size).toBe(0);
    expect([count("sessions"), count("timeline_events")]).toEqual([1, 1]);
  });

  it("persists restore normalization once so stored history matches memory", () => {
    const harness = createHarness(Date.parse("2026-07-01T00:10:00.000Z"));
    const seeded = open();
    closeDatabase(seeded);
    const raw = openRaw();
    raw.exec(`
      INSERT INTO timeline_events VALUES
        ('%1:1:1', '%1', 'RUNNING', 'run', NULL, '2026-07-01T00:00:00.000Z', '2026-07-01T00:01:00.000Z', 'poll'),
        ('%1:2:2', '%1', 'RUNNING', 'run', NULL, '2026-07-01T00:01:00.000Z', NULL, 'poll');
      INSERT INTO activity_intervals VALUES
        ('%1:1:1', '%1', '/repo/a', 'epoch-a:1', 1, '2026-07-01T00:00:00.000Z', NULL);
      INSERT INTO meta VALUES ('saved_at', '2026-07-01T00:05:00.000Z');
    `);

    const database = open();
    const stores = harness.createStores();
    restoreStores(database, stores);
    write(database, stores, harness.at());

    expect(raw.prepare("SELECT id, ended_at FROM timeline_events").all()).toEqual([
      { id: "%1:1:1", ended_at: null },
    ]);
    expect(raw.prepare("SELECT ended_at FROM activity_intervals").all()).toEqual([
      { ended_at: "2026-07-01T00:05:00.000Z" },
    ]);
    expect(raw.prepare("SELECT started_at, ended_at FROM coverage_gaps").all()).toEqual([
      { started_at: "2026-07-01T00:05:00.000Z", ended_at: "2026-07-01T00:10:00.000Z" },
    ]);
  });

  it("drops an unverified run timestamp from a restored session", () => {
    const seeded = open();
    closeDatabase(seeded);
    const session = buildPersistedSessions([createSessionDetail()], {
      runtimeStateByPaneId: new Map([["pane-1", createRuntimeState()]]),
      retainedSessions: new Map(),
    }).get("pane-1")!;
    openRaw()
      .prepare("INSERT INTO sessions (pane_id, data) VALUES (?, ?)")
      .run(
        "pane-1",
        JSON.stringify({
          ...session,
          lastRunStartedAt: "2026-07-14T00:00:00.000Z",
          lastRunStartedAtVerified: false,
        }),
      );

    const restored = open().restored.sessions.get("pane-1");

    expect(restored?.lastRunStartedAt).toBeNull();
    expect(restored?.lastRunStartedRunId).toBeNull();
  });

  it("creates the database, WAL, and shared-memory files owner-only", () => {
    const harness = createHarness(Date.parse("2026-07-01T00:00:00.000Z"));
    const database = open();
    const stores = harness.createStores();
    restoreStores(database, stores);
    stores.notes.create("/repo/a", { body: "note" });
    write(database, stores, harness.at());

    expect(fs.statSync(path.dirname(dbPath)).mode & 0o777).toBe(0o700);
    [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].forEach((filePath) => {
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    });
  });

  it("restricts an existing database file to its owner", () => {
    closeDatabase(open());
    fs.chmodSync(dbPath, 0o644);

    open();

    expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
  });

  it("fails fast on a corrupt database file", () => {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(dbPath, Buffer.alloc(8192, "not a sqlite database"));

    expect(() => open()).toThrow(`persisted state is corrupt: ${dbPath}`);
  });

  it("fails fast on an unknown schema version", () => {
    closeDatabase(open());
    openRaw().exec("PRAGMA user_version = 99");

    expect(() => open()).toThrow("unsupported schema version 99");
  });

  it("fails fast on an invalid session row", () => {
    closeDatabase(open());
    openRaw()
      .prepare("INSERT INTO sessions (pane_id, data) VALUES (?, ?)")
      .run("pane-1", JSON.stringify({ paneId: "pane-1" }));

    expect(() => open()).toThrow("persisted state is corrupt: invalid session pane-1");
  });

  it("checkpoints the WAL into the database file on close", () => {
    const harness = createHarness(Date.parse("2026-07-01T00:00:00.000Z"));
    const database = open();
    const stores = harness.createStores();
    restoreStores(database, stores);
    // A second connection keeps SQLite from deleting the WAL on close.
    const reader = openRaw();
    reader.prepare("SELECT count(*) FROM meta").get();
    stores.notes.create("/repo/a", { body: "note" });
    write(database, stores, harness.at());
    expect(fs.statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);

    closeDatabase(database);

    expect(fs.statSync(`${dbPath}-wal`).size).toBe(0);
    expect(reader.prepare("SELECT count(*) AS n FROM repo_notes").get()).toEqual({ n: 1 });
  });
});
