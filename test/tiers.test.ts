import { describe, expect, it } from "vitest";
import { UsageMeter, dayIn } from "../src/access/meter.js";
import { stripLiturgicalText, toolAllowed, upgradeMessage } from "../src/access/tiers.js";
import { MemoryOAuthStore } from "../src/auth/memoryStore.js";
import { loadTiersEnv } from "../src/auth/env.js";

describe("tool access by tier", () => {
  it("keeps the calendar, readings and celebrations free", () => {
    for (const tool of ["get_liturgical_day", "get_readings", "get_calendar_month", "get_celebration"]) {
      expect(toolAllowed("free", tool)).toBe(true);
    }
  });

  it("puts the full office and the year tools behind Ordo+", () => {
    for (const tool of ["get_daily_office", "get_year_overview", "get_lectionary_cycle", "compare_prayer_books"]) {
      expect(toolAllowed("free", tool)).toBe(false);
      expect(toolAllowed("ordo_plus", tool)).toBe(true);
      expect(toolAllowed("plan", tool)).toBe(true);
    }
  });

  it("names the office when the office is what was asked for", () => {
    expect(upgradeMessage("get_daily_office")).toContain("O ofício completo faz parte do Ordo+.");
    expect(upgradeMessage("compare_prayer_books")).toContain("Este recurso faz parte do Ordo+.");
  });
});

describe("liturgical text on the free tier", () => {
  it("removes collects at any depth and says so", () => {
    const { value, stripped } = stripLiturgicalText({
      season: "Advento",
      collects: [{ texto: "Ó Deus" }],
      celebration: { name: "Santo André", collects: "…" },
    });
    expect(stripped).toBe(true);
    expect(value).toMatchObject({ season: "Advento", celebration: { name: "Santo André" } });
    expect(JSON.stringify(value)).not.toContain("Ó Deus");
    expect((value as { liturgicalText: string }).liturgicalText).toContain("Ordo+");
  });

  it("leaves an answer without text untouched", () => {
    const { value, stripped } = stripLiturgicalText({ readings: { gospel: { reference: "Mt 1" } } });
    expect(stripped).toBe(false);
    expect(value).toEqual({ readings: { gospel: { reference: "Mt 1" } } });
  });
});

describe("usage meter", () => {
  it("stops a free account after 10 calls in a minute", async () => {
    let now = Date.UTC(2026, 11, 14, 15, 0, 0);
    const meter = new UsageMeter(new MemoryOAuthStore(), "America/Sao_Paulo", () => now);
    for (let i = 0; i < 10; i += 1) expect((await meter.consume("id-1", "free")).ok).toBe(true);
    const blocked = await meter.consume("id-1", "free");
    expect(blocked).toMatchObject({ ok: false, reason: "minute" });

    now += 61_000;
    expect((await meter.consume("id-1", "free")).ok).toBe(true);
  });

  it("stops a free account after 50 calls in a day, and lets it back the next day", async () => {
    let now = Date.UTC(2026, 11, 14, 12, 0, 0);
    const meter = new UsageMeter(new MemoryOAuthStore(), "America/Sao_Paulo", () => now);
    for (let i = 0; i < 50; i += 1) {
      now += 10_000; // stay under the per-minute window
      expect((await meter.consume("id-1", "free")).ok).toBe(true);
    }
    now += 10_000;
    const blocked = await meter.consume("id-1", "free");
    expect(blocked).toMatchObject({ ok: false, reason: "day" });
    if (!blocked.ok) expect(blocked.message).toContain("Elas voltam amanhã");

    now = Date.UTC(2026, 11, 15, 12, 0, 0);
    expect((await meter.consume("id-1", "free")).ok).toBe(true);
  });

  it("counts accounts apart", async () => {
    const meter = new UsageMeter(new MemoryOAuthStore());
    for (let i = 0; i < 10; i += 1) await meter.consume("id-1", "free");
    expect((await meter.consume("id-2", "free")).ok).toBe(true);
  });

  it("gives Ordo+ 60 calls a minute", async () => {
    const meter = new UsageMeter(new MemoryOAuthStore(), "America/Sao_Paulo", () => 1_000_000);
    for (let i = 0; i < 60; i += 1) expect((await meter.consume("id-1", "ordo_plus")).ok).toBe(true);
    expect((await meter.consume("id-1", "ordo_plus")).ok).toBe(false);
  });

  it("starts the day at midnight in São Paulo", () => {
    // 02:00 UTC on the 15th is still the 14th in São Paulo (UTC-3).
    expect(dayIn("America/Sao_Paulo", Date.UTC(2026, 11, 15, 2, 0, 0))).toBe("2026-12-14");
  });
});

describe("tier configuration", () => {
  it("is off without either secret", () => {
    expect(loadTiersEnv({})).toBeUndefined();
  });

  it("stays off with half a configuration, instead of stopping the server", () => {
    expect(loadTiersEnv({ MCP_SERVER_KEY: "secret" })).toBeUndefined();
    expect(loadTiersEnv({ ESTEVAO_MCP_SERVICE_KEY: `estevao_${"d".repeat(48)}` })).toBeUndefined();
  });

  it("reads both secrets and the optional trusted-server key", () => {
    const serviceKey = `estevao_${"d".repeat(48)}`;
    expect(
      loadTiersEnv({ MCP_SERVER_KEY: "secret", ESTEVAO_MCP_SERVICE_KEY: serviceKey, ESTEVAO_TRUSTED_SERVER_KEY: "t" }),
    ).toEqual({ serverKey: "secret", serviceKey, trustedServerKey: "t" });
  });
});
