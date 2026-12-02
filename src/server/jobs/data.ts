import "server-only";
import { z } from "zod";
import { getAdminStore } from "@/server/admin/store";
import { buildCreditCoverage, closingLeagueDays, marketsForRequest, resolveOddsMarkets, shouldDropTennis, type UsageCreditRow } from "@/server/budget/coverage";
import { thresholdsForGroup } from "@/server/domain/odds/evaluate";
import { selectDay, type AsymmetryMarket } from "@/server/domain/selection";
import { isSportGroup, LEAGUE_CATALOG, MARKETS, type AdminSettings, type Market } from "@/server/domain/settings";
import { appBaseUrl, enqueueJob } from "@/server/integrations/qstash/enqueue";
import { ensureDataSchedules } from "@/server/integrations/qstash/schedules";
import { fetchLeagueOdds, fetchSportEvents, fetchSports, fetchSportScores, oddsApiMode } from "@/server/integrations/odds-api/client";
import { mapOddsEvents, mapScores, type OddsEvent } from "@/server/integrations/odds-api/schema";
import { scheduleModelFollowups } from "@/server/jobs/ai";
import { refreshPublicBoard } from "@/server/stats/refresh";
import { evaluateLeague } from "@/server/jobs/evaluate";
import { JobInputError } from "@/server/jobs/errors";
import { oddsRequestCost, planDay, scoreRefreshCalls, scoresRequestCost } from "@/server/jobs/plan";
import {
  budgetAllows,
  enabledLeagues,
  findCachedCall,
  hasUnsettledScores,
  markScoresMissing,
  listMonthUsage,
  listPlanEvents,
  loadLatestOdds,
  rememberCall,
  replaceJobEvaluations,
  saveOdds,
  saveScores,
  saveSports,
  saveUpcomingEvents,
} from "@/server/jobs/persist";
import { runJob, type JobOutcome } from "@/server/jobs/runner";
import { runSettle } from "@/server/jobs/settle";
import { isoWeekKey, mskDate, sixHourBucket } from "@/server/jobs/time";

const SCORE_DAYS_FROM = 3;

const paidSchema = z.object({
  sportKey: z.string().regex(/^[a-z0-9_]{3,80}$/),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  purpose: z.enum(["opening", "closing", "retry", "prestart", "midday"]),
  markets: z.array(z.enum(MARKETS)).optional(),
});

export async function runSyncSports(payload: unknown, now: Date): Promise<JobOutcome> {
  return runJob({
    job: "sync-sports",
    idempotencyKey: `sync-sports:${isoWeekKey(mskDate(now))}`,
    payload,
    now,
    work: async () => {
      const result = await fetchSports({ catalogKeys: LEAGUE_CATALOG.map((league) => league.key) });
      if (!result.ok) throw new Error(result.error ?? "odds_failed");
      const present = new Set(result.data.map((sport) => sport.key));
      const missing = LEAGUE_CATALOG.filter((league) => !present.has(league.key)).map((league) => ({
        ...league,
        active: false,
      }));
      await saveSports([...result.data, ...missing]);
      await rememberCall({
        endpoint: result.endpoint,
        sportKey: null,
        day: mskDate(now),
        purpose: "sync-sports",
        cost: chargedCost(result.mocked, result.lastCost, 0),
        remaining: result.remaining,
        used: result.used,
        params: { day: mskDate(now) },
        body: result.raw,
      });
      const schedules = await registerSchedules();
      return { status: "done", detail: { sports: result.data.length + missing.length, schedules } };
    },
  });
}

export async function runSyncEvents(payload: unknown, now: Date): Promise<JobOutcome> {
  return runJob({
    job: "sync-events",
    idempotencyKey: `sync-events:${sixHourBucket(now)}`,
    payload,
    now,
    work: async () => {
      const leagues = await enabledLeagues();
      let count = 0;
      for (const league of leagues) {
        const result = await fetchSportEvents({ sportKey: league.key });
        if (!result.ok) throw new Error(result.error ?? "odds_failed");
        await saveUpcomingEvents(result.data);
        count += result.data.length;
        await rememberCall({
          endpoint: result.endpoint,
          sportKey: league.key,
          day: mskDate(now),
          purpose: "sync-events",
          cost: chargedCost(result.mocked, result.lastCost, 0),
          remaining: result.remaining,
          used: result.used,
          params: { sportKey: league.key, day: mskDate(now), purpose: "sync-events" },
          body: result.raw,
        });
      }
      return { status: "done", detail: { leagues: leagues.length, events: count } };
    },
  });
}

