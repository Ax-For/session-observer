const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ObserverCore = require("../shared/observer-core");
const { statFile } = require("../server/source-files");

function freshRoutes() {
  const modulePath = require.resolve("../server/routes");
  delete require.cache[modulePath];
  return require("../server/routes");
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "session-observer-routes-"));
}

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
}

function minimalSummary(overrides = {}) {
  return {
    health: { eventsTotal: 0, sessionsTotal: 0, platformCount: 0, modelCount: 0, ...overrides.health },
    tokens: {
      windows: { day: { total: 0, platforms: [] }, week: { total: 0, platforms: [] } },
      ...overrides.tokens,
    },
    sessions: { groups: overrides.sessions || [], byCwd: {} },
    meta: { models: [], types: [], platforms: [], ...overrides.meta },
    cache: { scannedFiles: 0, reusedFiles: 0, cachedFiles: 0, ...overrides.cache },
    charts: {},
    tools: {},
    workspaces: {},
    traces: {},
  };
}

test("queryObservability uses summary store without building the full index", () => {
  const routes = freshRoutes();
  let summaryCalls = 0;
  let indexCalls = 0;
  const records = [];
  const summary = minimalSummary({ health: { eventsTotal: 12, sessionsTotal: 3 } });

  routes.init({
    parsers: {},
    applyEventSessionMetaCore: () => {},
    mergeSessionMetaRecordsCore: (base, incoming) => ({ ...base, ...incoming }),
    indexManager: {
      ensureIndexReady: () => {
        indexCalls += 1;
        return { events: [], currentAggregateKey: "legacy" };
      },
      signatureHash: (value) => String(value).slice(0, 12),
      trimHeapNow: () => {},
    },
    summaryStore: {
      getSummary: () => {
        summaryCalls += 1;
        return summary;
      },
      invalidate: () => {},
    },
    sourceFileRecordsProvider: () => records,
  });

  const payload = routes.queryObservability();

  assert.equal(indexCalls, 0);
  assert.equal(summaryCalls, 1);
  assert.equal(payload.summary, summary);
  assert.equal(payload.index.mode, "on-demand");
  const live = routes.queryObservability("live");
  assert.equal(live.view, "live");
  assert.equal(live.summary.health, summary.health);
  assert.equal(live.summary.sessions.byCwd, undefined);
  assert.equal(routes.queryObservability("history").summary.sessions, undefined);
  assert.equal(routes.queryObservability("tokens").summary.charts.dailySessions, undefined);
});

