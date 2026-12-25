import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { fetchPrices } from "@/lib/market-prices";
import { getKisUsLastRegularCloses, getLastKisError, kisCredentialsConfigured } from "@/lib/kis-quote";
import { toYahooSymbol } from "@/lib/finance-symbols";
import { todayKST } from "@/lib/date-utils";
import { notifySnapshotSkippedByTelegram, notifyCronHealthByTelegram, cronHealthLines } from "@/lib/snapshot-alert";

/**
 * 저장 주체별 기록 시각 표시(서버 자동 기록 vs 대시보드 저장).
 * cron_recorded_at / client_recorded_at 컬럼이 없는 DB에서는 조용히 무시한다(supabase/portfolio_daily_snapshots_recorded_by.sql).
 */
async function markRecordedBy(
  admin: NonNullable<ReturnType<typeof createSupabaseAdmin>>,
  syncKey: string,
  date: string,
  who: "cron" | "client",
): Promise<void> {
  try {
    await admin
      .from("portfolio_daily_snapshots")
      .update(who === "cron" ? { cron_recorded_at: new Date().toISOString() } : { client_recorded_at: new Date().toISOString() })
      .eq("sync_key", syncKey)
      .eq("date", date);
  } catch {
    /* 컬럼 없음 등 — 무시 */
  }
}

type Position = {
  symbol: string;
  chartGroup?: string;
  quantity: number;
  currentPrice: number;
  currency: "USD" | "EUR" | "KRW";
  owner: string;
};
type CashEntry = { usd: number; krw: number };
type BreakdownValues = Record<string, number>;

const FALLBACK_USD_KRW = 1400;
const FALLBACK_EUR_KRW = 1500;

/**
 * 포트폴리오 스냅샷 하나에 대해 시세를 받아서 owner별 평가액을 계산.
 *
 * 시세 조회 우선순위:
 *   - 미국(USD) 종목: KIS 현재가 우선(대시보드와 같은 소스·세션) → 실패 시 Yahoo
 *   - 한국주식: 네이버 증권, 기타 해외: Yahoo Finance (fetchPrices)
 *   - 모두 실패 시 positions의 currentPrice (last valid price)
 *
 * ※ 예전엔 미국 종목을 Yahoo로만 조회해, 서버에서 Yahoo가 실패하면 마지막 저장가로 고정돼
 *    일별 추이가 일직선(실제와 다른 값)으로 기록됐다.
 *
 * usedFallback=true 인 owner가 있으면 해당 owner의 가격이 stale일 수 있음.
 */
/** 미국 동부 날짜 YYYY-MM-DD */
function etTodayYmd(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
}