export async function runPlanDay(payload: unknown, now: Date): Promise<JobOutcome> {
  return runJob({
    job: "plan-day",
    idempotencyKey: `plan-day:${mskDate(now)}`,
    payload,
    now,
    work: async () => {
      const leagues = await enabledLeagues();
      const settings = await getAdminStore().getSettings();
      const stored = await listPlanEvents();
      const coverage = await creditCoverage(settings, stored, now);
      const schedules = await registerSchedules();
      const calls = planDay({
        now,
        leagues,
        coverage,
        window: {
          minHours: settings.selection.windowMinHours,
          maxHours: settings.selection.windowMaxHours,
        },
        events: stored.map((event) => ({
          sportKey: event.sportKey,
          commenceTime: event.commenceTime.toISOString(),
          status: event.status,
        })),
      });
      for (const call of calls) {
        const queued = await enqueueJob(
          call.job,
          { sportKey: call.sportKey, day: call.day, purpose: call.purpose, ...(call.markets ? { markets: call.markets } : {}) },
          {
            notBefore: call.notBefore,
            deduplicationId: `${call.job}-${call.sportKey}-${call.day}-${call.purpose}`,
          },
        );
        if (!queued.ok) throw new Error(queued.reason);
      }
      return {
        status: "done",
        detail: { calls: calls.length, schedules },
      };
    },
  });
}

export async function runRefreshScores(payload: unknown, now: Date): Promise<JobOutcome> {
  return runJob({
    job: "refresh-scores",
    idempotencyKey: `refresh-scores:${mskDate(now)}`,
    payload,
    now,
    work: async () => {
      const leagues = await enabledLeagues();
      const stored = await listPlanEvents();
      const calls = scoreRefreshCalls({
        now,
        leagues,
        events: stored.map((event) => ({
          sportKey: event.sportKey,
          commenceTime: event.commenceTime.toISOString(),
          status: event.status,
        })),
      });
      for (const call of calls) {
        const queued = await enqueueJob(
          call.job,
          { sportKey: call.sportKey, day: call.day, purpose: call.purpose },
          {
            notBefore: call.notBefore,
            deduplicationId: `${call.job}-${call.sportKey}-${call.day}-${call.purpose}`,
          },
        );
        if (!queued.ok) throw new Error(queued.reason);
      }
      return { status: "done", detail: { calls: calls.length } };
    },
  });
}

export async function runFetchOdds(payload: unknown, now: Date): Promise<JobOutcome> {
  const parsed = paidSchema.safeParse(payload);
  if (!parsed.success || parsed.data.purpose !== "opening") throw new JobInputError("invalid_payload");
  const { sportKey, day, purpose } = parsed.data;
  return runJob({
    job: "fetch-odds",
    idempotencyKey: `fetch-odds:${sportKey}:${day}:${purpose}`,
    payload,
    now,
    work: () => fetchOddsWork(sportKey, day, purpose, now, parsed.data.markets, false),
  });
}

export async function runFetchClosingOdds(payload: unknown, now: Date): Promise<JobOutcome> {
  const parsed = paidSchema.safeParse(payload);
  if (!parsed.success || parsed.data.purpose !== "prestart") throw new JobInputError("invalid_payload");
  const { sportKey, day, purpose, markets } = parsed.data;
  return runJob({
    job: "fetch-closing-odds",
    idempotencyKey: `fetch-closing-odds:${sportKey}:${day}:${purpose}`,
    payload,
    now,
    work: () => fetchOddsWork(sportKey, day, purpose, now, markets, true),
  });
}

