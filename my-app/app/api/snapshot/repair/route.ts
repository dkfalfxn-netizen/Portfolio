import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { toYahooSymbol } from "@/lib/market-prices";
import { getKisUsDailyCloses } from "@/lib/kis-quote";
import { computeSnapshotRepairs, type RepairSnapRow } from "@/lib/snapshot-repair";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * 일별 스냅샷 복구 — 미국 종목 가격이 "마지막 저장가"로 고정돼 기록된 날을 실제 종가로 재계산.
 *
 * 배경: 크론이 미국 종목을 Yahoo로만 조회했고, 실패하면 positions.currentPrice(고정값)로 계산했다.
 *       그 결과 미국 비중이 큰 보유자의 추이가 일직선(실제와 다른 값)으로 기록됐다.
 *
 * GET /api/snapshot/repair?sync_key=KEY&from=YYYY-MM-DD&to=YYYY-MM-DD          → 미리보기(쓰기 없음)
 * GET /api/snapshot/repair?sync_key=KEY&from=...&to=...&apply=1                 → 적용
 *   (&owners=보유자1,보유자2 → 해당 보유자만 보정)
 *
 * 보정 규칙(보수적):
 *  - 그룹(chartGroup||symbol)의 종목이 모두 USD인 그룹만 대상. 현금·국내·혼합 그룹은 손대지 않는다.
 *  - 그 그룹의 "암시 가격"(기록값 ÷ (수량×그날 환율))이 기간 내 다른 날과 똑같으면(=고정값) 고정 기록으로 판정.
 *  - 고정 기록이면서 실제 종가 기준 값과 1% 이상 차이 날 때만 교체.
 *  - 그날 이후 해당 보유자·종목 매수/매도 기록이 있으면(수량이 달랐을 수 있음) 건너뛴다.
 *  - 종가: KST 날짜 d의 기록(크론 KST 16시) = 미국 거래일 d 이전 마지막 종가. 환율은 그날 기록된 usd_krw.
 * 응답에 변경 전 값(before)을 모두 담는다(백업 겸 확인용).
 */

type Position = {
  symbol: string;
  chartGroup?: string;
  quantity: number;
  currency: "USD" | "EUR" | "KRW";
  owner: string;
};


const YMD = /^\d{4}-\d{2}-\d{2}$/;

