#!/usr/bin/env node
/**
 * Lightweight dashboard/session summary cache.
 *
 * The store caches per-file aggregate summaries by stat signature. It keeps
 * sessions, buckets, and counters, but never retains raw event arrays.
 */
const fs = require("fs");
const path = require("path");
const ObserverCore = require("../shared/observer-core");
const SessionInsights = require("../shared/session-insights");
const tokenPricing = require("../shared/token-pricing");
const config = require("./config");
const fsScanner = require("./fs-scanner");
const { compactLargeJsonlLine } = require("./jsonl-compact");
const { readCompactJsonRecord } = require("./compact-json-record");
const { isDshCompressed } = require("./zstd-frames");
const { makeTruncatedLineEvent } = require("./recent-events-reader");
const { localDay } = require("./performance-score");

const SUMMARY_CACHE_VERSION = 17;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_SESSION_MESSAGE_LENGTH = 320;
const MAX_SESSION_TOOLS = 24;
const MAX_SESSION_FILES = 16;
const MAX_MODEL_TRANSITIONS = 16;
const LOW_SIGNAL_TOPIC_PATTERN = /^(?:好|好的|可以|可以了|继续|继续吧|收到|明白|没问题|行|ok|okay|done|提交(?:并)?推送|推送更新|提交更新)[。.!！,，\s]*$/i;
const INTERNAL_MESSAGE_PREFIXES = [
  "[text omitted for summary",
  "large user content omitted from event stream",
  "the user interrupted the previous turn on purpose",
  "this session is being continued from a previous",
  "you are chatgpt",
  "you are codex",
  "# agents.md",
  "## memory writing agent",
  "<environment_context>",
  "<turn_aborted>",
  "<permissions instructions>",
  "<app-context>",
  "<skills_instructions>",
];

function emptyUsage() {
  return {
    input: 0,
    inputTotal: 0,
    output: 0,
    total: 0,
    cachedInput: 0,
    cacheReadInput: 0,
    cacheCreationInput: 0,
    reasoningOutput: 0,
    effectiveTotal: 0,
  };
}

function emptyCost() {
  return {
    estimatedUsd: 0,
    knownTokenTotal: 0,
  };
}

function addCostEstimate(target, estimate) {
  if (!target || !estimate?.known) return;
  target.estimatedUsd += Number(estimate.estimatedUsd) || 0;
  target.knownTokenTotal += Number(estimate.knownTokenTotal) || 0;
}

function mergeCost(target, source) {
  if (!target || !source) return;
  target.estimatedUsd += Number(source.estimatedUsd) || 0;
  target.knownTokenTotal += Number(source.knownTokenTotal) || 0;
}

function addModelCost(map, model, estimate) {
  if (!map || !estimate?.known) return;
  const modelKey = model || "unknown";
  const row = map.get(modelKey) || { model: modelKey, estimatedUsd: 0, knownTokenTotal: 0 };
  row.estimatedUsd += Number(estimate.estimatedUsd) || 0;
  row.knownTokenTotal += Number(estimate.knownTokenTotal) || 0;
  row.pricingSources = [...new Set([...(row.pricingSources || []), ...(estimate.pricingSources || []), estimate.pricingSource].filter(Boolean))];
  row.tierSources = [...new Set([...(row.tierSources || []), ...(estimate.tierSources || []), estimate.tierSource].filter(Boolean))];
  row.references = [...new Set([...(row.references || []), ...(estimate.references || []), estimate.reference].filter(Boolean))].slice(0, 20);
  map.set(modelKey, row);
}

function mergeModelCosts(target, source) {
  for (const [model, row] of source || []) {
    addModelCost(target, model, {
      ...row,
      known: true,
      estimatedUsd: row?.estimatedUsd,
      knownTokenTotal: row?.knownTokenTotal,
    });
  }
}

function addMapValue(map, key, amount) {
  const normalizedKey = key || "unknown";
  map.set(normalizedKey, (map.get(normalizedKey) || 0) + amount);
}

function sortedValueEntries(map, valueKey = "total") {
  return [...(map || new Map()).entries()]
    .map(([key, value]) => ({ key, [valueKey]: value }))
    .sort((left, right) => {
      if (right[valueKey] !== left[valueKey]) return right[valueKey] - left[valueKey];
      return String(left.key).localeCompare(String(right.key), "zh-CN");
    });
}

function formatDayLabel(ms) {
  const date = new Date(ms);
  return `${String(date.getMonth() + 1).padStart(2, "0")}/${String(date.getDate()).padStart(2, "0")}`;
}

