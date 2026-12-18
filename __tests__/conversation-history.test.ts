import { afterEach, describe, expect, it, vi } from "vitest";
import { hasEarlierMessages } from "@/lib/meta/client";

const NOW = new Date("2026-12-18T12:00:00Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

function answer(body: unknown, status = 200) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
}

const check = () => hasEarlierMessages("token", "ig_1", "DemoShop", "user_1", NOW);

afterEach(() => vi.unstubAllGlobals());

describe("hasEarlierMessages", () => {
  it("asks for this person's conversation only", async () => {
    answer({ data: [] });
    await check();
    const url = new URL(String(vi.mocked(fetch).mock.calls[0][0]));
    expect(url.pathname).toMatch(/\/ig_1\/conversations$/);
    expect(url.searchParams.get("user_id")).toBe("user_1");
  });

  it("is false with no conversation yet", async () => {
    answer({ data: [] });
    expect(await check()).toBe(false);
  });

  it("is false for two quick first messages from a new person", async () => {
    answer({
      data: [{ messages: { data: [
        { from: { id: "user_1", username: "ana" }, created_time: minutesAgo(0) },
        { from: { id: "user_1", username: "ana" }, created_time: minutesAgo(1) },
      ] } }],
    });
    expect(await check()).toBe(false);
  });

  it("is true once the account has written to them", async () => {
    answer({ data: [{ messages: { data: [
      { from: { id: "user_1" }, created_time: minutesAgo(0) },
      { from: { username: "demoshop" }, created_time: minutesAgo(2) },
    ] } }] });
    expect(await check()).toBe(true);
  });

  it("is true for an old message", async () => {
    answer({ data: [{ messages: { data: [
      { from: { id: "user_1" }, created_time: minutesAgo(0) },
      { from: { id: "user_1" }, created_time: minutesAgo(180) },
    ] } }] });
    expect(await check()).toBe(true);
  });

  it("is null when Instagram does not answer or answers oddly", async () => {
    answer({ error: { message: "nope" } }, 400);
    expect(await check()).toBeNull();
    answer({ data: [{ id: "c1" }] });
    expect(await check()).toBeNull();
  });
});