async function fetchYahooDailyCloses(symbol: string): Promise<Record<string, number> | null> {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
      toYahooSymbol(symbol),
    )}?interval=1d&range=6mo`;
    const res = await fetch(url, {
      cache: "no-store",
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      chart?: { result?: Array<{ timestamp?: number[]; indicators?: { quote?: Array<{ close?: (number | null)[] }> } }> };
    };
    const r = data.chart?.result?.[0];
    const ts = r?.timestamp ?? [];
    const closes = r?.indicators?.quote?.[0]?.close ?? [];
    const out: Record<string, number> = {};
    for (let i = 0; i < ts.length; i++) {
      const c = closes[i];
      if (typeof c !== "number" || !Number.isFinite(c) || c <= 0) continue;
      const d = new Date(ts[i]! * 1000);
      const ymd = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
      out[ymd] = c;
    }
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const syncKey = (sp.get("sync_key") ?? "").trim();
  const from = (sp.get("from") ?? "").trim();
  const to = (sp.get("to") ?? "").trim();
  const apply = sp.get("apply") === "1";
  /** 선택 보유자만 보정(쉼표 구분). 없으면 전체. 매매 기록이 불완전한 보유자를 빼는 용도 */
  const onlyOwners = (sp.get("owners") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (syncKey.length < 8) return NextResponse.json({ error: "sync_key가 필요합니다." }, { status: 400 });
  if (!YMD.test(from) || !YMD.test(to) || from > to) {
    return NextResponse.json({ error: "from/to(YYYY-MM-DD)를 올바르게 지정하세요." }, { status: 400 });
  }

  const admin = createSupabaseAdmin();
  if (!admin) return NextResponse.json({ error: "Supabase가 설정되지 않았습니다." }, { status: 503 });

  const { data: snap, error: snapErr } = await admin
    .from("portfolio_snapshots")
    .select("positions, buy_journal, sell_log_by_owner")
    .eq("sync_key", syncKey)
    .maybeSingle();
  if (snapErr) return NextResponse.json({ error: snapErr.message }, { status: 500 });
  if (!snap) return NextResponse.json({ error: "포트폴리오 데이터가 없습니다." }, { status: 404 });

  const positions = (Array.isArray(snap.positions) ? snap.positions : []) as Position[];

  // 매매 기록: owner|SYMBOL → 가장 최근 매매일
  const lastTrade = new Map<string, string>();
  const noteTrade = (owner: string, symbol: string, date: string) => {
    if (!owner || !symbol || !YMD.test(date)) return;
    const k = `${owner}|${symbol.trim().toUpperCase()}`;
    const cur = lastTrade.get(k);
    if (!cur || date > cur) lastTrade.set(k, date);
  };
  for (const b of (Array.isArray(snap.buy_journal) ? snap.buy_journal : []) as Array<Record<string, unknown>>) {
    noteTrade(String(b.owner ?? ""), String(b.symbol ?? ""), String(b.date ?? ""));
  }
  const sellByOwner = (snap.sell_log_by_owner ?? {}) as Record<string, unknown>;
  for (const [owner, list] of Object.entries(sellByOwner)) {
    for (const s of (Array.isArray(list) ? list : []) as Array<Record<string, unknown>>) {
      noteTrade(owner, String(s.symbol ?? ""), String(s.date ?? ""));
    }
  }

  // 보유자별 USD 전용 그룹: label → [{symbol, qty}]
  const groupsByOwner = new Map<string, Map<string, { symbol: string; qty: number }[]>>();
  const mixedGroups = new Set<string>();
  for (const p of positions) {
    if (onlyOwners.length > 0 && !onlyOwners.includes(p.owner)) continue;
    const label = p.chartGroup?.trim() || p.symbol;
    const key = `${p.owner} · ${label}`;
    if (p.currency !== "USD") {
      mixedGroups.add(key);
      continue;
    }
    const og = groupsByOwner.get(p.owner) ?? new Map<string, { symbol: string; qty: number }[]>();
    const arr = og.get(label) ?? [];
    arr.push({ symbol: p.symbol.trim().toUpperCase(), qty: p.quantity });
    og.set(label, arr);
    groupsByOwner.set(p.owner, og);
  }

  const { data: rowsRaw, error: rowsErr } = await admin
    .from("portfolio_daily_snapshots")
    .select("date, owner_values, breakdown_values, total_value, usd_krw")
    .eq("sync_key", syncKey)
    .gte("date", from)
    .lte("date", to)
    .order("date", { ascending: true });
  if (rowsErr) return NextResponse.json({ error: rowsErr.message }, { status: 500 });
  const rows = (rowsRaw ?? []) as RepairSnapRow[];

  // 종가 조회 (Yahoo → KIS)
  const symbols = [...new Set([...groupsByOwner.values()].flatMap((g) => [...g.values()].flat().map((x) => x.symbol)))];
  const closesBySymbol: Record<string, Record<string, number>> = {};
  const priceSource: Record<string, string> = {};
  await Promise.all(
    symbols.map(async (sym) => {
      const y = await fetchYahooDailyCloses(sym);
      if (y) {
        closesBySymbol[sym] = y;
        priceSource[sym] = "yahoo";
        return;
      }
      const k = await getKisUsDailyCloses(sym).catch(() => null);
      if (k) {
        closesBySymbol[sym] = k;
        priceSource[sym] = "kis";
      } else priceSource[sym] = "실패";
    }),
  );

  const { changes, skipped, updates, before } = computeSnapshotRepairs({ rows, groupsByOwner, mixedGroups, lastTrade, closesBySymbol });

  const ownerSummary = updates.map((u) => ({
    date: u.date,
    owners: Object.fromEntries(
      Object.keys(u.owner_values)
        .filter((o) => (before[u.date]!.owner_values as Record<string, number>)[o] !== u.owner_values[o])
        .map((o) => [o, { before: Math.round((before[u.date]!.owner_values as Record<string, number>)[o]!), after: Math.round(u.owner_values[o]!) }]),
    ),
  }));

  if (!apply) {
    return NextResponse.json({
      mode: "미리보기 (저장 안 함) — 확인 후 주소 끝에 &apply=1 을 붙여 다시 여세요",
      range: { from, to },
      rowsChecked: rows.length,
      priceSource,
      ownerSummary,
      changes,
      skipped,
    });
  }

  const errors: string[] = [];
  for (const u of updates) {
    const { error } = await admin
      .from("portfolio_daily_snapshots")
      .update({ owner_values: u.owner_values, breakdown_values: u.breakdown_values, total_value: u.total_value })
      .eq("sync_key", syncKey)
      .eq("date", u.date);
    if (error) errors.push(`${u.date}: ${error.message}`);
  }

  return NextResponse.json({
    mode: "적용 완료",
    range: { from, to },
    updatedDates: updates.map((u) => u.date),
    errors,
    ownerSummary,
    changes,
    skipped,
    before,
  });
}