export async function runFetchScores(payload: unknown, now: Date): Promise<JobOutcome> {
  const parsed = paidSchema.safeParse(payload);
  if (!parsed.success || (parsed.data.purpose !== "closing" && parsed.data.purpose !== "retry" && parsed.data.purpose !== "midday")) throw new JobInputError("invalid_payload");
  const { sportKey, day, purpose } = parsed.data;
  return runJob({
    job: "fetch-scores",
    idempotencyKey: `fetch-scores:${sportKey}:${day}:${purpose}`,
    payload,
    now,
    work: () => fetchScoresWork(sportKey, day, purpose, now),
  });
}

async function fetchOddsWork(
  sportKey: string,
  day: string,
  purpose: string,
  now: Date,
  planned: Market[] | undefined,
  closing: boolean,
): Promise<JobOutcome> {
  const settings = await getAdminStore().getSettings();
  const league = (await enabledLeagues()).find((item) => item.key === sportKey);
  if (!league) return { status: "skipped", detail: { reason: "league_disabled" } };
  const coverage = await creditCoverage(settings, await listPlanEvents(), now);
  const live = marketsForRequest(coverage);
  if (sportKey.startsWith("tennis_") && shouldDropTennis(coverage, live)) {
    return { status: "skipped", detail: { reason: "tennis_budget" } };
  }
  const markets = resolveOddsMarkets(settings.markets, planned, live);
  if (markets.length === 0) return { status: "skipped", detail: { reason: "no_markets" } };
  if (closing && !closingLeagueDays(coverage, markets, day).some((item) => item.sportKey === sportKey)) {
    return { status: "skipped", detail: { reason: "closing_budget" } };
  }
  const endpoint = `GET /v4/sports/${sportKey}/odds`;
  const cached = await findCachedCall({ endpoint, sportKey, day, purpose });
  if (cached) {
    await saveOdds(eventsForMarkets(mapOddsEvents(cached.body).events, markets), now, { closing });
    if (!closing) await followWithModel(sportKey, day, now);
    return { status: "skipped", detail: { reason: "duplicate_request" } };
  }

  const expected = oddsRequestCost(markets);
  if (oddsApiMode() !== "mock") {
    const allowed = await budgetAllows({
      cost: expected,
      task: "other",
      now,
      monthlyLimit: settings.monthlyCreditLimit,
      reserveCredits: settings.reserveCredits,
      sportKey,
      endpoint,
    });
    if (!allowed.ok) return { status: "skipped", detail: { reason: allowed.reason } };
  }

  const result = await fetchLeagueOdds({ sportKey, region: settings.region, markets });
  if (!result.ok) throw new Error(result.error ?? "odds_failed");
  const cost = chargedCost(result.mocked, result.lastCost, expected);
  await rememberCall({
    endpoint,
    sportKey,
    day,
    purpose,
    cost,
    remaining: result.remaining,
    used: result.used,
    params: { sportKey, day, purpose, region: settings.region, markets },
    body: result.raw,
  });
  await saveOdds(result.events, now, { closing });
  if (!closing) await followWithModel(sportKey, day, now);
  return { status: "done", detail: { events: result.events.length, cost, markets } };
}