function formatHourLabel(ms) {
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, "0")}:00`;
}

function startOfLocalDayMs(ms) {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function startOfLocalWeekMs(ms) {
  const dayMs = startOfLocalDayMs(ms);
  const weekday = new Date(dayMs).getDay();
  const offset = weekday === 0 ? 6 : weekday - 1;
  return dayMs - offset * DAY_MS;
}

function startOfHourMs(ms) {
  const date = new Date(ms);
  date.setMinutes(0, 0, 0);
  return date.getTime();
}

function dayKeyFromMs(ms) {
  return String(startOfLocalDayMs(ms));
}

function hourKeyFromMs(ms) {
  return String(startOfHourMs(ms));
}

function createSessionSummary(sessionId, sourceType) {
  return {
    sessionId,
    sessionTitle: "",
    fallbackTitle: "",
    cwd: "",
    latestToken: null,
    latestTokenTime: "",
    aggregateToken: null,
    ...emptyCost(),
    models: new Set(),
    count: 0,
    startedAt: "",
    latest: "",
    prompt: 0,
    agent: 0,
    tool: 0,
    toolCalls: 0,
    toolResults: 0,
    firstUserMessage: "",
    firstUserMessageTime: "",
    latestUserMessage: "",
    latestUserMessageTime: "",
    currentTopic: "",
    currentTopicTime: "",
    latestAgentMessage: "",
    latestAgentMessageTime: "",
    toolNames: new Map(),
    editedFiles: new Set(),
    toolErrors: 0,
    compactions: 0,
    modelTimeline: [],
    lastModel: "",
    sourceType: sourceType || "unknown",
    sourceFiles: new Set(),
  };
}

function compactSessionMessage(event, limit = MAX_SESSION_MESSAGE_LENGTH) {
  let text = String(event?.content || event?.summary || "").trim();
  const requestBlock = text.match(/(?:^|\n)#{1,3}\s*My request for Codex:\s*([\s\S]*)$/i);
  if (requestBlock?.[1]) text = requestBlock[1];
  const normalizedPrefix = text.trim().toLowerCase();
  if (INTERNAL_MESSAGE_PREFIXES.some((prefix) => normalizedPrefix.startsWith(prefix))) return "";
  if (/^\/\S.*\b(?:zsh|bash|fish)\b\s+\d{4}-\d{2}-\d{2}\b/i.test(text)) return "";
  text = text
    .replace(/<environment_context>[\s\S]*?(?:<\/environment_context>|$)/gi, " ")
    .replace(/<image\b[^>]*>[\s\S]*?<\/image>/gi, " ")
    .replace(/#\s*Files mentioned by the user:[\s\S]*?(?=#\s*My request for Codex:|$)/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (
    !text
    || INTERNAL_MESSAGE_PREFIXES.some((prefix) => text.toLowerCase().startsWith(prefix))
  ) return "";
  return ObserverCore.clip(text, limit);
}

function isUsefulTopicMessage(value) {
  const text = String(value || "").trim();
  return text.length >= 8 && !LOW_SIGNAL_TOPIC_PATTERN.test(text);
}

function topicTitleFromMessage(value) {
  let text = String(value || "").trim().replace(/\s+/g, " ");
  text = text
    .replace(/^(?:现在)?(?:还有?|有)(?:一个)?问题[是：:,，\s]*/i, "")
    .replace(/^(?:我希望(?:你)?(?:可以)?|请(?:你)?|麻烦(?:你)?|你来)[，,\s]*/i, "")
    .trim();
  const numberedClauses = text
    .split(/[，,；;]\s*(?=\d+(?:是|[、.]))/)
    .map((clause) => clause.replace(/^\d+(?:是|[、.])\s*/, "").trim())
    .filter(Boolean);
  if (numberedClauses.length > 1) {
    const compacted = numberedClauses.slice(0, 3).map((clause) => clause
      .replace(/具体的?\s*ui\s*设计.*$/i, "")
      .replace(/可以参考.*$/i, "")
      .replace(/显示的会话名称不太准确/i, "优化会话名称准确性")
      .replace(/会话详情.*?(?:希望(?:可以)?|需要)有聊天窗口.*$/i, "会话详情增加聊天窗口")
      .replace(/(.{2,18})不太准确$/i, "优化$1准确性")
      .replace(/^(?:我希望(?:你)?(?:可以)?|请(?:你)?|麻烦(?:你)?|你来)[，,\s]*/i, "")
      .trim())
      .filter(Boolean);
    if (compacted.length > 1) return ObserverCore.clip(compacted.join(" · "), 52);
  }
  return ObserverCore.clip(text, 52);
}

function titleSignalTokens(value) {
  const text = String(value || "").toLowerCase();
  const tokens = new Set(text.match(/[a-z0-9][a-z0-9._+-]{2,}/g) || []);
  for (const chunk of text.match(/[\u3400-\u9fff]{2,}/g) || []) {
    for (let index = 0; index < chunk.length - 1; index += 1) tokens.add(chunk.slice(index, index + 2));
  }
  return tokens;
}

function titlesShareTopic(title, message) {
  const titleTokens = titleSignalTokens(title);
  const messageTokens = titleSignalTokens(message);
  if (!titleTokens.size || !messageTokens.size) return false;
  let overlap = 0;
  for (const token of titleTokens) if (messageTokens.has(token)) overlap += 1;
  return overlap >= Math.min(2, titleTokens.size);
}

function resolveSessionDisplayTitle(session, meta) {
  const metaTitle = String(meta?.title || "").trim();
  const eventTitle = String(session?.sessionTitle || "").trim();
  const currentTopic = String(session?.currentTopic || "").trim();
  const firstMessage = String(session?.firstUserMessage || "").trim();
  const fallbackTitle = String(session?.fallbackTitle || "").trim();
  if (meta?.explicitTitle && metaTitle) return { title: metaTitle, source: "custom" };
  if (session?.sourceType === "codex" && metaTitle) return { title: metaTitle, source: "codex-app" };
  const sourceTitle = metaTitle || eventTitle;
  if (sourceTitle && (titlesShareTopic(sourceTitle, currentTopic) || titlesShareTopic(sourceTitle, firstMessage))) {
    return { title: sourceTitle, source: "source" };
  }
  if (isUsefulTopicMessage(currentTopic)) return { title: topicTitleFromMessage(currentTopic), source: "current-topic" };
  if (isUsefulTopicMessage(firstMessage)) return { title: topicTitleFromMessage(firstMessage), source: "first-message" };
  if (sourceTitle) return { title: ObserverCore.clip(sourceTitle, 52), source: "source" };
  if (fallbackTitle) return { title: ObserverCore.clip(fallbackTitle, 52), source: "fallback" };
  return { title: "未命名会话", source: "empty" };
}

function eventDetailText(event) {
  const extra = typeof event?.extra === "string" ? event.extra : JSON.stringify(event?.extra || "");
  return `${event?.content || ""} ${event?.summary || ""} ${extra}`;
}

function extractToolArguments(event) {
  if (event?.extra && typeof event.extra === "object") return event.extra;
  const text = String(event?.content || event?.summary || "");
  const argsIndex = text.indexOf("args=");
  if (argsIndex >= 0) {
    try {
      return JSON.parse(text.slice(argsIndex + 5));
    } catch {
      // Fall through to the bounded regex extraction below.
    }
  }
  return null;
}

function extractEditedFile(event) {
  if (event?.callType !== "Tool_Call") return "";
  const toolName = String(event?.toolName || "").toLowerCase();
  if (!/(apply_patch|edit|write|multi_edit|create_file)/.test(toolName)) return "";
  const args = extractToolArguments(event);
  const directPath = args?.file_path || args?.path || args?.filePath || args?.target;
  if (typeof directPath === "string" && directPath.trim()) return ObserverCore.clip(directPath.trim(), 360);
  const match = eventDetailText(event).match(/["'](?:file_path|filePath|path)["']\s*:\s*["']([^"']+)["']/);
  return match ? ObserverCore.clip(match[1], 360) : "";
}

function appendModelTransition(session, event) {
  const model = String(event?.model || "").trim();
  if (!model || model === "unknown" || model === session.lastModel) return;
  session.lastModel = model;
  session.modelTimeline.push({ model, time: event?.time || "" });
  if (session.modelTimeline.length > MAX_MODEL_TRANSITIONS) {
    session.modelTimeline.splice(0, session.modelTimeline.length - MAX_MODEL_TRANSITIONS);
  }
}

function mergeModelTimeline(target, source) {
  const merged = [...(target.modelTimeline || []), ...(source.modelTimeline || [])]
    .sort((left, right) => String(left?.time || "").localeCompare(String(right?.time || "")));
  const compacted = [];
  for (const item of merged) {
    if (!item?.model || compacted.at(-1)?.model === item.model) continue;
    compacted.push({ model: item.model, time: item.time || "" });
  }
  target.modelTimeline = compacted.slice(-MAX_MODEL_TRANSITIONS);
  target.lastModel = target.modelTimeline.at(-1)?.model || target.lastModel || "";
}

function deriveFallbackTitle(event) {
  if (!event || (event.callType !== "Prompt" && event.callType !== "User")) return "";
  return ObserverCore.clip(compactSessionMessage(event, 120), 36);
}

function sessionDisplayTitle(session) {
  return session?.displayTitle?.trim() || session?.sessionTitle?.trim() || session?.fallbackTitle?.trim() || "未命名会话";
}

function addUsageTotals(target, tokenUsage, sourceType) {
  if (!ObserverCore.hasTokenUsageData(tokenUsage)) return 0;
  const countedTotal = ObserverCore.tokenCountedTotal(tokenUsage, sourceType);
  target.input += Number.isFinite(Number(tokenUsage?.input)) ? Number(tokenUsage.input) : 0;
  target.inputTotal += ObserverCore.tokenInputTotal(tokenUsage, sourceType);
  target.output += Number.isFinite(Number(tokenUsage?.output)) ? Number(tokenUsage.output) : 0;
  target.total += Number.isFinite(Number(tokenUsage?.total)) ? Number(tokenUsage.total) : 0;
  target.cachedInput += Number.isFinite(Number(tokenUsage?.cachedInput)) ? Number(tokenUsage.cachedInput) : 0;
  target.cacheReadInput += ObserverCore.tokenCacheReadInput(tokenUsage);
  target.cacheCreationInput += ObserverCore.tokenCacheCreationInput(tokenUsage);
  target.reasoningOutput += Number.isFinite(Number(tokenUsage?.reasoningOutput)) ? Number(tokenUsage.reasoningOutput) : 0;
  target.effectiveTotal += countedTotal;
  return countedTotal;
}

function createDailyBucket() {
  return {
    events: 0,
    alerts: 0,
    prompts: 0,
    agentMessages: 0,
    toolCalls: 0,
    tokens: 0,
    usage: emptyUsage(),
    ...emptyCost(),
    sessions: new Set(),
    sessionStats: new Map(),
    platforms: new Map(),
    tokensByModel: new Map(),
    costByModel: new Map(),
    unknownCostModels: new Set(),
    workspaces: new Map(),
  };
}

function createDailySessionBucket(sessionId, event = {}) {
  return {
    sessionId,
    events: 0,
    tokens: 0,
    estimatedUsd: 0,
    knownTokenTotal: 0,
    sourceType: event?.sourceType || "unknown",
    cwd: event?.cwd || "unknown",
    latest: event?.time || "",
  };
}

function createHourlyBucket() {
  return {
    events: 0,
    alerts: 0,
    prompts: 0,
    agentMessages: 0,
    toolCalls: 0,
    tokens: 0,
    ...emptyCost(),
    sessions: new Set(),
    platforms: new Map(),
  };
}

function createWorkspaceBucket(cwd) {
  return {
    cwd,
    events: 0,
    tokens: 0,
    ...emptyCost(),
    alerts: 0,
    sessions: new Set(),
  };
}

function createFileSummary(file, signature) {
  return {
    file,
    signature,
    costSpeedTier: "standard",
    eventsTotal: 0,
    oversizedLines: 0,
    invalidLines: 0,
    totalLines: 0,
    firstEventAt: "",
    lastEventAt: "",
    sessions: new Map(),
    models: new Set(),
    types: new Set(),
    platforms: new Set(),
    usage: emptyUsage(),
    usageByModel: new Map(),
    costByModel: new Map(),
    unknownCostModels: new Set(),
    tokensByPlatform: new Map(),
    tokensByModel: new Map(),
    tokensByWorkspace: new Map(),
    workspaces: new Map(),
    tools: new Map(),
    alerts: {
      total: 0,
      byType: new Map(),
      byPlatform: new Map(),
      bySession: new Map(),
      recent: [],
    },
    hourly: new Map(),
    daily: new Map(),
    traces: {
      llmSpans: 0,
      toolSpans: 0,
      tokenSpans: 0,
      thinkingSpans: 0,
      maxDepth: 0,
    },
  };
}

function pushRecentByTime(items, item, limit) {
  const itemTime = String(item?.time || "");
  let insertAt = items.findIndex((existing) => String(existing?.time || "").localeCompare(itemTime) < 0);
  if (insertAt === -1) {
    if (items.length >= limit) return;
    insertAt = items.length;
  }
  items.splice(insertAt, 0, item);
  if (items.length > limit) items.length = limit;
}

function touchSession(summary, event, costEstimate) {
  const sessionId = event?.sessionId || "unknown";
  if (!sessionId || sessionId === "unknown") return null;
  const session = summary.sessions.get(sessionId) || createSessionSummary(sessionId, event?.sourceType);
  session.count += 1;
  if (event.parentSessionId) session.parentSessionId = event.parentSessionId;
  if (event.isSubagent) session.isSubagent = true;
  if (event.agentId) session.agentId = event.agentId;
  if (event?.time && (!session.startedAt || event.time < session.startedAt)) session.startedAt = event.time;
  if (event?.time && (!session.latest || event.time > session.latest)) session.latest = event.time;
  if (event?.sessionTitle) session.sessionTitle = event.sessionTitle;
  if (event?.cwd) session.cwd = event.cwd;
  if (event?.model && event.model !== "unknown") session.models.add(event.model);
  if (event?.sourceFile) session.sourceFiles.add(event.sourceFile);
  if (event?.sourceType) session.sourceType = event.sourceType;
  if (event?.callType === "Token_Usage" && ObserverCore.hasTokenUsageData(event?.tokenUsage)) {
    if (!session.latestTokenTime || String(event.time || "").localeCompare(session.latestTokenTime) >= 0) {
      session.latestToken = event.reportedTokenUsage || event.tokenUsage;
      session.latestTokenTime = event.time || "";
    }
    session.aggregateToken = ObserverCore.addTokenUsage(session.aggregateToken, event.tokenUsage);
    addCostEstimate(session, costEstimate);
  }
  if (event?.callType === "Prompt" || event?.callType === "User") session.prompt += 1;
  else if (event?.callType === "Agent") session.agent += 1;
  else session.tool += 1;
  const message = compactSessionMessage(event);
  if (!session.fallbackTitle) session.fallbackTitle = deriveFallbackTitle(event);
  if ((event?.callType === "Prompt" || event?.callType === "User") && message) {
    if (!session.firstUserMessageTime || String(event.time || "").localeCompare(session.firstUserMessageTime) < 0) {
      session.firstUserMessage = ObserverCore.clip(message, 240);
      session.firstUserMessageTime = event.time || "";
    }
    if (!session.latestUserMessageTime || String(event.time || "").localeCompare(session.latestUserMessageTime) >= 0) {
      session.latestUserMessage = message;
      session.latestUserMessageTime = event.time || "";
    }
    if (isUsefulTopicMessage(message) && (
      !session.currentTopicTime || String(event.time || "").localeCompare(session.currentTopicTime) >= 0
    )) {
      session.currentTopic = message;
      session.currentTopicTime = event.time || "";
    }
  }
  if (event?.callType === "Agent" && message && (
    !session.latestAgentMessageTime || String(event.time || "").localeCompare(session.latestAgentMessageTime) >= 0
  )) {
    session.latestAgentMessage = message;
    session.latestAgentMessageTime = event.time || "";
  }
  if (event?.callType === "Tool_Call") {
    session.toolCalls += 1;
    const toolName = String(event?.toolName || "unknown").trim() || "unknown";
    if (session.toolNames.has(toolName) || session.toolNames.size < MAX_SESSION_TOOLS) {
      session.toolNames.set(toolName, (session.toolNames.get(toolName) || 0) + 1);
    }
    const editedFile = extractEditedFile(event);
    if (editedFile && (session.editedFiles.has(editedFile) || session.editedFiles.size < MAX_SESSION_FILES)) {
      session.editedFiles.add(editedFile);
    }
  }
  if (event?.callType === "Tool_Result") {
    session.toolResults += 1;
    if (event.isError === true || (Number.isInteger(event.exitCode) && event.exitCode !== 0)) session.toolErrors += 1;
  }
  if (/\b(context[_ -]?compact(?:ed|ion)?|compact(?:ed|ion)? context)\b/i.test(eventDetailText(event))) {
    session.compactions += 1;
  }
  appendModelTransition(session, event);
  summary.sessions.set(sessionId, session);
  return session;
}

function touchWorkspace(summary, event, tokenTotal, isAlert, costEstimate) {
  const cwd = event?.cwd || "unknown";
  const workspace = summary.workspaces.get(cwd) || createWorkspaceBucket(cwd);
  workspace.events += 1;
  workspace.tokens += tokenTotal;
  addCostEstimate(workspace, costEstimate);
  if (isAlert) workspace.alerts += 1;
  if (event?.sessionId && event.sessionId !== "unknown") workspace.sessions.add(event.sessionId);
  summary.workspaces.set(cwd, workspace);
  return workspace;
}

function touchDaily(summary, event, eventMs, tokenTotal, isAlert, costEstimate) {
  const key = dayKeyFromMs(eventMs);
  const bucket = summary.daily.get(key) || createDailyBucket();
  const cwd = event?.cwd || "unknown";
  const workspace = bucket.workspaces.get(cwd) || createWorkspaceBucket(cwd);

  bucket.events += 1;
  if (isAlert) bucket.alerts += 1;
  if (event?.callType === "Prompt" || event?.callType === "User") bucket.prompts += 1;
  if (event?.callType === "Agent") bucket.agentMessages += 1;
  if (event?.callType === "Tool_Call") bucket.toolCalls += 1;
  bucket.tokens += tokenTotal;
  addCostEstimate(bucket, costEstimate);
  workspace.events += 1;
  workspace.tokens += tokenTotal;
  addCostEstimate(workspace, costEstimate);
  if (isAlert) workspace.alerts += 1;
  if (event?.sessionId && event.sessionId !== "unknown") {
    bucket.sessions.add(event.sessionId);
    workspace.sessions.add(event.sessionId);
    const session = bucket.sessionStats.get(event.sessionId) || createDailySessionBucket(event.sessionId, event);
    session.events += 1;
    session.tokens += tokenTotal;
    addCostEstimate(session, costEstimate);
    if (event?.sourceType) session.sourceType = event.sourceType;
    if (event?.cwd) session.cwd = event.cwd;
    if (event?.time && (!session.latest || event.time > session.latest)) session.latest = event.time;
    bucket.sessionStats.set(event.sessionId, session);
  }
  if (ObserverCore.hasTokenUsageData(event.tokenUsage)) {
    addUsageTotals(bucket.usage, event.tokenUsage, event.sourceType);
    addMapValue(bucket.platforms, event?.sourceType, tokenTotal);
    addMapValue(bucket.tokensByModel, event?.model, tokenTotal);
    const modelKey = event?.model || "unknown";
    if (costEstimate?.known) addModelCost(bucket.costByModel, modelKey, costEstimate);
    else bucket.unknownCostModels.add(modelKey);
  }
  bucket.workspaces.set(cwd, workspace);
  summary.daily.set(key, bucket);
}

function touchHourly(summary, event, eventMs, tokenTotal, isAlert, costEstimate) {
  const key = hourKeyFromMs(eventMs);
  const bucket = summary.hourly.get(key) || createHourlyBucket();
  bucket.events += 1;
  if (isAlert) bucket.alerts += 1;
  if (event?.callType === "Prompt" || event?.callType === "User") bucket.prompts += 1;
  if (event?.callType === "Agent") bucket.agentMessages += 1;
  if (event?.callType === "Tool_Call") bucket.toolCalls += 1;
  if (event?.sessionId && event.sessionId !== "unknown") bucket.sessions.add(event.sessionId);
  bucket.tokens += tokenTotal;
  addCostEstimate(bucket, costEstimate);
  if (ObserverCore.hasTokenUsageData(event.tokenUsage)) addMapValue(bucket.platforms, event?.sourceType, tokenTotal);
  summary.hourly.set(key, bucket);
}

function ingestEvent(summary, event) {
  if (!event) return;
  summary.eventsTotal += 1;
  const time = event.time || "";
  if (time && (!summary.firstEventAt || time < summary.firstEventAt)) summary.firstEventAt = time;
  if (time && (!summary.lastEventAt || time > summary.lastEventAt)) summary.lastEventAt = time;
  if (event.model) summary.models.add(event.model);
  if (event.callType) summary.types.add(event.callType);
  if (event.sourceType) summary.platforms.add(event.sourceType);

  const isAlert = ObserverCore.isAlertEvent(event);
  const tokenTotal = ObserverCore.tokenCountedTotal(event.tokenUsage, event.sourceType);
  const costOptions = { speed: event.serviceTier || (event?.sourceType === "codex" ? summary.costSpeedTier : "standard"),
    time: event.time, recordedUsd: event.recordedCostUsd, tierSource: event.serviceTier ? "recorded" : "assumed" };
  const costEstimate = event.tokenUsage ? tokenPricing.estimateTokenCost(event.tokenUsage, event.model, costOptions) : null;
  touchSession(summary, event, costEstimate);
  if (ObserverCore.hasTokenUsageData(event.tokenUsage)) {
    addUsageTotals(summary.usage, event.tokenUsage, event.sourceType);
    const modelKey = event?.model || "unknown";
    summary.usageByModel.set(modelKey, ObserverCore.addTokenUsage(summary.usageByModel.get(modelKey), event.tokenUsage));
    if (costEstimate?.known) addModelCost(summary.costByModel, modelKey, costEstimate);
    else summary.unknownCostModels.add(modelKey);
    addMapValue(summary.tokensByPlatform, event?.sourceType, tokenTotal);
    addMapValue(summary.tokensByModel, event?.model, tokenTotal);
    addMapValue(summary.tokensByWorkspace, event?.cwd, tokenTotal);
  }

  if (isAlert) {
    summary.alerts.total += 1;
    addMapValue(summary.alerts.byType, event?.callType, 1);
    addMapValue(summary.alerts.byPlatform, event?.sourceType, 1);
    addMapValue(summary.alerts.bySession, event?.sessionId, 1);
    pushRecentByTime(summary.alerts.recent, {
      time,
      sessionId: event?.sessionId || "",
      sessionTitle: "",
      sourceType: event?.sourceType || "unknown",
      callType: event?.callType || "Unknown",
      toolName: event?.toolName || "",
      model: event?.model || "unknown",
      cwd: event?.cwd || "unknown",
      summary: ObserverCore.clip(event?.summary || event?.content || "", 180),
      extra: event?.extra || "",
    }, 30);
  }

  if (event?.callType === "Tool_Call" || event?.callType === "Tool_Result") {
    const toolKey = event?.toolName || (event?.callType === "Tool_Result" ? "(tool result)" : "unknown");
    const tool = summary.tools.get(toolKey) || { key: toolKey, calls: 0, results: 0, alerts: 0 };
    if (event.callType === "Tool_Call") tool.calls += 1;
    if (event.callType === "Tool_Result") tool.results += 1;
    if (isAlert) tool.alerts += 1;
    summary.tools.set(toolKey, tool);
  }

  if (event?.callType === "Agent") summary.traces.llmSpans += 1;
  if (event?.callType === "Tool_Call" || event?.callType === "Tool_Result") summary.traces.toolSpans += 1;
  if (event?.callType === "Token_Usage") summary.traces.tokenSpans += 1;
  if (String(event?.extra || "").toLowerCase().includes("thinking")) summary.traces.thinkingSpans += 1;
  summary.traces.maxDepth = Math.max(summary.traces.maxDepth, event?.callType === "Tool_Result" ? 3 : 2);

  const eventMs = ObserverCore.toTimeMs(time);
  if (eventMs == null) return;
  touchWorkspace(summary, event, tokenTotal, isAlert, costEstimate);
  touchDaily(summary, event, eventMs, tokenTotal, isAlert, costEstimate);
  touchHourly(summary, event, eventMs, tokenTotal, isAlert, costEstimate);
}

function mergeMapTotals(target, source) {
  for (const [key, value] of source || []) addMapValue(target, key, value);
}

function mergeUsage(target, source) {
  for (const key of Object.keys(emptyUsage())) {
    target[key] += Number(source?.[key]) || 0;
  }
}

function mergeUsageByModel(target, source) {
  for (const [model, usage] of source || []) {
    target.set(model, ObserverCore.addTokenUsage(target.get(model), usage));
  }
}

function mergeWorkspace(target, source) {
  target.events += source.events || 0;
  target.tokens += source.tokens || 0;
  mergeCost(target, source);
  target.alerts += source.alerts || 0;
  for (const sessionId of source.sessions || []) target.sessions.add(sessionId);
}

function mergeDailyBucket(target, source) {
  target.events += source.events || 0;
  target.alerts += source.alerts || 0;
  target.prompts += source.prompts || 0;
  target.agentMessages += source.agentMessages || 0;
  target.toolCalls += source.toolCalls || 0;
  target.tokens += source.tokens || 0;
  mergeCost(target, source);
  mergeUsage(target.usage, source.usage);
  for (const sessionId of source.sessions || []) target.sessions.add(sessionId);
  for (const [sessionId, sourceSession] of source.sessionStats || []) {
    const session = target.sessionStats.get(sessionId) || createDailySessionBucket(sessionId, sourceSession);
    session.events += sourceSession.events || 0;
    session.tokens += sourceSession.tokens || 0;
    mergeCost(session, sourceSession);
    if (sourceSession.sourceType) session.sourceType = sourceSession.sourceType;
    if (sourceSession.cwd) session.cwd = sourceSession.cwd;
    if (sourceSession.latest && (!session.latest || sourceSession.latest > session.latest)) session.latest = sourceSession.latest;
    target.sessionStats.set(sessionId, session);
  }
  mergeMapTotals(target.platforms, source.platforms);
  mergeMapTotals(target.tokensByModel, source.tokensByModel);
  mergeModelCosts(target.costByModel, source.costByModel);
  for (const model of source.unknownCostModels || []) target.unknownCostModels.add(model);
  for (const [cwd, sourceWorkspace] of source.workspaces || []) {
    const workspace = target.workspaces.get(cwd) || createWorkspaceBucket(cwd);
    mergeWorkspace(workspace, sourceWorkspace);
    target.workspaces.set(cwd, workspace);
  }
}

function mergeSession(target, source) {
  if (source.parentSessionId) target.parentSessionId = source.parentSessionId;
  if (source.isSubagent) target.isSubagent = true;
  if (source.agentId) target.agentId = source.agentId;
  target.count += source.count || 0;
  if (source.startedAt && (!target.startedAt || source.startedAt < target.startedAt)) target.startedAt = source.startedAt;
  if (source.latest && (!target.latest || source.latest > target.latest)) target.latest = source.latest;
  if (source.sessionTitle) target.sessionTitle = source.sessionTitle;
  if (!target.fallbackTitle && source.fallbackTitle) target.fallbackTitle = source.fallbackTitle;
  if (source.cwd) target.cwd = source.cwd;
  if (source.sourceType) target.sourceType = source.sourceType;
  for (const model of source.models || []) target.models.add(model);
  for (const file of source.sourceFiles || []) target.sourceFiles.add(file);
  if (source.latestToken && (!target.latestTokenTime || String(source.latestTokenTime || "").localeCompare(target.latestTokenTime) >= 0)) {
    target.latestToken = source.latestToken;
    target.latestTokenTime = source.latestTokenTime || "";
  }
  if (source.aggregateToken) target.aggregateToken = ObserverCore.addTokenUsage(target.aggregateToken, source.aggregateToken);
  mergeCost(target, source);
  target.prompt += source.prompt || 0;
  target.agent += source.agent || 0;
  target.tool += source.tool || 0;
  target.toolCalls += source.toolCalls || 0;
  target.toolResults += source.toolResults || 0;
  if (source.firstUserMessage && (
    !target.firstUserMessageTime || String(source.firstUserMessageTime || "").localeCompare(target.firstUserMessageTime) < 0
  )) {
    target.firstUserMessage = source.firstUserMessage;
    target.firstUserMessageTime = source.firstUserMessageTime || "";
  }
  if (source.latestUserMessage && (
    !target.latestUserMessageTime || String(source.latestUserMessageTime || "").localeCompare(target.latestUserMessageTime) >= 0
  )) {
    target.latestUserMessage = source.latestUserMessage;
    target.latestUserMessageTime = source.latestUserMessageTime || "";
  }
  if (source.currentTopic && (
    !target.currentTopicTime || String(source.currentTopicTime || "").localeCompare(target.currentTopicTime) >= 0
  )) {
    target.currentTopic = source.currentTopic;
    target.currentTopicTime = source.currentTopicTime || "";
  }
  if (source.latestAgentMessage && (
    !target.latestAgentMessageTime || String(source.latestAgentMessageTime || "").localeCompare(target.latestAgentMessageTime) >= 0
  )) {
    target.latestAgentMessage = source.latestAgentMessage;
    target.latestAgentMessageTime = source.latestAgentMessageTime || "";
  }
  for (const [toolName, calls] of source.toolNames || []) {
    if (target.toolNames.has(toolName) || target.toolNames.size < MAX_SESSION_TOOLS) {
      target.toolNames.set(toolName, (target.toolNames.get(toolName) || 0) + (Number(calls) || 0));
    }
  }
  for (const file of source.editedFiles || []) {
    if (target.editedFiles.has(file) || target.editedFiles.size < MAX_SESSION_FILES) target.editedFiles.add(file);
  }
  target.toolErrors += source.toolErrors || 0;
  target.compactions += source.compactions || 0;
  mergeModelTimeline(target, source);
}

function mergeSummary(target, source) {
  target.totalLines += source.totalLines || 0;
  target.oversizedLines += source.oversizedLines || 0;
  target.invalidLines += source.invalidLines || 0;
  target.eventsTotal += source.eventsTotal || 0;
  if (source.firstEventAt && (!target.firstEventAt || source.firstEventAt < target.firstEventAt)) target.firstEventAt = source.firstEventAt;
  if (source.lastEventAt && (!target.lastEventAt || source.lastEventAt > target.lastEventAt)) target.lastEventAt = source.lastEventAt;
  for (const model of source.models || []) target.models.add(model);
  for (const type of source.types || []) target.types.add(type);
  for (const platform of source.platforms || []) target.platforms.add(platform);
  mergeUsage(target.usage, source.usage);
  mergeUsageByModel(target.usageByModel, source.usageByModel);
  mergeModelCosts(target.costByModel, source.costByModel);
  for (const model of source.unknownCostModels || []) target.unknownCostModels.add(model);
  mergeMapTotals(target.tokensByPlatform, source.tokensByPlatform);
  mergeMapTotals(target.tokensByModel, source.tokensByModel);
  mergeMapTotals(target.tokensByWorkspace, source.tokensByWorkspace);

  for (const [sessionId, sourceSession] of source.sessions || []) {
    const session = target.sessions.get(sessionId) || createSessionSummary(sessionId, sourceSession.sourceType);
    mergeSession(session, sourceSession);
    target.sessions.set(sessionId, session);
  }
  for (const [cwd, sourceWorkspace] of source.workspaces || []) {
    const workspace = target.workspaces.get(cwd) || createWorkspaceBucket(cwd);
    mergeWorkspace(workspace, sourceWorkspace);
    target.workspaces.set(cwd, workspace);
  }
  for (const [key, sourceTool] of source.tools || []) {
    const tool = target.tools.get(key) || { key, calls: 0, results: 0, alerts: 0 };
    tool.calls += sourceTool.calls || 0;
    tool.results += sourceTool.results || 0;
    tool.alerts += sourceTool.alerts || 0;
    target.tools.set(key, tool);
  }
  target.alerts.total += source.alerts?.total || 0;
  mergeMapTotals(target.alerts.byType, source.alerts?.byType);
  mergeMapTotals(target.alerts.byPlatform, source.alerts?.byPlatform);
  mergeMapTotals(target.alerts.bySession, source.alerts?.bySession);
  for (const item of source.alerts?.recent || []) pushRecentByTime(target.alerts.recent, item, 30);
  for (const [key, sourceBucket] of source.daily || []) {
    const bucket = target.daily.get(key) || createDailyBucket();
    mergeDailyBucket(bucket, sourceBucket);
    target.daily.set(key, bucket);
  }
  for (const [key, sourceBucket] of source.hourly || []) {
    const bucket = target.hourly.get(key) || createHourlyBucket();
    bucket.events += sourceBucket.events || 0;
    bucket.alerts += sourceBucket.alerts || 0;
    bucket.prompts += sourceBucket.prompts || 0;
    bucket.agentMessages += sourceBucket.agentMessages || 0;
    bucket.toolCalls += sourceBucket.toolCalls || 0;
    bucket.tokens += sourceBucket.tokens || 0;
    mergeCost(bucket, sourceBucket);
    for (const sessionId of sourceBucket.sessions || []) bucket.sessions.add(sessionId);
    mergeMapTotals(bucket.platforms, sourceBucket.platforms);
    target.hourly.set(key, bucket);
  }
  target.traces.llmSpans += source.traces?.llmSpans || 0;
  target.traces.toolSpans += source.traces?.toolSpans || 0;
  target.traces.tokenSpans += source.traces?.tokenSpans || 0;
  target.traces.thinkingSpans += source.traces?.thinkingSpans || 0;
  target.traces.maxDepth = Math.max(target.traces.maxDepth, source.traces?.maxDepth || 0);
}

function normalizeFiles(files) {
  return (files || [])
    .map((entry) => {
      if (typeof entry === "string") {
        try {
          const stat = fs.statSync(entry);
          return { file: entry, signature: `${entry}:${stat.size}:${stat.mtimeMs}`, size: stat.size, mtimeMs: stat.mtimeMs };
        } catch {
          return null;
        }
      }
      return entry?.file ? entry : null;
    })
    .filter(Boolean);
}

function resolveParser(file, parsers) {
  if (Array.isArray(parsers)) {
    return {
      parser: parsers[0]?.parseLine || parsers[0],
      sourceType: parsers[0]?.sourceType || "codex",
    };
  }
  const resolved = fsScanner.resolveParserForFile(file, parsers || {});
  return {
    parser: resolved.parser,
    sourceType: resolved.adapter?.key || "codex",
  };
}

function callParser(parser, obj, context) {
  if (!parser) return [];
  const parsed = parser.parseLine ? parser.parseLine(obj, context) : parser(obj, context);
  return Array.isArray(parsed) ? parsed.filter(Boolean) : [parsed].filter(Boolean);
}

function encodeCacheValue(value) {
  if (value instanceof Map) {
    return {
      __kind: "Map",
      entries: [...value.entries()].map(([key, entry]) => [key, encodeCacheValue(entry)]),
    };
  }
  if (value instanceof Set) {
    return {
      __kind: "Set",
      values: [...value.values()].map((entry) => encodeCacheValue(entry)),
    };
  }
  if (Array.isArray(value)) return value.map((entry) => encodeCacheValue(entry));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, encodeCacheValue(entry)]),
  );
}

function decodeCacheValue(value) {
  if (!value || typeof value !== "object") return value;
  if (value.__kind === "Map" && Array.isArray(value.entries)) {
    return new Map(value.entries.map(([key, entry]) => [key, decodeCacheValue(entry)]));
  }
  if (value.__kind === "Set" && Array.isArray(value.values)) {
    return new Set(value.values.map((entry) => decodeCacheValue(entry)));
  }
  if (Array.isArray(value)) return value.map((entry) => decodeCacheValue(entry));
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, decodeCacheValue(entry)]),
  );
}

function serializeCacheEntry(entry) {
  return {
    signature: entry.signature,
    size: entry.size,
    mtimeMs: entry.mtimeMs,
    lineCount: entry.lineCount,
    tailBuffer: entry.tailBuffer,
    endedWithNewline: entry.endedWithNewline,
    appendGuard: entry.appendGuard,
    context: entry.context,
    summary: encodeCacheValue(entry.summary),
  };
}

function deserializeCacheEntry(file, entry) {
  if (!entry?.signature || !entry.summary) return null;
  return {
    signature: entry.signature,
    size: Number(entry.size) || 0,
    mtimeMs: Number(entry.mtimeMs) || 0,
    lineCount: Number(entry.lineCount) || 0,
    tailBuffer: entry.tailBuffer || "",
    endedWithNewline: entry.endedWithNewline !== false,
    appendGuard: entry.appendGuard,
    context: {
      ...createParserContext(file),
      ...(entry.context || {}),
      sourceFile: file,
      compactContent: true,
    },
    summary: decodeCacheValue(entry.summary),
  };
}

function createParserContext(file) {
  return {
    model: "unknown",
    sessionId: "unknown",
    sourceFile: file,
    cwd: "",
    sessionTitle: "",
    compactContent: true,
    contentLimit: 800,
  };
}

function ingestJsonlLine(summary, line, context, deps, locator = {}) {
  if (!line) return;
  summary.totalLines += 1;
  try {
    let obj;
    if (locator.truncated) {
      try { obj = readCompactJsonRecord(deps.file, locator.byteOffset, locator.byteLength, { stringLimit: 800 }).value; }
      catch {
        summary.oversizedLines += 1;
        ingestEvent(summary, makeTruncatedLineEvent(line, { ...context, sourceType: deps.sourceType }, locator));
        return;
      }
    } else {
      obj = JSON.parse(context?.compactContent ? compactLargeJsonlLine(line, { maxValueLength: context.contentLimit || 800 }) : line);
    }
    const events = callParser(deps.parser, obj, context);
    for (const event of events) {
      if (!event.sourceFile) event.sourceFile = deps.file;
      if (!event.sourceType) event.sourceType = deps.sourceType;
      ingestEvent(summary, event);
    }
  } catch {
    summary.invalidLines += 1;
  }
}

function parseFileSummary(record, deps) {
  const { parser, sourceType } = resolveParser(record.file, deps.parsers);
  const summary = createFileSummary(record.file, record.signature);
  const context = createParserContext(record.file);
  if (!parser) {
    return {
      summary,
      context,
      lineCount: 0,
      tailBuffer: "",
      endedWithNewline: false,
      incremental: false,
    };
  }

  const parseDeps = { ...deps, parser, sourceType, file: record.file };
  summary.costSpeedTier = parseDeps.costSpeedTier || "standard";
  const result = fsScanner.forEachCompleteJsonlLine(record.file, (line, _lineNumber, locator) => {
    ingestJsonlLine(summary, line, context, parseDeps, locator);
  }, { maxLineBytes: config.EVENT_STREAM_MAX_PARSE_LINE_BYTES });
  summary.invalidLines += result.skippedFrames || 0;
  return {
    summary,
    context: { ...context },
    lineCount: result.lineCount,
    tailBuffer: result.tailBuffer,
    endedWithNewline: result.endedWithNewline,
    incremental: false,
  };
}

function fileAppendGuard(file, size) {
  const fd = fs.openSync(file, "r");
  try {
    const hash = require("crypto").createHash("sha256");
    const stat = fs.fstatSync(fd);
    hash.update(`${stat.dev}:${stat.ino}:${size}`);
    for (const offset of [0, Math.max(0, size - 4096)]) {
      const bytes = Buffer.alloc(Math.min(4096, size));
      const count = fs.readSync(fd, bytes, 0, bytes.length, offset);
      hash.update(bytes.subarray(0, count));
    }
    return hash.digest("hex");
  } finally { fs.closeSync(fd); }
}

function canAppendFileSummary(cached, record) {
  return Boolean(
    !isDshCompressed(record.file) &&
    cached &&
    cached.summary &&
    cached.context &&
    cached.endedWithNewline &&
    cached.appendGuard && cached.appendGuard === fileAppendGuard(record.file, Number(cached.size)) &&
    Number.isFinite(Number(cached.size)) &&
    Number(record.size) > Number(cached.size),
  );
}

function appendFileSummary(record, cached, deps) {
  const { parser, sourceType } = resolveParser(record.file, deps.parsers);
  if (!parser) return parseFileSummary(record, deps);

  const summary = cached.summary;
  const context = { ...cached.context, sourceFile: record.file };
  const parseDeps = { ...deps, parser, sourceType, file: record.file };
  const initialTailBuffer = cached.endedWithNewline === false ? cached.tailBuffer || "" : "";
  const result = fsScanner.forEachCompleteJsonlLine(record.file, (line, _lineNumber, locator) => {
    ingestJsonlLine(summary, line, context, parseDeps, locator);
  }, {
    startOffset: Number(cached.size) || 0,
    initialLineNumber: Number(cached.lineCount) || 0,
    initialTailBuffer,
    initialLineByteOffset: Math.max(
      0,
      (Number(cached.size) || 0) - Buffer.byteLength(initialTailBuffer),
    ),
    initialEndedWithNewline: cached.endedWithNewline !== false,
    maxLineBytes: config.EVENT_STREAM_MAX_PARSE_LINE_BYTES,
  });

  return {
    summary,
    context: { ...context },
    lineCount: result.lineCount,
    tailBuffer: result.tailBuffer,
    endedWithNewline: result.endedWithNewline,
    incremental: true,
  };
}

function getThreadMeta(threadMeta, sessionId) {
  if (!threadMeta) return null;
  if (threadMeta instanceof Map) return threadMeta.get(sessionId) || null;
  return threadMeta[sessionId] || null;
}

function serializeSession(session, threadMeta) {
  const meta = getThreadMeta(threadMeta, session.sessionId);
  const metaTitle = typeof meta?.title === "string" ? meta.title.trim() : "";
  const metaCwd = typeof meta?.cwd === "string" ? meta.cwd.trim() : "";
  const shouldUseMetaTitle = Boolean(
    metaTitle &&
    (session.sourceType === "codex" || meta?.explicitTitle || !String(session.sessionTitle || "").trim()),
  );
  const resolvedTitle = resolveSessionDisplayTitle(session, meta);
  return {
    sessionId: session.sessionId,
    parentSessionId: session.parentSessionId || "",
    isSubagent: Boolean(session.isSubagent),
    agentId: session.agentId || "",
    sessionTitle: shouldUseMetaTitle ? metaTitle : session.sessionTitle,
    displayTitle: resolvedTitle.title,
    titleSource: resolvedTitle.source,
    fallbackTitle: session.fallbackTitle,
    cwd: session.cwd || metaCwd,
    latestToken: session.latestToken,
    aggregateToken: session.aggregateToken,
    estimatedUsd: session.estimatedUsd || 0,
    knownTokenTotal: session.knownTokenTotal || 0,
    models: [...session.models].sort(),
    count: session.count,
    startedAt: session.startedAt,
    latest: session.latest,
    prompt: session.prompt,
    agent: session.agent,
    tool: session.tool,
    toolCalls: session.toolCalls,
    toolResults: session.toolResults,
    firstUserMessage: session.firstUserMessage,
    latestUserMessage: session.latestUserMessage,
    currentTopic: session.currentTopic,
    latestAgentMessage: session.latestAgentMessage,
    topTools: sortedValueEntries(session.toolNames, "calls").slice(0, 8),
    editedFiles: [...session.editedFiles].slice(0, MAX_SESSION_FILES),
    toolErrors: session.toolErrors,
    compactions: session.compactions,
    modelTimeline: session.modelTimeline.slice(-MAX_MODEL_TRANSITIONS),
    sourceType: session.sourceType,
    sourceFiles: [...session.sourceFiles].sort(),
  };
}

function buildSessionsPayload(summary, threadMeta) {
  const groups = [...summary.sessions.values()]
    .filter((session) => session.sessionId !== "unknown")
    .map((session) => serializeSession(session, threadMeta))
    .sort((left, right) => (left.latest < right.latest ? 1 : -1));
  const byCwd = {};
  const byId = new Map();
  for (const group of groups) {
    group.activityByDay = {};
    byId.set(group.sessionId, group);
    const cwd = group.cwd || "unknown";
    if (!byCwd[cwd]) byCwd[cwd] = [];
    byCwd[cwd].push(group);
  }
  for (const [ms, bucket] of summary.daily) {
    const day = localDay(Number(ms));
    for (const [id, stats] of bucket.sessionStats) {
      const group = byId.get(id);
      if (group) group.activityByDay[day] = { latest: stats.latest, events: stats.events, tokens: stats.tokens };
    }
  }
  return { groups, byCwd };
}

function buildHourlyChart(summary, nowMs, bucketCount = 24) {
  const currentHourMs = startOfHourMs(nowMs);
  const firstMs = currentHourMs - (bucketCount - 1) * HOUR_MS;
  return Array.from({ length: bucketCount }, (_, index) => {
    const bucketMs = firstMs + index * HOUR_MS;
    const bucket = summary.hourly.get(String(bucketMs));
    return {
      time: new Date(bucketMs).toISOString(),
      label: formatHourLabel(bucketMs),
      events: bucket?.events || 0,
      alerts: bucket?.alerts || 0,
      prompts: bucket?.prompts || 0,
      agentMessages: bucket?.agentMessages || 0,
      interactions: (bucket?.prompts || 0) + (bucket?.agentMessages || 0),
      toolCalls: bucket?.toolCalls || 0,
      sessions: bucket?.sessions?.size || 0,
      tokens: bucket?.tokens || 0,
      estimatedUsd: bucket?.estimatedUsd || 0,
      knownTokenTotal: bucket?.knownTokenTotal || 0,
      platforms: sortedValueEntries(bucket?.platforms || new Map()),
    };
  });
}

function topWorkspaceFromBucket(bucket) {
  return [...(bucket?.workspaces || new Map()).values()]
    .map((workspace) => ({
      cwd: workspace.cwd,
      events: workspace.events,
      sessions: workspace.sessions.size,
      tokens: workspace.tokens,
      estimatedUsd: workspace.estimatedUsd || 0,
      knownTokenTotal: workspace.knownTokenTotal || 0,
    }))
    .sort((left, right) => {
      if (right.sessions !== left.sessions) return right.sessions - left.sessions;
      if (right.events !== left.events) return right.events - left.events;
      if (right.tokens !== left.tokens) return right.tokens - left.tokens;
      return String(left.cwd).localeCompare(String(right.cwd), "zh-CN");
    })[0] || null;
}

function buildDailyChart(summary, nowMs, bucketCount = 30) {
  const currentDayMs = startOfLocalDayMs(nowMs);
  const firstMs = currentDayMs - (bucketCount - 1) * DAY_MS;
  return Array.from({ length: bucketCount }, (_, index) => {
    const bucketMs = firstMs + index * DAY_MS;
    const bucket = summary.daily.get(String(bucketMs));
    return {
      time: new Date(bucketMs).toISOString(),
      label: formatDayLabel(bucketMs),
      events: bucket?.events || 0,
      alerts: bucket?.alerts || 0,
      prompts: bucket?.prompts || 0,
      agentMessages: bucket?.agentMessages || 0,
      interactions: (bucket?.prompts || 0) + (bucket?.agentMessages || 0),
      toolCalls: bucket?.toolCalls || 0,
      sessions: bucket?.sessions?.size || 0,
      tokens: bucket?.tokens || 0,
      estimatedUsd: bucket?.estimatedUsd || 0,
      knownTokenTotal: bucket?.knownTokenTotal || 0,
      platforms: sortedValueEntries(bucket?.platforms || new Map()),
    };
  });
}

function buildDailySessionHeatmap(summary, nowMs, bucketCount = 365) {
  const date = new Date(startOfLocalDayMs(nowMs));
  date.setDate(date.getDate() - (bucketCount - 1));
  return Array.from({ length: bucketCount }, () => {
    const bucketMs = date.getTime();
    date.setDate(date.getDate() + 1);
    const bucket = summary.daily.get(String(bucketMs));
    return {
      day: localDay(bucketMs),
      time: new Date(bucketMs).toISOString(),
      label: formatDayLabel(bucketMs),
      sessions: bucket?.sessions?.size || 0,
      events: bucket?.events || 0,
      prompts: bucket?.prompts || 0,
      agentMessages: bucket?.agentMessages || 0,
      interactions: (bucket?.prompts || 0) + (bucket?.agentMessages || 0),
      toolCalls: bucket?.toolCalls || 0,
      tokens: bucket?.tokens || 0,
      estimatedUsd: bucket?.estimatedUsd || 0,
      knownTokenTotal: bucket?.knownTokenTotal || 0,
      topWorkspace: topWorkspaceFromBucket(bucket),
    };
  });
}

function buildTokenWindows(summary, nowMs) {
  const dayStartMs = startOfLocalDayMs(nowMs);
  const weekStartMs = startOfLocalWeekMs(nowMs);
  const day = { ...emptyUsage(), ...emptyCost(), platforms: new Map(), rawTotal: 0 };
  const week = { ...emptyUsage(), ...emptyCost(), platforms: new Map(), rawTotal: 0 };

  for (const [key, bucket] of summary.daily) {
    const bucketMs = Number(key);
    if (!Number.isFinite(bucketMs) || bucketMs > nowMs) continue;
    const targets = [];
    if (bucketMs >= weekStartMs) targets.push(week);
    if (bucketMs >= dayStartMs) targets.push(day);
    for (const target of targets) {
      mergeUsage(target, bucket.usage);
      mergeCost(target, bucket);
      target.rawTotal += bucket.usage.total || 0;
      mergeMapTotals(target.platforms, bucket.platforms);
    }
  }

  return {
    day: {
      ...day,
      total: day.effectiveTotal,
      platforms: sortedValueEntries(day.platforms),
    },
    week: {
      ...week,
      total: week.effectiveTotal,
      platforms: sortedValueEntries(week.platforms),
    },
  };
}

function buildCostSummary(summary) {
  const byModel = [...(summary.costByModel || new Map()).values()]
    .map((row) => ({
      model: row.model,
      estimatedUsd: row.estimatedUsd || 0,
      knownTokenTotal: row.knownTokenTotal || 0,
      pricingSources: row.pricingSources || [],
      tierSources: row.tierSources || [],
      references: row.references || [],
    }));
  const estimatedUsd = byModel.reduce((total, row) => total + (Number(row.estimatedUsd) || 0), 0);
  const knownTokenTotal = byModel.reduce((total, row) => total + (Number(row.knownTokenTotal) || 0), 0);

  return {
    estimatedUsd,
    knownTokenTotal,
    currency: "USD",
    source: "versioned-reference-and-local-pricebook",
    speedTier: summary.costSpeedTier || "standard",
    unknownModels: [...(summary.unknownCostModels || new Set())].sort(),
    byModel: byModel.sort((left, right) => right.estimatedUsd - left.estimatedUsd),
  };
}

function rangeChangePercent(current, previous) {
  const base = Number(previous) || 0;
  if (base <= 0) return null;
  return ((Number(current) || 0) - base) / base * 100;
}

function aggregateDailyRange(summary, startMs, endMs) {
  const aggregate = createDailyBucket();
  let activeDays = 0;
  for (const [key, bucket] of summary.daily || []) {
    const bucketMs = Number(key);
    if (!Number.isFinite(bucketMs) || bucketMs < startMs || bucketMs > endMs) continue;
    mergeDailyBucket(aggregate, bucket);
    if ((bucket?.events || 0) > 0) activeDays += 1;
  }
  return { aggregate, activeDays };
}

function buildTodayTokenTimeline(summary, nowMs) {
  const dayStartMs = startOfLocalDayMs(nowMs);
  const currentHourMs = startOfHourMs(nowMs);
  const bucketCount = Math.max(1, Math.floor((currentHourMs - dayStartMs) / HOUR_MS) + 1);
  return Array.from({ length: bucketCount }, (_, index) => {
    const bucketMs = dayStartMs + index * HOUR_MS;
    const bucket = summary.hourly.get(String(bucketMs));
    return {
      time: new Date(bucketMs).toISOString(),
      label: formatHourLabel(bucketMs),
      events: bucket?.events || 0,
      sessions: bucket?.sessions?.size || 0,
      tokens: bucket?.tokens || 0,
      estimatedUsd: bucket?.estimatedUsd || 0,
      knownTokenTotal: bucket?.knownTokenTotal || 0,
      platforms: sortedValueEntries(bucket?.platforms || new Map()),
    };
  });
}

function buildTokenRangeSnapshot(summary, nowMs, definition) {
  const currentDayMs = startOfLocalDayMs(nowMs);
  const startMs = currentDayMs - (definition.days - 1) * DAY_MS;
  const previousEndMs = startMs - DAY_MS;
  const previousStartMs = previousEndMs - (definition.days - 1) * DAY_MS;
  const { aggregate, activeDays } = aggregateDailyRange(summary, startMs, currentDayMs);
  const { aggregate: previous } = aggregateDailyRange(summary, previousStartMs, previousEndMs);
  const timeline = definition.days === 1
    ? buildTodayTokenTimeline(summary, nowMs)
    : buildDailyChart(summary, nowMs, definition.days);
  const cost = buildCostSummary({
    costByModel: aggregate.costByModel,
    unknownCostModels: aggregate.unknownCostModels,
    costSpeedTier: summary.costSpeedTier,
  });
  const byWorkspace = [...aggregate.workspaces.values()]
    .map((workspace) => ({
      cwd: workspace.cwd,
      total: workspace.tokens || 0,
      estimatedUsd: workspace.estimatedUsd || 0,
      knownTokenTotal: workspace.knownTokenTotal || 0,
      events: workspace.events || 0,
      sessions: workspace.sessions?.size || 0,
    }))
    .sort((left, right) => {
      if (right.total !== left.total) return right.total - left.total;
      return String(left.cwd).localeCompare(String(right.cwd), "zh-CN");
    });
  const topSessions = [...aggregate.sessionStats.values()]
    .map((rangeSession) => {
      const session = summary.sessions.get(rangeSession.sessionId);
      return {
        sessionId: rangeSession.sessionId,
        title: sessionDisplayTitle(session),
        sourceType: rangeSession.sourceType || session?.sourceType || "unknown",
        cwd: rangeSession.cwd || session?.cwd || "unknown",
        latest: rangeSession.latest || session?.latest || "",
        events: rangeSession.events || 0,
        tokens: rangeSession.tokens || 0,
        estimatedUsd: rangeSession.estimatedUsd || 0,
        knownTokenTotal: rangeSession.knownTokenTotal || 0,
      };
    })
    .sort((left, right) => {
      if (right.tokens !== left.tokens) return right.tokens - left.tokens;
      return String(right.latest).localeCompare(String(left.latest));
    })
    .slice(0, 12);
  const peak = timeline.reduce((best, item) => (
    !best || (item.tokens || 0) > (best.tokens || 0) ? item : best
  ), null);

  return {
    key: definition.key,
    label: definition.label,
    days: definition.days,
    startAt: new Date(startMs).toISOString(),
    endAt: new Date(nowMs).toISOString(),
    timelineGranularity: definition.days === 1 ? "hour" : "day",
    timeline,
    history: {
      cachedHistoricalDays: Math.max(0, definition.days - 1),
      strategy: "persisted-daily-summaries",
    },
    health: {
      eventsTotal: aggregate.events || 0,
      sessionsTotal: aggregate.sessions.size,
      activeDays,
    },
    comparison: {
      tokenChangePercent: rangeChangePercent(aggregate.usage.effectiveTotal, previous.usage.effectiveTotal),
      costChangePercent: rangeChangePercent(cost.estimatedUsd, previous.estimatedUsd),
      sessionChangePercent: rangeChangePercent(aggregate.sessions.size, previous.sessions.size),
      previousTokens: previous.usage.effectiveTotal || 0,
      previousCost: previous.estimatedUsd || 0,
      previousSessions: previous.sessions.size,
    },
    peak,
    tokens: {
      ...aggregate.usage,
      cost,
      byPlatform: sortedValueEntries(aggregate.platforms),
      byModel: sortedValueEntries(aggregate.tokensByModel).slice(0, 10),
      byWorkspace,
      topSessions,
    },
  };
}

function buildTokenRangeSnapshots(summary, nowMs) {
  return Object.fromEntries([
    { key: "today", label: "当天", days: 1 },
    { key: "week", label: "近 7 天", days: 7 },
    { key: "month", label: "近 30 天", days: 30 },
  ].map((definition) => [definition.key, buildTokenRangeSnapshot(summary, nowMs, definition)]));
}

function buildBudgetStatus(value, limit, label) {
  const current = Number(value) || 0;
  const configuredLimit = Number(limit) || 0;
  const ratio = configuredLimit > 0 ? current / configuredLimit : 0;
  return {
    key: label,
    value: current,
    limit: configuredLimit,
    configured: configuredLimit > 0,
    percent: configuredLimit > 0 ? Math.max(0, ratio * 100) : 0,
    state: configuredLimit <= 0 ? "unconfigured" : ratio >= 1 ? "exceeded" : ratio >= 0.8 ? "warning" : "ok",
  };
}

function buildGuardrails(tokenRanges, budgets = {}) {
  const today = tokenRanges.today?.tokens || {};
  const week = tokenRanges.week?.tokens || {};
  const inputSide = Number(week.inputTotal) || (Number(week.input) || 0) + (Number(week.cacheReadInput) || 0);
  const cacheCoverage = inputSide > 0 ? (Number(week.cacheReadInput) || 0) / inputSide * 100 : 0;
  const rows = [
    buildBudgetStatus(today.effectiveTotal, budgets.dailyTokens, "dailyTokens"),
    buildBudgetStatus(week.effectiveTotal, budgets.weeklyTokens, "weeklyTokens"),
    buildBudgetStatus(today.cost?.estimatedUsd, budgets.dailyCostUsd, "dailyCostUsd"),
    buildBudgetStatus(week.cost?.estimatedUsd, budgets.weeklyCostUsd, "weeklyCostUsd"),
  ];
  const minimumCacheCoverage = Number(budgets.minimumCacheCoverage) || 0;
  const cacheState = inputSide <= 0 || minimumCacheCoverage <= 0
    ? "unconfigured"
    : cacheCoverage < minimumCacheCoverage ? "warning" : "ok";
  return {
    rows,
    cacheCoverage,
    minimumCacheCoverage,
    cacheState,
    alerts: [
      ...rows.filter((row) => row.state === "warning" || row.state === "exceeded").map((row) => row.key),
      ...(cacheState === "warning" ? ["cacheCoverage"] : []),
    ],
  };
}

function buildPublicSummary(summary, cacheStats, options = {}) {
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const sessions = buildSessionsPayload(summary, options.threadMeta);
  const topSessions = sessions.groups
    .map((session) => ({
      sessionId: session.sessionId,
      title: sessionDisplayTitle(session),
      sourceType: session.sourceType || "unknown",
      cwd: session.cwd || "unknown",
      latest: session.latest || "",
      events: session.count || 0,
      tokens: ObserverCore.tokenCountedTotal(session.aggregateToken, session.sourceType),
      estimatedUsd: session.estimatedUsd || 0,
      knownTokenTotal: session.knownTokenTotal || 0,
      alerts: summary.alerts.bySession.get(session.sessionId) || 0,
    }))
    .sort((left, right) => {
      if (right.tokens !== left.tokens) return right.tokens - left.tokens;
      return String(right.latest).localeCompare(String(left.latest));
    })
    .slice(0, 12);
  const workspaceChart = [...summary.workspaces.values()]
    .map((workspace) => ({
      cwd: workspace.cwd,
      events: workspace.events,
      sessions: workspace.sessions.size,
      tokens: workspace.tokens,
      estimatedUsd: workspace.estimatedUsd || 0,
      knownTokenTotal: workspace.knownTokenTotal || 0,
      alerts: workspace.alerts,
    }))
    .sort((left, right) => {
      if (right.tokens !== left.tokens) return right.tokens - left.tokens;
      if (right.events !== left.events) return right.events - left.events;
      return String(left.cwd).localeCompare(String(right.cwd), "zh-CN");
    });
  const topTools = [...summary.tools.values()].sort((left, right) => {
    const rightTotal = right.calls + right.results;
    const leftTotal = left.calls + left.results;
    if (rightTotal !== leftTotal) return rightTotal - leftTotal;
    if (right.alerts !== left.alerts) return right.alerts - left.alerts;
    return String(left.key).localeCompare(String(right.key), "zh-CN");
  });
  let totalToolCalls = 0;
  let totalToolResults = 0;
  for (const tool of topTools) {
    totalToolCalls += tool.calls || 0;
    totalToolResults += tool.results || 0;
  }
  const platformShare = sortedValueEntries(summary.tokensByPlatform);
  const modelTokens = sortedValueEntries(summary.tokensByModel).slice(0, 10);
  const workspaceTokens = workspaceChart
    .map((item) => ({
      cwd: item.cwd,
      total: item.tokens,
      estimatedUsd: item.estimatedUsd || 0,
      knownTokenTotal: item.knownTokenTotal || 0,
    }));

  const costSummary = buildCostSummary(summary);
  const tokenRanges = buildTokenRangeSnapshots(summary, nowMs);
  const dataQuality = SessionInsights.buildDataConfidence({
    totalTokens: summary.usage.effectiveTotal,
    knownTokenTotal: costSummary.knownTokenTotal,
    sessionsTotal: sessions.groups.length,
    sessionsWithTokens: sessions.groups.filter((session) => ObserverCore.hasTokenUsageData(session.aggregateToken)).length,
    totalFiles: cacheStats.totalFiles || cacheStats.cachedFiles,
    reusedFiles: cacheStats.reusedFiles,
    unknownModels: costSummary.unknownModels,
    pricingVersion: tokenPricing.PRICING_VERSION,
  });
  dataQuality.oversizedLines = summary.oversizedLines;
  dataQuality.invalidLines = summary.invalidLines;
  dataQuality.parseCoverage = summary.totalLines ? Math.max(0, 100 * (1 - (summary.oversizedLines + summary.invalidLines) / summary.totalLines)) : null;
  const guardrails = buildGuardrails(tokenRanges, options.budgets || config.USAGE_BUDGETS);
  const toolCategories = ObserverCore.buildToolCategories(topTools);
  const usageStats = ObserverCore.buildUsageStatistics({
    sessions: sessions.groups,
    daily: [...summary.daily.entries()].map(([key, bucket]) => ({
      time: new Date(Number(key)).toISOString(),
      sessions: bucket?.sessions?.size || 0,
      sessionIds: [...(bucket?.sessions || new Set())],
      events: bucket?.events || 0,
      prompts: bucket?.prompts || 0,
      agentMessages: bucket?.agentMessages || 0,
      interactions: (bucket?.prompts || 0) + (bucket?.agentMessages || 0),
      toolCalls: bucket?.toolCalls || 0,
      tokens: bucket?.tokens || 0,
      estimatedUsd: bucket?.estimatedUsd || 0,
    })),
    hourly: [...summary.hourly.entries()].map(([key, bucket]) => ({
      time: new Date(Number(key)).toISOString(),
      sessions: bucket?.sessions?.size || 0,
      sessionIds: [...(bucket?.sessions || new Set())],
      events: bucket?.events || 0,
      prompts: bucket?.prompts || 0,
      agentMessages: bucket?.agentMessages || 0,
      interactions: (bucket?.prompts || 0) + (bucket?.agentMessages || 0),
      toolCalls: bucket?.toolCalls || 0,
      tokens: bucket?.tokens || 0,
      estimatedUsd: bucket?.estimatedUsd || 0,
    })),
    totalTokens: summary.usage.effectiveTotal,
    totalEvents: summary.eventsTotal,
  }, { nowMs });

  return {
    health: {
      eventsTotal: summary.eventsTotal,
      sessionsTotal: sessions.groups.length,
      platformCount: summary.platforms.size,
      modelCount: summary.models.size,
      firstEventAt: summary.firstEventAt,
      lastEventAt: summary.lastEventAt,
      alertEvents: summary.alerts.total,
      highTokenEvents: 0,
    },
    tokens: {
      input: summary.usage.input,
      inputTotal: summary.usage.inputTotal,
      output: summary.usage.output,
      total: summary.usage.total,
      cachedInput: summary.usage.cachedInput,
      cacheReadInput: summary.usage.cacheReadInput,
      cacheCreationInput: summary.usage.cacheCreationInput,
      reasoningOutput: summary.usage.reasoningOutput,
      effectiveTotal: summary.usage.effectiveTotal,
      cost: costSummary,
      windows: buildTokenWindows(summary, nowMs),
      byPlatform: platformShare,
      byModel: modelTokens,
      byWorkspace: workspaceTokens,
      topSessions,
    },
    tokenRanges,
    dataQuality,
    guardrails,
    alerts: {
      total: summary.alerts.total,
      byType: sortedValueEntries(summary.alerts.byType, "count"),
      byPlatform: sortedValueEntries(summary.alerts.byPlatform, "count"),
      recent: summary.alerts.recent,
    },
    tools: {
      totalCalls: totalToolCalls,
      totalResults: totalToolResults,
      topTools: topTools.slice(0, 20),
      categories: toolCategories,
    },
    workspaces: {
      total: summary.workspaces.size,
      topWorkspaces: workspaceChart.slice(0, 20),
    },
    charts: {
      hourly: buildHourlyChart(summary, nowMs, 24),
      daily: buildDailyChart(summary, nowMs, 30),
      dailySessions: buildDailySessionHeatmap(summary, nowMs, 365),
      platformShare,
      modelTokens,
      workspaceTokens: workspaceChart.slice(0, 10),
      alertTypes: sortedValueEntries(summary.alerts.byType, "count"),
    },
    traces: {
      traces: sessions.groups.length,
      spans: summary.eventsTotal,
      llmSpans: summary.traces.llmSpans,
      toolSpans: summary.traces.toolSpans,
      tokenSpans: summary.traces.tokenSpans,
      thinkingSpans: summary.traces.thinkingSpans,
      maxDepth: summary.traces.maxDepth,
    },
    usageStats,
    sessions,
    meta: {
      models: [...summary.models].sort(),
      types: [...summary.types].sort(),
      platforms: [...summary.platforms].sort(),
    },
    cache: cacheStats,
    memory: {
      retainedRawEvents: 0,
      cachedFileSummaries: cacheStats.cachedFiles,
    },
  };
}

function createSummaryStore(options = {}) {
  const fileCache = new Map();
  let lastSummary = null;
  let lastRecalculatedAt = "";
  let persistentCacheLoaded = false;
  let persistentCacheDirty = false;
  const cacheFile = options.cacheFile || "";
  const costSpeedTier = tokenPricing.normalizeSpeedTier(options.costSpeedTier);
  let pricingKey = "";
  const deps = {
    parsers: options.parsers || {},
    threadMeta: options.threadMeta || new Map(),
    costSpeedTier,
  };
  const now = typeof options.now === "function" ? options.now : () => Date.now();

  function loadPersistentCache() {
    if (persistentCacheLoaded || !cacheFile) return;
    persistentCacheLoaded = true;
    if (!fs.existsSync(cacheFile)) return;
    try {
      const payload = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (payload?.version !== SUMMARY_CACHE_VERSION || !payload.files || typeof payload.files !== "object") return;
      if (tokenPricing.normalizeSpeedTier(payload.costSpeedTier) !== costSpeedTier) return;
      if (payload.pricingKey !== pricingKey) return;
      lastRecalculatedAt = typeof payload.lastRecalculatedAt === "string" ? payload.lastRecalculatedAt : "";
      for (const [file, entry] of Object.entries(payload.files)) {
        const restored = deserializeCacheEntry(file, entry);
        if (restored) fileCache.set(file, restored);
      }
    } catch {
      // Ignore corrupt runtime cache; it will be rebuilt from source logs.
    }
  }

  function savePersistentCache() {
    if (!cacheFile || !persistentCacheDirty) return;
    persistentCacheDirty = false;
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      const tmpFile = `${cacheFile}.tmp`;
      const header = JSON.stringify({
        version: SUMMARY_CACHE_VERSION,
        pricingKey,
        costSpeedTier,
        savedAt: new Date(Number(now())).toISOString(),
        lastRecalculatedAt,
      });
      const fd = fs.openSync(tmpFile, "w", 0o600);
      try {
        fs.writeSync(fd, `${header.slice(0, -1)},"files":{`);
        let separator = "";
        for (const [file, entry] of fileCache) {
          fs.writeSync(fd, `${separator}${JSON.stringify(file)}:${JSON.stringify(serializeCacheEntry(entry))}`);
          separator = ",";
        }
        fs.writeSync(fd, "}}");
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmpFile, cacheFile);
    } catch {
      persistentCacheDirty = true;
    }
  }

  function invalidate() {
    lastSummary = null;
  }

  function clear() {
    fileCache.clear();
    lastSummary = null;
    lastRecalculatedAt = "";
    persistentCacheLoaded = true;
    persistentCacheDirty = false;
    if (cacheFile) {
      try {
        fs.unlinkSync(cacheFile);
      } catch {
        // Runtime cache may not exist.
      }
    }
  }

  function rebuild(input = {}) {
    // Keep the previous on-disk snapshot until the replacement is complete.
    fileCache.clear();
    lastSummary = null;
    persistentCacheLoaded = true;
    lastRecalculatedAt = new Date(Number(now())).toISOString();
    persistentCacheDirty = true;
    return getSummary(input);
  }

  function getSummary(input = {}) {
    const nextPricingKey = `${tokenPricing.PRICING_VERSION}:${options.loadPrices?.() || "builtin"}`;
    if (pricingKey && pricingKey !== nextPricingKey) { fileCache.clear(); lastSummary = null; persistentCacheDirty = true; }
    pricingKey = nextPricingKey;
    loadPersistentCache();
    const records = normalizeFiles(input.files);
    const runDeps = {
      ...deps,
      threadMeta: input.threadMeta || deps.threadMeta || new Map(),
    };
    const liveFiles = new Set(records.map((record) => record.file));
    for (const cachedFile of fileCache.keys()) {
      if (!liveFiles.has(cachedFile)) {
        fileCache.delete(cachedFile);
        persistentCacheDirty = true;
      }
    }

    let scannedFiles = 0;
    let reusedFiles = 0;
    let incrementalFiles = 0;
    const aggregate = createFileSummary("aggregate", "aggregate");
    aggregate.costSpeedTier = costSpeedTier;

    for (const record of records) {
      options.onProgress?.({ completed: scannedFiles + reusedFiles, total: records.length, phase: "summaries" });
      const cached = fileCache.get(record.file);
      if (cached?.signature === record.signature) {
        reusedFiles += 1;
        mergeSummary(aggregate, cached.summary);
        continue;
      }
      const parsed = canAppendFileSummary(cached, record)
        ? appendFileSummary(record, cached, runDeps)
        : parseFileSummary(record, runDeps);
      scannedFiles += 1;
      if (parsed.incremental) incrementalFiles += 1;
      fileCache.set(record.file, {
        signature: record.signature,
        size: record.size,
        mtimeMs: record.mtimeMs,
        summary: parsed.summary,
        context: parsed.context,
        lineCount: parsed.lineCount,
        tailBuffer: parsed.tailBuffer,
        endedWithNewline: parsed.endedWithNewline,
        appendGuard: fileAppendGuard(record.file, record.size),
      });
      persistentCacheDirty = true;
      mergeSummary(aggregate, parsed.summary);
    }

    const cacheStats = {
      totalFiles: records.length,
      scannedFiles,
      reusedFiles,
      cachedFiles: fileCache.size,
      incrementalFiles,
      lastRecalculatedAt,
    };
    lastSummary = buildPublicSummary(aggregate, cacheStats, {
      nowMs: Number(now()),
      threadMeta: runDeps.threadMeta,
    });
    lastSummary.provenance = { parserVersion: SUMMARY_CACHE_VERSION, pricingVersion: pricingKey,
      sourceCount: records.length, oversizedLines: aggregate.oversizedLines, invalidLines: aggregate.invalidLines,
      files: records.slice(0, 200).map((record) => ({ file: record.file, signature: record.signature, bytes: record.size,
        tokens: fileCache.get(record.file)?.summary?.usage?.effectiveTotal || 0 })), filesTruncated: records.length > 200 };
    savePersistentCache();
    return lastSummary;
  }

  function getLastSummary() {
    return lastSummary;
  }

  function getSourceFilesForSession(sessionId, input = {}) {
    const current = lastSummary || getSummary(input);
    const session = (current.sessions?.groups || []).find((item) => item.sessionId === sessionId);
    return session?.sourceFiles || [];
  }

  function resolveSessionIdentifier(sessionId, input = {}) {
    const needle = String(sessionId || "").trim();
    if (!needle) return "";
    const current = lastSummary || getSummary(input);
    const sessionIds = (current.sessions?.groups || []).map((item) => item.sessionId).filter(Boolean);
    if (sessionIds.includes(needle)) return needle;
    const matches = sessionIds.filter((id) => id.startsWith(needle));
    return matches.length === 1 ? matches[0] : needle;
  }

  return {
    clear,
    getLastSummary,
    getSourceFilesForSession,
    getSummary,
    invalidate,
    rebuild,
    resolveSessionIdentifier,
  };
}

module.exports = {
  createSummaryStore,
};