/** Yahoo 일봉에서 오늘(ET) 이전 마지막 정규장 종가 — KIS 실패 시 보조 */
async function fetchYahooLastRegularClose(symbol: string): Promise<number | null> {
  try {
    const res = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(toYahooSymbol(symbol))}?interval=1d&range=10d`,
      { cache: "no-store", headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(8000) },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      chart?: { result?: Array<{ timestamp?: number[]; indicators?: { quote?: Array<{ close?: (number | null)[] }> } }> };
    };
    const r = data.chart?.result?.[0];
    const ts = r?.timestamp ?? [];
    const closes = r?.indicators?.quote?.[0]?.close ?? [];
    const today = etTodayYmd();
    let best: { ymd: string; c: number } | null = null;
    for (let i = 0; i < ts.length; i++) {
      const c = closes[i];
      if (typeof c !== "number" || !Number.isFinite(c) || c <= 0) continue;
      const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(ts[i]! * 1000));
      if (ymd >= today) continue;
      if (!best || ymd > best.ymd) best = { ymd, c };
    }
    return best?.c ?? null;
  } catch {
    return null;
  }
}

async function calcOwnerValues(
  positions: Position[],
  cashByOwner: Record<string, CashEntry>,
): Promise<{
  ownerValues: Record<string, number>;
  breakdownValues: BreakdownValues;
  totalValue: number;
  usdKrw: number;
  stalePriceOwners: string[];
  /** 환율 조회 실패로 폴백 상수(1400/1500)를 써서 평가액이 왜곡됐는지 — 보유 통화가 있을 때만 true */
  fxFallbackUsed: boolean;
  /** KIS·Yahoo 모두 시세를 못 받은 미국(USD) 종목 — 있으면 마지막 저장가로 계산된 것 */
  usPriceMissing: string[];
  /** 미국 시세 실패 시 원인 진단(KIS 오류 메시지·Yahoo 응답 상태) */
  usPriceDiag: string | null;
}> {
  const symbols = [...new Set(positions.map((p) => p.symbol))];
  const { quotes, usdKrw: fetchedUsd, eurKrw: fetchedEur } = await fetchPrices(symbols);

  // 미국 종목은 "오늘(ET) 이전 마지막 정규장 종가"로 계산 — 매일 같은 기준(공식 종가)으로 기록.
  // (예전엔 그 순간의 KIS 현재가 = 한국 오후엔 데이장 가격이었고, 주말엔 금요일 새벽 데이장 가격에 멈춰
  //  금요일 밤 정규장 움직임이 토·일 기록에서 빠졌다.)
  // KIS 기간별시세 → 실패 종목은 Yahoo 일봉 종가. 둘 다 실패하면 저장 보류(usPriceMissing).
  const usSymbols = [...new Set(positions.filter((p) => p.currency === "USD").map((p) => p.symbol))];
  for (const sym of usSymbols) delete quotes[sym]; // 실시간 값이 섞이지 않게
  if (usSymbols.length > 0) {
    let closes: Record<string, number> = {};
    if (kisCredentialsConfigured()) {
      try {
        closes = await getKisUsLastRegularCloses(usSymbols);
      } catch {
        /* Yahoo 일봉으로 */
      }
    }
    for (const sym of usSymbols) {
      const c = closes[sym.trim().toUpperCase()] ?? (await fetchYahooLastRegularClose(sym));
      if (c && c > 0) quotes[sym] = { price: c, currency: "USD" };
    }
  }

  const isMissing = (sym: string) => !(typeof quotes[sym]?.price === "number" && quotes[sym]!.price! > 0);

  const usPriceMissing = [
    ...new Set(
      positions
        .filter((p) => p.currency === "USD" && p.quantity > 0 && isMissing(p.symbol))
        .map((p) => p.symbol.trim().toUpperCase()),
    ),
  ];

  // 원인 진단: KIS 마지막 오류 + Yahoo 단건 응답 상태
  let usPriceDiag: string | null = null;
  if (usPriceMissing.length > 0) {
    const kisPart = !kisCredentialsConfigured()
      ? "KIS 키 미설정"
      : (getLastKisError() ?? "응답은 왔지만 가격 0(장 시간 외·미지원 종목 가능)");
    let yahooPart = "확인 안 됨";
    try {
      const r = await fetch(
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(usPriceMissing[0]!)}?interval=1m&range=1d&includePrePost=true`,
        { cache: "no-store", headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(10000) },
      );
      yahooPart = r.ok ? `HTTP ${r.status}(응답 정상 — 일괄 조회 시간 초과 가능)` : `HTTP ${r.status}`;
    } catch (e) {
      yahooPart = e instanceof Error ? e.message.slice(0, 80) : String(e);
    }
    usPriceDiag = `KIS: ${kisPart} / 야후: ${yahooPart}`;
  }

  const usdKrw = fetchedUsd ?? FALLBACK_USD_KRW;
  const eurKrw = fetchedEur ?? FALLBACK_EUR_KRW;

  // 환율 조회 실패(null) + 해당 통화 보유 시 → 폴백 상수로 전체가 왜곡됨. 호출부에서 저장 건너뜀.
  const hasUsd = positions.some((p) => p.currency === "USD");
  const hasEur = positions.some((p) => p.currency === "EUR");
  const fxFallbackUsed = (hasUsd && fetchedUsd == null) || (hasEur && fetchedEur == null);

  const ownerValues: Record<string, number> = {};
  const breakdownValues: BreakdownValues = {};
  const stalePriceOwners: string[] = [];
  const owners = [
    ...new Set([
      ...positions.map((p) => p.owner),
      ...Object.keys(cashByOwner),
    ]),
  ];

  for (const owner of owners) {
    const ownerPos = positions.filter((p) => p.owner === owner);
    const cash = cashByOwner[owner] ?? { usd: 0, krw: 0 };
    let usedFallback = false;

    const stockValue = ownerPos.reduce((sum, p) => {
      const quote = quotes[p.symbol];
      if (!quote?.price) usedFallback = true;
      // 최신 시세 우선, 없으면 currentPrice(last valid price) 사용
      const price = quote?.price ?? p.currentPrice;
      if (p.currency === "USD") return sum + p.quantity * price * usdKrw;
      if (p.currency === "EUR") return sum + p.quantity * price * eurKrw;
      return sum + p.quantity * price;
    }, 0);

    const grouped = new Map<string, number>();
    for (const p of ownerPos) {
      const quote = quotes[p.symbol];
      const price = quote?.price ?? p.currentPrice;
      const krw =
        p.currency === "USD"
          ? p.quantity * price * usdKrw
          : p.currency === "EUR"
            ? p.quantity * price * eurKrw
            : p.quantity * price;
      const label = p.chartGroup?.trim() || p.symbol;
      grouped.set(label, (grouped.get(label) ?? 0) + krw);
    }
    for (const [label, value] of grouped) {
      breakdownValues[`${owner} · ${label}`] = value;
    }

    const cashKrw = cash.krw + (cash.usd ?? 0) * usdKrw;
    if (cashKrw > 0) {
      breakdownValues[`${owner} · 현금`] = cashKrw;
    }
    ownerValues[owner] = stockValue + cashKrw;
    if (usedFallback && ownerPos.length > 0) stalePriceOwners.push(owner);
  }

  const totalValue = Object.values(ownerValues).reduce((s, v) => s + v, 0);
  return { ownerValues, breakdownValues, totalValue, usdKrw, stalePriceOwners, fxFallbackUsed, usPriceMissing, usPriceDiag };
}