const evaluateSchema = z.object({
  sportKey: z.string().regex(/^[a-z0-9_]{3,80}$/),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

export async function runEvaluateModel(payload: unknown, now: Date): Promise<JobOutcome> {
  const parsed = evaluateSchema.safeParse(payload);
  if (!parsed.success) throw new JobInputError("invalid_payload");
  const { sportKey, day } = parsed.data;
  return runJob({
    job: "evaluate-model",
    idempotencyKey: `evaluate-model:${sportKey}:${day}`,
    payload,
    now,
    work: () => evaluateModelWork(sportKey, day, now),
  });
}

async function evaluateModelWork(sportKey: string, day: string, now: Date): Promise<JobOutcome> {
  const settings = await getAdminStore().getSettings();
  const league = (await enabledLeagues()).find((item) => item.key === sportKey);
  if (!league || !isSportGroup(league.group)) return { status: "skipped", detail: { reason: "league_disabled" } };
  const loaded = await loadLatestOdds(sportKey);
  if (loaded.length === 0) return { status: "skipped", detail: { reason: "no_odds" } };

  const rows = evaluateLeague({
    events: loaded,
    thresholds: thresholdsForGroup(league.group, settings.thresholds),
    aiPick: {
      oddsMin: settings.aiPick.oddsMin,
      oddsMax: settings.aiPick.oddsMax,
      minEv: settings.aiPick.minEv,
      shortlistSize: settings.aiPick.shortlistSize,
    },
  });
  const selected = selectDay({
    now,
    events: loaded.map((event) => ({
      eventId: event.id,
      sportKey,
      home: event.home,
      away: event.away,
      commenceTime: event.commenceTime,
      outcomes: rows.flatMap((row) => {
        if (row.eventId !== event.id || !isAsymmetryMarket(row.market)) return [];
        return [{ market: row.market, selection: row.outcome, point: row.point, probability: row.consensusProb }];
      }),
    })),
    window: {
      minHours: settings.selection.windowMinHours,
      maxHours: settings.selection.windowMaxHours,
    },
    range: { min: settings.selection.probMin, max: settings.selection.probMax },
    leagueQuota: settings.selection.leagueQuota,
    voteWindow: { startHour: settings.selection.voteWindowStart, endHour: settings.selection.voteWindowEnd },
  });
  const selectedById = new Map(selected.map((event) => [event.eventId, event]));
  const stamped = rows.map((row) => {
    const pick = selectedById.get(row.eventId);
    return pick
      ? { ...row, asymmetryScore: pick.asymmetryScore, asymmetryMarket: pick.asymmetryMarket, voteTime: pick.voteTime }
      : row;
  });
  const stored = await replaceJobEvaluations(loaded.map((event) => event.id), stamped, now);
  if (settings.aiPick.enabled) {
    for (const event of selected) {
      const queued = await enqueueJob(
        "ai-research",
        { eventId: event.eventId, day },
        { notBefore: event.voteTime, deduplicationId: `ai-research-${event.eventId}-${day}` },
      );
      if (!queued.ok && queued.reason !== "scheduler_unconfigured") throw new Error(queued.reason);
    }
  }
  await scheduleModelFollowups({
    rows: stored,
    day,
    now,
    aiPickEnabled: settings.aiPick.enabled,
    models: settings.aiPick.models,
    thresholds: {
      voteMin: settings.selection.dataScoreThreshold,
      lowConfidenceMin: settings.selection.dataScoreLowConf,
    },
  });
  refreshPublicBoard();
  return {
    status: "done",
    detail: {
      events: loaded.length,
      rows: rows.length,
      candidates: rows.filter((row) => row.isCandidate).length,
      selected: selected.length,
      nearMisses: rows.filter((row) => row.nearMiss).length,
    },
  };
}

async function followWithModel(sportKey: string, day: string, now: Date) {
  if (appBaseUrl()?.startsWith("https://")) {
    const queued = await enqueueJob(
      "evaluate-model",
      { sportKey, day },
      { deduplicationId: `evaluate-model-${sportKey}-${day}` },
    );
    if (queued.ok || queued.reason !== "scheduler_unconfigured") {
      if (!queued.ok) throw new Error(queued.reason);
      return;
    }
  }
  await runEvaluateModel({ sportKey, day }, now);
}

async function fetchScoresWork(sportKey: string, day: string, purpose: string, now: Date): Promise<JobOutcome> {
  const settings = await getAdminStore().getSettings();
  const league = (await enabledLeagues()).find((item) => item.key === sportKey);
  if (!league) return { status: "skipped", detail: { reason: "league_disabled" } };
  const endpoint = `GET /v4/sports/${sportKey}/scores`;
  const cached = await findCachedCall({ endpoint, sportKey, day, purpose });
  if (cached) {
    const mapped = mapScores(cached.body);
    if (mapped.valid) {
      await saveScores(mapped.events, now);
      await markScoresMissing(sportKey, mapped.events.map((event) => event.id), now);
      await followWithSettle(sportKey, day, purpose, now);
    }
    return { status: "skipped", detail: { reason: "duplicate_request" } };
  }
  if (!(await hasUnsettledScores(sportKey, now))) {
    return { status: "skipped", detail: { reason: "no_events" } };
  }

  const expected = scoresRequestCost(SCORE_DAYS_FROM);
  if (oddsApiMode() !== "mock") {
    const allowed = await budgetAllows({
      cost: expected,
      task: "scores",
      now,
      monthlyLimit: settings.monthlyCreditLimit,
      reserveCredits: settings.reserveCredits,
      sportKey,
      endpoint,
    });
    if (!allowed.ok) return { status: "skipped", detail: { reason: allowed.reason } };
  }

  const result = await fetchSportScores({ sportKey, daysFrom: SCORE_DAYS_FROM });
  if (!result.ok) throw new Error(result.error ?? "odds_failed");
  const cost = chargedCost(result.mocked, result.lastCost, expected);
  await rememberCall({
    endpoint,
    sportKey,
    day,
    purpose,
    cost,
    remaining: result.remaining,
    used: result.used,
    params: { sportKey, day, purpose, daysFrom: SCORE_DAYS_FROM },
    body: result.raw,
  });
  await saveScores(result.data, now);
  await markScoresMissing(sportKey, result.data.map((event) => event.id), now);
  await followWithSettle(sportKey, day, purpose, now);
  return { status: "done", detail: { events: result.data.length, cost } };
}

async function followWithSettle(sportKey: string, day: string, purpose: string, now: Date) {
  if (appBaseUrl()?.startsWith("https://")) {
    const queued = await enqueueJob(
      "settle",
      { sportKey, day, purpose },
      { deduplicationId: `settle-${sportKey}-${day}-${purpose}` },
    );
    if (queued.ok || queued.reason !== "scheduler_unconfigured") {
      if (!queued.ok) throw new Error(queued.reason);
      return;
    }
  }
  await runSettle({ sportKey, day, purpose }, now);
}

function isAsymmetryMarket(value: string): value is AsymmetryMarket {
  return value === "h2h" || value === "totals" || value === "spreads";
}

function eventsForMarkets(events: OddsEvent[], markets: Market[]): OddsEvent[] {
  return events.map((event) => ({
    ...event,
    quotes: event.quotes.filter((quote) => markets.includes(quote.market as Market)),
  }));
}

async function creditCoverage(settings: AdminSettings, stored: { sportKey: string; commenceTime: Date }[], now: Date) {
  const usage = await listMonthUsage(now);
  return buildCreditCoverage({
    today: mskDate(now),
    month: mskDate(now).slice(0, 7),
    monthlyLimit: settings.monthlyCreditLimit,
    reserveCredits: settings.reserveCredits,
    markets: settings.markets,
    now,
    usage: usage.map(usageRow),
    events: stored.map((event) => ({
      sportKey: event.sportKey,
      day: mskDate(event.commenceTime),
      commenceTime: event.commenceTime.toISOString(),
    })),
  });
}

function usageRow(row: { cost: number; remaining: number | null; createdAt: Date; endpoint: string; params: unknown }): UsageCreditRow {
  const params = row.params && typeof row.params === "object" ? row.params as Record<string, unknown> : {};
  return {
    cost: row.cost,
    remaining: row.remaining,
    createdAt: row.createdAt,
    endpoint: row.endpoint,
    params: {
      sportKey: typeof params.sportKey === "string" ? params.sportKey : undefined,
      day: typeof params.day === "string" ? params.day : undefined,
      purpose: typeof params.purpose === "string" ? params.purpose : undefined,
    },
  };
}

function chargedCost(mocked: boolean, lastCost: number | null, expected: number): number {
  if (mocked) return 0;
  if (lastCost != null && lastCost > 0) return lastCost;
  return expected;
}

async function registerSchedules(): Promise<string> {
  try {
    return await ensureDataSchedules();
  } catch {
    return "failed";
  }
}
