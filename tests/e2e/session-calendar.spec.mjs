import { test, expect } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("open a day from the calendar, reload its conversation, and expand to the full session", async ({ page, request }) => {
  const { codex } = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), "observer-e2e-live-8878.json"), "utf8"));
  const sessionId = "bbbbbbbb-2222-4222-8222-222222222222";
  const file = path.join(codex, `rollout-${sessionId}.jsonl`);
  const date = new Date();
  date.setHours(12, 0, 0, 0);
  const stamp = (daysAgo) => {
    const value = new Date(date);
    value.setDate(value.getDate() - daysAgo);
    return value;
  };
  const first = stamp(37), gap = stamp(36), last = stamp(35);
  const key = (value) => value.toLocaleDateString("sv-SE");
  const message = (time, text) => ({ timestamp: time.toISOString(), type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
  const rows = [
    { timestamp: first.toISOString(), type: "session_meta", payload: { id: sessionId, cwd: "/calendar-demo", title: "跨日验收" } },
    message(first, "首日的对话记录"), message(last, "末日的对话记录"),
  ];
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  try {
    await request.post("/api/observability/recalculate", { headers: { "X-Observer-Request": "1" } });
    await page.goto("/?tab=overview");
    await expect(page.getByTestId("live-speed-panel")).toBeVisible();
    await expect(page.getByRole("gridcell")).toHaveCount(0);
    await page.getByRole("button", { name: "历史分析" }).click();
    await expect(page.getByTestId("live-speed-panel")).toHaveCount(0);
    await expect(page.locator(`[data-day="${key(gap)}"]`)).toBeDisabled();
    await page.locator(`[data-day="${key(first)}"]`).click();
    await expect(page.getByLabel("活动日期")).toHaveValue(key(first));
    await expect(page.locator(".session-row")).toHaveCount(1);
    await page.locator(".session-row__main").click();
    await expect(page.locator(".session-chat-turn")).toContainText("首日的对话记录");
    await expect(page.locator(".session-detail-tab-toolbar")).toContainText("1 次提问");
    await expect(page.locator(".session-chat-turn")).not.toContainText("末日的对话记录");
    await page.reload();
    await expect(page.getByLabel("活动日期")).toHaveValue(key(first));
    await expect(page.locator(".session-chat-turn")).toContainText("首日的对话记录");
    await page.getByRole("button", { name: "查看全部日期" }).click();
    await expect(page.locator(".session-chat-turn").filter({ hasText: "末日的对话记录" })).toBeVisible();
    await page.getByLabel("活动日期").fill(key(gap));
    await expect(page.getByText("当天没有符合条件的会话")).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByLabel("活动日期").fill(key(last));
    await page.locator(".session-row__main").click();
    await expect(page.locator(".session-chat-turn")).toContainText("末日的对话记录");
    await page.getByRole("button", { name: "返回会话列表" }).click();
    await expect(page.getByLabel("活动日期")).toHaveValue(key(last));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  } finally {
    fs.rmSync(file, { force: true });
    await request.post("/api/observability/recalculate", { headers: { "X-Observer-Request": "1" } });
  }
});