/**
 * GET /api/snapshot?sync_key=XXX&days=90
 * 특정 sync_key의 서버 스냅샷을 반환합니다 (클라이언트가 로컬 스냅샷과 병합)
 */
export async function GET(req: NextRequest) {
  const syncKey = req.nextUrl.searchParams.get("sync_key") ?? "";
  const days = parseInt(req.nextUrl.searchParams.get("days") ?? "180", 10);

  if (!syncKey || syncKey.length < 8) {
    return NextResponse.json({ error: "sync_key가 필요합니다." }, { status: 400 });
  }

  const admin = createSupabaseAdmin();
  if (!admin) {
    return NextResponse.json({ error: "Supabase가 설정되지 않았습니다." }, { status: 503 });
  }

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - days);
  const cutoffDate = cutoff.toISOString().slice(0, 10);

  // breakdown_values 컬럼이 없는 구버전 DB를 위해 1차/2차 조회를 분리합니다.
  let data: Array<Record<string, unknown>> | null = null;
  let error: { message: string } | null = null;

  const withBreakdown = await admin
    .from("portfolio_daily_snapshots")
    .select(
      "date, owner_values, breakdown_values, total_value, usd_krw, updated_at, created_at",
    )
    .eq("sync_key", syncKey)
    .gte("date", cutoffDate)
    .order("date", { ascending: true });

  if (withBreakdown.error) {
    const fallback = await admin
      .from("portfolio_daily_snapshots")
      .select("date, owner_values, total_value, usd_krw, updated_at, created_at")
      .eq("sync_key", syncKey)
      .gte("date", cutoffDate)
      .order("date", { ascending: true });
    data = (fallback.data as Array<Record<string, unknown>> | null) ?? null;
    error = fallback.error ? { message: fallback.error.message } : null;
  } else {
    data = (withBreakdown.data as Array<Record<string, unknown>> | null) ?? null;
    error = null;
  }

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  type Row = Record<string, unknown>;
  const rows = (data ?? []) as Row[];
  const snapshots = rows.map((row) => ({
    date: String(row.date),
    ownerValues: (row.owner_values as Record<string, number>) ?? {},
    breakdownValues: (row.breakdown_values as BreakdownValues | undefined) ?? undefined,
    totalValue: Number(row.total_value ?? 0),
    usdKrw: Number(row.usd_krw ?? 0),
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : undefined,
  }));

  /** 가장 최근 `date` 행 기준 저장 시각(우선 updated_at — 재upsert 반영, 없으면 created_at) */
  let latestDailySnapshotRecordedAt: string | null = null;
  function rowRecordedAtIso(r: Row): string | null {
    const u = typeof r.updated_at === "string" ? r.updated_at.trim() : "";
    if (u) return u;
    const c = typeof r.created_at === "string" ? r.created_at.trim() : "";
    return c || null;
  }
  if (rows.length > 0) {
    let latestDate = "";
    for (const row of rows) {
      const d = String(row.date ?? "");
      if (d.localeCompare(latestDate) > 0) latestDate = d;
    }
    const atLatestDate = rows.filter((r) => String(r.date ?? "") === latestDate);
    const times = atLatestDate
      .map((r) => rowRecordedAtIso(r))
      .filter((t): t is string => t !== null && t.length > 0);
    latestDailySnapshotRecordedAt =
      times.length === 1
        ? times[0].trim()
        : times.slice().sort().at(-1) ?? null;
  }

  // 저장 주체별 시각(최신 일자 행). 컬럼이 없는 DB면 null + recordedBySupported=false
  let latestCronRecordedAt: string | null = null;
  let latestClientRecordedAt: string | null = null;
  let recordedBySupported = false;
  {
    const who = await admin
      .from("portfolio_daily_snapshots")
      .select("date, cron_recorded_at, client_recorded_at")
      .eq("sync_key", syncKey)
      .order("date", { ascending: false })
      .limit(1);
    if (!who.error) {
      recordedBySupported = true;
      const r = (who.data?.[0] ?? null) as { cron_recorded_at?: string | null; client_recorded_at?: string | null } | null;
      latestCronRecordedAt = typeof r?.cron_recorded_at === "string" ? r.cron_recorded_at : null;
      latestClientRecordedAt = typeof r?.client_recorded_at === "string" ? r.client_recorded_at : null;
    }
  }

  return NextResponse.json({
    snapshots,
    latestDailySnapshotRecordedAt,
    latestCronRecordedAt,
    latestClientRecordedAt,
    recordedBySupported,
  });
}

