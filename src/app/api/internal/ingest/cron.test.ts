import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import type { IngestionStatus, Source } from "@/features/fortune/domain";
import * as database from "@/db/client";
import { CRON_ATTEMPTS, createCronHandler } from "@/app/api/internal/ingest/handler";
import { GET, HEAD } from "@/app/api/internal/ingest/route";

const fixedNow = () => new Date("2026-08-25T20:15:00Z");

function cronRequest(schedule: string | undefined, secret = "cron-secret") {
  const headers: Record<string, string> = { authorization: `Bearer ${secret}` };
  if (schedule !== undefined) headers["x-vercel-cron-schedule"] = schedule;
  return new Request("http://test/api/internal/ingest", { method: "GET", headers });
}

function result(source: Source, status: IngestionStatus) {
  return {
    source, targetDate: "2026-08-26", status,
    sourceDate: "2026-08-26", runId: `${source}-run-1`, errorCode: null,
  } as const;
}

describe("GET /api/internal/ingest (Vercel cron)", () => {
  it("schedules one Vercel cron per JST morning hour, matching the handler's attempt map", () => {
    const config = JSON.parse(readFileSync("vercel.json", "utf8")) as {
      regions: string[]; crons: { path: string; schedule: string }[];
    };
    expect(config.regions).toEqual(["hnd1"]);
    expect(config.crons).toEqual([
      { path: "/api/internal/ingest", schedule: "0 20 * * *" },
      { path: "/api/internal/ingest", schedule: "0 21 * * *" },
      { path: "/api/internal/ingest", schedule: "0 22 * * *" },
      { path: "/api/internal/ingest", schedule: "0 23 * * *" },
    ]);
    expect(Object.keys(CRON_ATTEMPTS).sort()).toEqual(config.crons.map((cron) => cron.schedule).sort());
  });

  it("rejects unauthorized cron calls at the exported handler without database configuration", async () => {
    vi.stubEnv("DATABASE_URL", undefined);
    vi.stubEnv("CRON_SECRET", "cron-secret");
    vi.stubEnv("INGEST_SECRET", "ingest-secret");
    const getDb = vi.spyOn(database, "getDb");
    try {
      for (const secret of ["wrong", "ingest-secret"]) {
        const response = await GET(cronRequest("0 20 * * *", secret));
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: "unauthorized" });
      }
      expect((await GET(new Request("http://test/api/internal/ingest"))).status).toBe(401);
      vi.stubEnv("CRON_SECRET", undefined);
      expect((await GET(cronRequest("0 20 * * *", ""))).status).toBe(401);
      expect(getDb).not.toHaveBeenCalled();
    } finally {
      getDb.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("rejects unknown schedules at the exported handler before initializing the database", async () => {
    vi.stubEnv("CRON_SECRET", "cron-secret");
    vi.stubEnv("DATABASE_URL", undefined);
    const getDb = vi.spyOn(database, "getDb");
    try {
      for (const schedule of [undefined, "toString", "__proto__", "* * * * *"]) {
        expect((await GET(cronRequest(schedule))).status).toBe(400);
      }
      expect(getDb).not.toHaveBeenCalled();
    } finally {
      getDb.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("rejects HEAD instead of running the mutating GET handler", () => {
    expect(HEAD().status).toBe(405);
  });

  it("maps each schedule to its attempt and ingests all sources without force", async () => {
    for (const [schedule, attempt] of Object.entries(CRON_ATTEMPTS)) {
      const ingest = vi.fn(async ({ source }: { source: Source }) => result(source, "success"));
      const handler = createCronHandler({ ingest, now: fixedNow, secret: "cron-secret" });
      const response = await handler(cronRequest(schedule));
      expect(response.status).toBe(200);
      expect(ingest).toHaveBeenNthCalledWith(1, { source: "ohaasa", targetDate: "2026-08-26", attempt, force: false });
      expect(ingest).toHaveBeenNthCalledWith(2, { source: "gogo", targetDate: "2026-08-26", attempt, force: false });
    }
    expect(CRON_ATTEMPTS).toEqual({
      "0 20 * * *": "primary", "0 21 * * *": "retry_1", "0 22 * * *": "retry_2", "0 23 * * *": "final",
    });
  });

  it("does not accept query overrides for force, source, attempt, or target date", async () => {
    const ingest = vi.fn(async ({ source }: { source: Source }) => result(source, "success"));
    const handler = createCronHandler({ ingest, now: fixedNow, secret: "cron-secret" });
    const request = new Request(
      "http://test/api/internal/ingest?force=true&source=gogo&attempt=backfill&targetDate=2000-01-01",
      { headers: cronRequest("0 20 * * *").headers },
    );
    expect((await handler(request)).status).toBe(200);
    expect(ingest).toHaveBeenCalledTimes(2);
    for (const source of ["ohaasa", "gogo"]) {
      expect(ingest).toHaveBeenCalledWith({ source, targetDate: "2026-08-26", attempt: "primary", force: false });
    }
  });

  it("rejects missing or unknown schedules before ingesting", async () => {
    const ingest = vi.fn();
    const handler = createCronHandler({ ingest, now: fixedNow, secret: "cron-secret" });
    for (const schedule of [undefined, "* * * * *", "0 20 * * 1", "toString", "__proto__"]) {
      expect((await handler(cronRequest(schedule))).status).toBe(400);
    }
    expect(ingest).not.toHaveBeenCalled();
  });

  it("returns 424 when the final cron leaves a source unresolved", async () => {
    const ingest = vi.fn(async ({ source }: { source: Source }) => result(source, source === "gogo" ? "stale" : "success"));
    const handler = createCronHandler({ ingest, now: fixedNow, secret: "cron-secret" });
    expect((await handler(cronRequest("0 23 * * *"))).status).toBe(424);
  });
});