test("recalculateObservability forces a full summary rebuild", () => {
  const routes = freshRoutes();
  const records = [];
  const summary = minimalSummary({
    health: { eventsTotal: 18, sessionsTotal: 4 },
    cache: { scannedFiles: 7, reusedFiles: 0, cachedFiles: 7 },
  });
  let rebuildInput = null;

  routes.init({
    parsers: {},
    applyEventSessionMetaCore: () => {},
    mergeSessionMetaRecordsCore: (base, incoming) => ({ ...base, ...incoming }),
    indexManager: {
      signatureHash: (value) => String(value).slice(0, 12),
      trimHeapNow: () => {},
    },
    summaryStore: {
      rebuild: (input) => {
        rebuildInput = input;
        return summary;
      },
    },
    sourceFileRecordsProvider: () => records,
  });

  const payload = routes.recalculateObservability();

  assert.deepEqual(rebuildInput.files, records);
  assert.equal(payload.summary, summary);
  assert.equal(payload.recalculation.scannedFiles, 7);
  assert.equal(payload.recalculation.totalFiles, 0);
  assert.match(payload.recalculation.completedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test("queryEvents reads a recent page on demand and uses summary store metadata", () => {
  const routes = freshRoutes();
  const dir = makeTempDir();
  const file = path.join(dir, "events.jsonl");
  writeJsonl(file, [
    {
      timestamp: "2026-06-01T10:00:00.000Z",
      type: "message",
      sessionId: "sess-1",
      content: "first",
    },
    {
      timestamp: "2026-06-01T10:01:00.000Z",
      type: "message",
      sessionId: "sess-1",
      content: "second",
    },
  ]);
  const records = [statFile(file)];
  let indexCalls = 0;
  const grouped = [{ sessionId: "sess-1", count: 2, latest: "2026-06-01T10:01:00.000Z", sourceType: "codex" }];
  const summary = minimalSummary({
    health: { eventsTotal: 2, sessionsTotal: 1 },
    sessions: grouped,
    meta: { platforms: ["codex"], types: ["Agent"], models: [] },
  });

  routes.init({
    parsers: {
      parseCodexLineToEvent: (obj, context) => ({
        time: obj.timestamp,
        sessionId: obj.sessionId,
        model: context.model || "unknown",
        sourceFile: context.sourceFile,
        sourceType: "codex",
        callType: "Agent",
        content: obj.content,
        summary: obj.content,
      }),
    },
    applyEventSessionMetaCore: ObserverCore.applyEventSessionMeta,
    mergeSessionMetaRecordsCore: ObserverCore.mergeSessionMetaRecords,
    eventMatchesModeCore: ObserverCore.eventMatchesMode,
    eventMatchesFiltersCore: ObserverCore.eventMatchesFilters,
    toPositiveIntCore: ObserverCore.toPositiveInt,
    toTimeMsCore: ObserverCore.toTimeMs,
    applySessionTitleOverridesCore: (groups) => groups,
    indexManager: {
      ensureIndexReady: () => {
        indexCalls += 1;
        return { events: [], currentAggregateKey: "legacy" };
      },
      signatureHash: (value) => String(value).slice(0, 12),
    },
    summaryStore: {
      getSummary: () => summary,
      getLastSummary: () => summary,
      invalidate: () => {},
    },
    sourceFileRecordsProvider: () => records,
  });

  const filters = routes.parseRequestFilters(new URLSearchParams("limit=1"));
  const payload = routes.queryEvents(filters);

  assert.equal(indexCalls, 0);
  assert.deepEqual(payload.sessions, grouped);
  assert.equal(payload.events.length, 1);
  assert.equal(payload.events[0].content, "second");
  assert.equal(payload.page.hasMore, true);
});

test("getEventDetail does not fall back to scanning every transcript", () => {
  const routes = freshRoutes();
  let fullFileScans = 0;
  routes.init({
    parsers: {},
    applyEventSessionMetaCore: () => {},
    mergeSessionMetaRecordsCore: (base, incoming) => ({ ...base, ...incoming }),
    indexManager: {
      parseFullFileEvents: () => {
        fullFileScans += 1;
        return [];
      },
    },
    summaryStore: {},
    sourceFileRecordsProvider: () => [{ file: "/tmp/large-session.jsonl" }],
  });

  assert.equal(routes.getEventDetail("missing-event"), null);
  assert.equal(fullFileScans, 0);
});

test("getEventDetail falls back to the cached event position when an id is regenerated", () => {
  const recentEventsReader = require("../server/recent-events-reader");
  const originalLookup = recentEventsReader.lookupEventLocator;
  recentEventsReader.lookupEventLocator = () => ({
    sourceFile: "/tmp/session.jsonl",
    sourceOffset: 10,
    sourceLength: 100,
    lineEventIndex: 1,
  });

  try {
    const routes = freshRoutes();
    routes.init({
      parsers: {},
      applyEventSessionMetaCore: () => {},
      mergeSessionMetaRecordsCore: (base, incoming) => ({ ...base, ...incoming }),
      indexManager: {
        parseEventLineFromIndex: () => [
          { eventId: "regenerated-first", content: "first" },
          { eventId: "regenerated-second", content: "selected" },
        ],
      },
      summaryStore: {},
      sourceFileRecordsProvider: () => [],
    });

    assert.equal(routes.getEventDetail("listed-event").content, "selected");
  } finally {
    recentEventsReader.lookupEventLocator = originalLookup;
  }
});

test("focused detail and analysis reuse session context and read the analysis window only once", () => {
  const routes = freshRoutes();
  const dir = makeTempDir();
  const file = path.join(dir, "events.jsonl");
  writeJsonl(file, [{
    timestamp: "2026-06-01T10:00:00.000Z",
    sessionId: "sess-context",
    content: "detail context",
  }]);
  const records = [statFile(file)];
  const summary = minimalSummary({
    sessions: [{
      sessionId: "sess-context",
      sessionTitle: "Context session",
      cwd: "/tmp/context-project",
      models: ["gpt-context"],
      sourceFiles: [file],
      sourceType: "codex",
    }],
  });

  let parsed = 0;
  routes.init({
    parsers: {
      parseCodexLineToEvent: (obj, context) => {
        parsed++;
        return {
          time: obj.timestamp,
          sessionId: context.sessionId,
          model: context.model,
          cwd: context.cwd,
          sessionTitle: context.sessionTitle,
          sourceFile: context.sourceFile,
          sourceType: "codex",
          callType: "Agent",
          content: obj.content,
          summary: obj.content,
        };
      },
    },
    applyEventSessionMetaCore: ObserverCore.applyEventSessionMeta,
    mergeSessionMetaRecordsCore: ObserverCore.mergeSessionMetaRecords,
    eventMatchesModeCore: ObserverCore.eventMatchesMode,
    eventMatchesFiltersCore: ObserverCore.eventMatchesFilters,
    toPositiveIntCore: ObserverCore.toPositiveInt,
    toTimeMsCore: ObserverCore.toTimeMs,
    applySessionTitleOverridesCore: (groups) => groups,
    indexManager: require("../server/index-manager"),
    summaryStore: {
      getSummary: () => summary,
      getLastSummary: () => summary,
      resolveSessionIdentifier: (id) => id === "alias" ? "sess-context" : id,
      getSourceFilesForSession: () => records,
    },
    sourceFileRecordsProvider: () => records,
  });

  const payload = routes.queryEvents(routes.parseRequestFilters(new URLSearchParams("limit=1")));
  const detail = routes.getEventDetail(payload.events[0].eventId);

  assert.equal(detail.sessionId, "sess-context");
  assert.equal(detail.model, "gpt-context");
  assert.equal(detail.cwd, "/tmp/context-project");
  assert.equal(detail.sessionTitle, "Context session");
  parsed = 0;
  assert.ok(routes.querySessionAnalysis("alias"));
  assert.equal(parsed, 1);
  assert.equal(routes.querySessionAnalysis("missing"), null);
});

test("session annotations and comparisons use compact summaries", () => {
  const routes = freshRoutes();
  const saved = new Map();
  const sessions = [
    { sessionId: "left", count: 10, toolCalls: 2, aggregateToken: { effectiveTotal: 100 }, sourceType: "codex" },
    { sessionId: "right", count: 14, toolCalls: 3, aggregateToken: { effectiveTotal: 80 }, sourceType: "codex" },
  ];
  const summary = minimalSummary({ sessions });
  routes.init({
    parsers: {},
    applyEventSessionMetaCore: () => {},
    mergeSessionMetaRecordsCore: (base, incoming) => ({ ...base, ...incoming }),
    applySessionTitleOverridesCore: (groups) => groups,
    toTimeMsCore: ObserverCore.toTimeMs,
    indexManager: { signatureHash: (value) => value },
    summaryStore: {
      getSummary: () => summary,
      resolveSessionIdentifier: (id) => id,
    },
    annotationStore: {
      get: (id) => saved.get(id) || null,
      list: () => [...saved.values()],
      set: (id, value) => {
        const annotation = { sessionId: id, ...value };
        saved.set(id, annotation);
        return annotation;
      },
    },
    sourceFileRecordsProvider: () => [],
  });
  routes.setSessionAnnotation("left", { outcome: "success" });
  const comparison = routes.querySessionComparison("left", "right");
  assert.equal(comparison.left.annotation.outcome, "success");
  assert.equal(comparison.comparison.delta.events, 4);
  assert.equal(comparison.comparison.delta.tokens, -20);
});