/**
 * POST /api/snapshot
 *
 * 두 가지 모드를 지원합니다.
 *
 * 1) 클라이언트 직접 저장 (권장):
 *    { sync_key, date, ownerValues, totalValue }
 *    → 클라이언트가 계산한 값을 그대로 저장합니다 (시세 재조회 없음, 빠름).
 *    → 이미 해당 날짜 데이터가 있으면 upsert(덮어쓰기)합니다.
 *
 * 2) 서버 재계산 저장 (기존 방식):
 *    { sync_key }
 *    → 서버에 저장된 포지션·현금 데이터로 오늘 시세를 재조회해서 저장합니다.
 */
export async function POST(req: NextRequest) {
  let body: unknown;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "JSON 파싱 실패" }, { status: 400 });
  }

  const b = body as {
    sync_key?: unknown;
    date?: unknown;
    ownerValues?: unknown;
    breakdownValues?: unknown;
    totalValue?: unknown;
    /** true면 그 날짜 기록이 이미 있을 때 덮어쓰지 않음(크론 실패로 빠진 날만 채우기) */
    onlyIfMissing?: unknown;
  };

  const syncKey = typeof b.sync_key === "string" ? b.sync_key : null;
  if (!syncKey || syncKey.length < 8) {
    return NextResponse.json({ error: "sync_key가 필요합니다." }, { status: 400 });
  }

  const admin = createSupabaseAdmin();
  if (!admin) {
    return NextResponse.json({ error: "Supabase가 설정되지 않았습니다." }, { status: 503 });
  }

  // ── 모드 1: 클라이언트가 값을 직접 제공 ──────────────────────────────────
  const clientDate =
    typeof b.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? b.date : null;
  const clientOwnerValues =
    b.ownerValues && typeof b.ownerValues === "object" && !Array.isArray(b.ownerValues)
      ? (b.ownerValues as Record<string, number>)
      : null;
  const clientBreakdownValues =
    b.breakdownValues && typeof b.breakdownValues === "object" && !Array.isArray(b.breakdownValues)
      ? (b.breakdownValues as BreakdownValues)
      : null;
  const clientTotalValue =
    typeof b.totalValue === "number" && Number.isFinite(b.totalValue) ? b.totalValue : null;

  if (clientDate && clientOwnerValues && clientTotalValue !== null) {
    if (b.onlyIfMissing === true) {
      const { data: existing, error: existErr } = await admin
        .from("portfolio_daily_snapshots")
        .select("date")
        .eq("sync_key", syncKey)
        .eq("date", clientDate)
        .maybeSingle();
      if (existErr) return NextResponse.json({ error: existErr.message }, { status: 500 });
      if (existing) return NextResponse.json({ ok: true, skipped: "already_exists", date: clientDate });
    }
    const upsertPayload: Record<string, unknown> = {
      sync_key: syncKey,
      date: clientDate,
      owner_values: clientOwnerValues,
      total_value: clientTotalValue,
    };
    if (clientBreakdownValues) {
      upsertPayload.breakdown_values = clientBreakdownValues;
    }

    let upsertError: { message: string } | null = null;
    const upsertWithBreakdown = await admin
      .from("portfolio_daily_snapshots")
      .upsert(upsertPayload);

    if (upsertWithBreakdown.error && clientBreakdownValues) {
      const { breakdown_values: _ignored, ...fallbackPayload } = upsertPayload;
      const fallbackUpsert = await admin.from("portfolio_daily_snapshots").upsert(fallbackPayload);
      upsertError = fallbackUpsert.error ? { message: fallbackUpsert.error.message } : null;
    } else {
      upsertError = upsertWithBreakdown.error
        ? { message: upsertWithBreakdown.error.message }
        : null;
    }

    if (upsertError) {
      return NextResponse.json({ error: upsertError.message }, { status: 500 });
    }
    await markRecordedBy(admin, syncKey, clientDate, "client");
    return NextResponse.json({
      ok: true,
      date: clientDate,
      ownerValues: clientOwnerValues,
      breakdownValues: clientBreakdownValues ?? undefined,
      totalValue: clientTotalValue,
    });
  }

  // ── 모드 2: 서버에서 포지션 조회 후 시세 재계산 ─────────────────────────
  const { data: snap } = await admin
    .from("portfolio_snapshots")
    .select("positions, cash_by_owner")
    .eq("sync_key", syncKey)
    .maybeSingle();

  if (!snap) {
    return NextResponse.json({ error: "포트폴리오 데이터가 없습니다." }, { status: 404 });
  }

  const positions = Array.isArray(snap.positions) ? (snap.positions as Position[]) : [];
  const cashByOwner = ((snap.cash_by_owner as Record<string, CashEntry>) ?? {});

  let calcResult: Awaited<ReturnType<typeof calcOwnerValues>>;
  try {
    calcResult = await calcOwnerValues(positions, cashByOwner);
  } catch (e) {
    return NextResponse.json(
      { error: `시세 조회 실패: ${e instanceof Error ? e.message : String(e)}` },
      { status: 502 },
    );
  }
  const { ownerValues, breakdownValues, totalValue, usdKrw, stalePriceOwners, fxFallbackUsed } = calcResult;

  // 환율 조회 실패 시 저장 거부 — 폴백 상수로 미국·유럽 평가액이 통째로 왜곡돼 가짜 등락을 만든다.
  if (fxFallbackUsed) {
    return NextResponse.json(
      { error: "환율 조회 실패(폴백 감지) — 평가액 왜곡 방지를 위해 스냅샷 저장을 건너뜁니다. 잠시 후 다시 시도하세요." },
      { status: 503 },
    );
  }

  const today = todayKST();
  const upsertPayload: Record<string, unknown> = {
    sync_key: syncKey,
    date: today,
    owner_values: ownerValues,
    breakdown_values: breakdownValues,
    total_value: totalValue,
    usd_krw: usdKrw,
  };
  const withBreakdown = await admin.from("portfolio_daily_snapshots").upsert(upsertPayload);
  const upsertError = withBreakdown.error
    ? (
      await admin
        .from("portfolio_daily_snapshots")
        .upsert({
          sync_key: syncKey,
          date: today,
          owner_values: ownerValues,
          total_value: totalValue,
          usd_krw: usdKrw,
        })
    ).error
    : null;

  if (upsertError) {
    return NextResponse.json({ error: upsertError.message }, { status: 500 });
  }

  return NextResponse.json({
    ok: true,
    date: today,
    ownerValues,
    breakdownValues,
    totalValue,
    ...(stalePriceOwners.length > 0 ? { stalePriceOwners } : {}),
  });
}

export type SaveAllSnapshotsResult = {
  total: number;
  succeeded: number;
  failed: number;
  errors: { syncKey: string; reason: string }[];
};

/**
 * 크론 또는 외부 호출: 모든 sync_key에 대해 오늘 스냅샷 저장
 * (`/api/cron/daily-snapshot` 크론이 호출합니다)
 */
export async function saveAllSnapshots(): Promise<SaveAllSnapshotsResult> {
  const result: SaveAllSnapshotsResult = { total: 0, succeeded: 0, failed: 0, errors: [] };
  const admin = createSupabaseAdmin();
  if (!admin) {
    result.errors.push({ syncKey: "__admin__", reason: "Supabase admin 클라이언트 초기화 실패" });
    return result;
  }

  const { data: snaps, error: fetchErr } = await admin
    .from("portfolio_snapshots")
    .select("sync_key, positions, cash_by_owner");

  if (fetchErr) {
    result.errors.push({ syncKey: "__fetch__", reason: fetchErr.message });
    return result;
  }
  if (!snaps || snaps.length === 0) return result;

  result.total = snaps.length;
  const today = todayKST();
  const usMissingAll = new Set<string>();
  const usDiagAll = new Set<string>();

  // 알림 대상 = 텔레그램에 연결된 본인 동기화 키(TELEGRAM_ALERT_SYNC_KEY)만.
  // 예전에 쓰던 다른 키의 포트폴리오(과거 보유 종목)가 실패해도 알림에 섞이지 않게 한다. 미설정이면 전체.
  const alertSyncKey = process.env.TELEGRAM_ALERT_SYNC_KEY?.trim() ?? "";
  // 본인 키를 먼저, 키마다 차례로 처리 — 여러 키를 동시에 조회하면 KIS 초당 호출 제한에 걸린다.
  const ordered = [...snaps].sort((a, b) => Number(b.sync_key === alertSyncKey) - Number(a.sync_key === alertSyncKey));

  // ── 크론 건강 점검(본인 키만): 이번 실행 전 오늘·어제 서버 자동 기록이 있었는지 ──
  // 16:05(1차)·17:05(2차) 두 번 도는데, 1차가 빠지거나 실패했으면 2차가, 어제 기록이 통째로 없으면
  // 오늘 첫 실행이 텔레그램으로 알린다. (무료 플랜 전환 등으로 크론이 안 돌거나 늦는 것을 잡기 위함)
  const kstHourNow = new Date(Date.now() + 9 * 3600 * 1000).getUTCHours();
  const isSecondRun = kstHourNow >= 17;
  const yesterday = (() => {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  })();
  let healthBefore: { today: boolean; yesterday: boolean; yesterdayClient: boolean } | null = null;
  if (alertSyncKey && snaps.some((s) => s.sync_key === alertSyncKey)) {
    try {
      const { data: hRows, error: hErr } = await admin
        .from("portfolio_daily_snapshots")
        .select("date, cron_recorded_at, client_recorded_at")
        .eq("sync_key", alertSyncKey)
        .in("date", [today, yesterday]);
      if (!hErr) {
        const byDate = new Map((hRows ?? []).map((r) => [r.date as string, r as { cron_recorded_at: string | null; client_recorded_at: string | null }]));
        healthBefore = {
          today: !!byDate.get(today)?.cron_recorded_at,
          yesterday: !!byDate.get(yesterday)?.cron_recorded_at,
          yesterdayClient: !!byDate.get(yesterday)?.client_recorded_at,
        };
      }
    } catch {
      // 컬럼 없음 등 — 점검 생략
    }
  }
  let alertKeySaved = false;
  const processSnap = async (snap: (typeof snaps)[number]) => {
      try {
        const positions = Array.isArray(snap.positions) ? (snap.positions as Position[]) : [];
        const cashByOwner = ((snap.cash_by_owner as Record<string, CashEntry>) ?? {});
        const { ownerValues, breakdownValues, totalValue, usdKrw, stalePriceOwners, fxFallbackUsed, usPriceMissing, usPriceDiag } = await calcOwnerValues(positions, cashByOwner);

        // 미국 시세가 KIS·Yahoo 모두 실패 → 마지막 저장가로 계산된 틀린 값이므로 저장하지 않고 알림.
        // (대시보드를 열면 클라이언트가 실시간 값으로 오늘 기록을 저장한다)
        if (usPriceMissing.length > 0) {
          result.failed++;
          result.errors.push({ syncKey: snap.sync_key, reason: `미국 시세 조회 실패(KIS·Yahoo): ${usPriceMissing.join(", ")} — 저장 보류` });
          if (!alertSyncKey || snap.sync_key === alertSyncKey) {
            for (const s of usPriceMissing) usMissingAll.add(s);
            if (usPriceDiag) usDiagAll.add(usPriceDiag);
          }
          return;
        }

        if (!(totalValue > 0)) {
          result.failed++;
          result.errors.push({ syncKey: snap.sync_key, reason: "totalValue가 0 이하 (시세 조회 실패 추정)" });
          return;
        }
        // 환율 폴백 시 저장 거부 — 폴백 상수로 평가액이 통째로 왜곡돼 가짜 등락을 만든다.
        if (fxFallbackUsed) {
          result.failed++;
          result.errors.push({ syncKey: snap.sync_key, reason: "환율 조회 실패(폴백) — 평가액 왜곡 방지 위해 저장 건너뜀" });
          return;
        }
        if (stalePriceOwners.length > 0) {
          result.errors.push({
            syncKey: snap.sync_key,
            reason: `일부 보유자 시세 폴백(last valid price): ${stalePriceOwners.join(", ")}`,
          });
        }

        const withBreakdown = await admin.from("portfolio_daily_snapshots").upsert({
          sync_key: snap.sync_key,
          date: today,
          owner_values: ownerValues,
          breakdown_values: breakdownValues,
          total_value: totalValue,
          usd_krw: usdKrw,
        });
        if (withBreakdown.error) {
          const fallback = await admin.from("portfolio_daily_snapshots").upsert({
            sync_key: snap.sync_key,
            date: today,
            owner_values: ownerValues,
            total_value: totalValue,
            usd_krw: usdKrw,
          });
          if (fallback.error) {
            result.failed++;
            result.errors.push({ syncKey: snap.sync_key, reason: fallback.error.message });
            return;
          }
        }
        await markRecordedBy(admin, snap.sync_key, today, "cron");
        if (snap.sync_key === alertSyncKey) alertKeySaved = true;
        result.succeeded++;
      } catch (e) {
        result.failed++;
        result.errors.push({
          syncKey: snap.sync_key,
          reason: e instanceof Error ? e.message : String(e),
        });
      }
  };
  for (const snap of ordered) await processSnap(snap);

  if (usMissingAll.size > 0) {
    const sent = await notifySnapshotSkippedByTelegram([...usMissingAll].sort(), today, { diag: [...usDiagAll].join(" | ") || undefined });
    if (!sent) result.errors.push({ syncKey: "__telegram__", reason: "저장 보류 알림 텔레그램 전송 실패/미설정" });
  }

  if (healthBefore) {
    const lines = cronHealthLines({ today, yesterday, isSecondRun, before: healthBefore, alertKeySaved });
    if (lines.length > 0) {
      const sent = await notifyCronHealthByTelegram(lines);
      if (!sent) result.errors.push({ syncKey: "__telegram__", reason: "크론 점검 알림 텔레그램 전송 실패/미설정" });
    }
  }

  return result;
}
