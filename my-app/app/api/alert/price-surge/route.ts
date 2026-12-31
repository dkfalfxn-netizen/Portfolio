import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { getKisUsQuote, getKisUsQuotes, kisCredentialsConfigured } from "@/lib/kis-quote";
import { isKrxListedEquityCode } from "@/lib/finance-symbols";
import { normalizeSymbolForAlert, sanitizeAlertThresholdsMap, symbolAlertKey } from "@/lib/alert-thresholds";
import { isKrEquityTradingSessionDay, isUsEquityTradingSessionDay } from "@/lib/trading-calendar";
import {
  SURGE_PORTFOLIO_START,
  SURGE_PORTFOLIO_STEP,
  SURGE_STOCK_MIN_WEIGHT_PCT,
  SURGE_STOCK_START,
  SURGE_STOCK_STEP,
  maxSentBands,
  shouldSendSurge,
  surgeBand,
  surgeLogKey,
} from "@/lib/price-surge";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * 급등락 알림 — 5분마다(Vercel Pro 크론) 장중에만 확인, 기준(lib/price-surge.ts)을 넘으면 텔레그램.
 *  - 국장 09:00~15:30 KST, 미국 정규장 09:30~16:00 ET (휴장일 제외). 그 외 시간엔 시세 조회 없이 종료.
 *  - 대상: TELEGRAM_ALERT_SYNC_KEY 포트폴리오.
 *  - 중복 방지: price_move_alert_logs(briefing_slot = "surge"), 날짜 = 그 시장의 거래일.
 *  ⚠️ 5분 주기 크론은 Vercel Pro 전용. 무료(Hobby) 플랜으로 바꾸면 vercel.json에서 이 크론을 빼야 배포된다.
 */

type Position = { symbol: string; name?: string; quantity: number; currency: "USD" | "EUR" | "KRW" };

function partsIn(tz: string, now: Date) {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return { ymd: `${g("year")}-${g("month")}-${g("day")}`, min: (Number(g("hour")) % 24) * 60 + Number(g("minute")) };
}

async function fetchNaverQuote(code: string): Promise<{ price: number; prevClose: number } | null> {
  try {
    const clean = /^[A-Z][0-9A-Z]{6}$/i.test(code) ? code.slice(1) : code;
    const res = await fetch(`https://m.stock.naver.com/api/stock/${encodeURIComponent(clean)}/basic`, {
      cache: "no-store",
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const d = (await res.json()) as Record<string, unknown>;
    const price = typeof d.closePrice === "string" ? parseFloat(d.closePrice.replace(/,/g, "")) : NaN;
    const chg =
      typeof d.compareToPreviousClosePrice === "string" ? parseFloat(d.compareToPreviousClosePrice.replace(/,/g, "")) : NaN;
    if (!(price > 0) || !Number.isFinite(chg)) return null;
    return { price, prevClose: price - chg };
  } catch {
    return null;
  }
}

const krwFmt = (n: number) => {
  const man = Math.round(n / 10_000);
  return `${man >= 0 ? "+" : "−"}${Math.abs(man).toLocaleString("ko-KR")}만원`;
};
const pctFmt = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(1)}%`;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

type SurgeDiagRow = {
  symbol: string;
  pct: number;
  weightPct: number | null;
  rule: string;
  band: number;
  sentBands: string;
  wouldSend: boolean;
};

type SurgeEval = {
  skipped?: string;
  krOpen: boolean;
  usOpen: boolean;
  lines: string[];
  newLogs: Array<{ sync_key: string; symbol: string; date: string; briefing_slot: string; change_pct: number }>;
  diag: {
    usdKrw: number;
    prevTotal: number;
    thresholds: Record<string, number>;
    rows: SurgeDiagRow[];
    portfolioPct: number | null;
    missingQuotes: string[];
  };
};

/**
 * 급등락 판정(전송 없음). diagnose=true면 장 시간과 무관하게 모든 보유 종목을 보고,
 * 미국 종목은 정규장 기준 가격(애프터장 제외)으로 계산한다 — 대시보드 「급등락 점검」용.
 */
async function evaluateSurge(alertKey: string, now: Date, diagnose: boolean): Promise<SurgeEval> {
  const kst = partsIn("Asia/Seoul", now);
  const et = partsIn("America/New_York", now);
  const krOpen = isKrEquityTradingSessionDay(now) && kst.min >= 9 * 60 && kst.min <= 15 * 60 + 30;
  const usOpen = isUsEquityTradingSessionDay(now) && et.min >= 9 * 60 + 30 && et.min <= 16 * 60;
  const out: SurgeEval = {
    krOpen,
    usOpen,
    lines: [],
    newLogs: [],
    diag: { usdKrw: 0, prevTotal: 0, thresholds: {}, rows: [], portfolioPct: null, missingQuotes: [] },
  };
  const includeKr = krOpen || diagnose;
  const includeUs = usOpen || diagnose;
  if (!includeKr && !includeUs) return { ...out, skipped: "장 시간 아님" };

  const admin = createSupabaseAdmin();
  if (!admin) return { ...out, skipped: "Supabase 미설정" };

  let snapRes = await admin
    .from("portfolio_snapshots")
    .select("positions, alert_thresholds_by_position")
    .eq("sync_key", alertKey)
    .maybeSingle();
  if (snapRes.error) {
    // 기준선 컬럼이 없는 옛 스키마 → 기본 기준만으로 동작
    snapRes = (await admin.from("portfolio_snapshots").select("positions").eq("sync_key", alertKey).maybeSingle()) as typeof snapRes;
  }
  const snap = snapRes.data as { positions?: unknown; alert_thresholds_by_position?: unknown } | null;
  if (!snap) return { ...out, skipped: "포트폴리오 없음(동기화 키 확인)" };
  const positions = (Array.isArray(snap.positions) ? snap.positions : []) as Position[];
  // 종목별 급등락 기준(대시보드 종목별 합산 표의 「급」 칸): N → ±N%부터 N%p마다, 0 → 끄기
  const thresholds = sanitizeAlertThresholdsMap(snap.alert_thresholds_by_position);
  for (const [k, v] of Object.entries(thresholds)) {
    if (k.startsWith("*::") && v.surgePct !== undefined) out.diag.thresholds[k.slice(3)] = v.surgePct;
  }
  const customSurge = (sym: string): number | undefined =>
    thresholds[symbolAlertKey(normalizeSymbolForAlert(sym))]?.surgePct;

  // 직전 일별 기록: 총자산(포트폴리오 % 분모) + 환율
  const { data: lastRow } = await admin
    .from("portfolio_daily_snapshots")
    .select("date, total_value, usd_krw")
    .eq("sync_key", alertKey)
    .order("date", { ascending: false })
    .limit(1)
    .maybeSingle();
  const prevTotal = Number(lastRow?.total_value) || 0;
  const usdKrw = Number(lastRow?.usd_krw) || 0;
  out.diag.prevTotal = prevTotal;
  out.diag.usdKrw = usdKrw;

  // 종목별 합산(보유자 여러 명 → 수량 합계), 열린 시장만
  const bySym = new Map<string, { name: string; qty: number; market: "KR" | "US" }>();
  for (const p of positions) {
    if (!p?.symbol || !(p.quantity > 0)) continue;
    const sym = p.symbol.trim().toUpperCase();
    const market = p.currency === "KRW" ? "KR" : p.currency === "USD" ? "US" : null;
    if (!market || (market === "KR" && !includeKr) || (market === "US" && !includeUs)) continue;
    if (market === "KR" && !isKrxListedEquityCode(sym.replace(/^(KRX:|KQ:)/, ""))) continue;
    const cur = bySym.get(sym) ?? { name: p.name || sym, qty: 0, market };
    cur.qty += p.quantity;
    bySym.set(sym, cur);
  }
  if (bySym.size === 0) return { ...out, skipped: "열린 시장 보유 종목 없음" };

  const usSyms = [...bySym].filter(([, v]) => v.market === "US").map(([s]) => s);
  const krSyms = [...bySym].filter(([, v]) => v.market === "KR").map(([s]) => s);
  const quotes = new Map<string, { price: number; prevClose: number }>();
  if (usSyms.length > 0 && kisCredentialsConfigured() && usdKrw > 0) {
    if (diagnose && !usOpen) {
      for (const s of usSyms) {
        const q = await getKisUsQuote(s, { regularOnly: true }).catch(() => null);
        if (q && q.price > 0 && q.prevClose > 0) quotes.set(s, { price: q.price, prevClose: q.prevClose });
      }
    } else {
      const kis = await getKisUsQuotes(usSyms).catch(() => null);
      for (const s of usSyms) {
        const q = kis?.[s];
        if (q && q.price > 0 && q.prevClose > 0) quotes.set(s, { price: q.price, prevClose: q.prevClose });
      }
    }
  }
  await Promise.all(
    krSyms.map(async (s) => {
      const q = await fetchNaverQuote(s.replace(/^(KRX:|KQ:)/, ""));
      if (q) quotes.set(s, q);
    }),
  );

  type Row = { sym: string; name: string; market: "KR" | "US"; pct: number; valueKrw: number; pnlKrw: number };
  const rows: Row[] = [];
  for (const [sym, v] of bySym) {
    const q = quotes.get(sym);
    if (!q) {
      out.diag.missingQuotes.push(sym);
      continue;
    }
    const fx = v.market === "US" ? usdKrw : 1;
    rows.push({
      sym,
      name: v.name,
      market: v.market,
      pct: (q.price / q.prevClose - 1) * 100,
      valueKrw: v.qty * q.price * fx,
      pnlKrw: v.qty * (q.price - q.prevClose) * fx,
    });
  }
  if (rows.length === 0) {
    return { ...out, skipped: usdKrw > 0 ? "시세 조회 실패" : "직전 일별 기록에 환율 없음 → 미국 종목 계산 불가" };
  }

  // 중복 방지 날짜: 미국 종목은 미국 거래일, 국내는 한국 날짜 (자정을 넘겨도 같은 장은 같은 날)
  const dateFor = (m: "KR" | "US") => (m === "US" ? et.ymd : kst.ymd);
  const portfolioDate = usOpen ? et.ymd : kst.ymd;
  const dates = [...new Set([...rows.map((r) => dateFor(r.market)), portfolioDate])];
  const { data: logs } = await admin
    .from("price_move_alert_logs")
    .select("symbol, date")
    .eq("sync_key", alertKey)
    .eq("briefing_slot", "surge")
    .in("date", dates);
  const sentByDate = new Map<string, Map<string, number>>();
  for (const d of dates) {
    sentByDate.set(d, maxSentBands((logs ?? []).filter((l) => String(l.date) === d).map((l) => String(l.symbol))));
  }
  const sentText = (id: string, d: string) => {
    const m = sentByDate.get(d)!;
    const up = m.get(`${id}|up`);
    const down = m.get(`${id}|down`);
    return [up ? `+${up}` : "", down ? `−${down}` : ""].filter(Boolean).join(" ");
  };

  const totalPnl = rows.reduce((s, r) => s + r.pnlKrw, 0);
  if (prevTotal > 0) {
    const pPct = (totalPnl / prevTotal) * 100;
    out.diag.portfolioPct = pPct;
    const band = surgeBand(pPct, SURGE_PORTFOLIO_START, SURGE_PORTFOLIO_STEP);
    if (shouldSendSurge("PORTFOLIO", band, sentByDate.get(portfolioDate)!)) {
      out.lines.push(`<b>포트폴리오 ${pctFmt(pPct)}</b> (오늘 손익 약 ${krwFmt(totalPnl)})`);
      out.newLogs.push({ sync_key: alertKey, symbol: surgeLogKey("PORTFOLIO", band), date: portfolioDate, briefing_slot: "surge", change_pct: pPct });
    }
  }

  for (const r of [...rows].sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct))) {
    const c = customSurge(r.sym);
    const weightPct = prevTotal > 0 ? (r.valueKrw / prevTotal) * 100 : null;
    const d = dateFor(r.market);
    let rule: string;
    let band = 0;
    if (c !== undefined) {
      rule = c > 0 ? `직접 ±${c}%` : "끄기";
      band = c > 0 ? surgeBand(r.pct, c, c) : 0; // 직접 정한 종목은 비중과 무관
    } else if (weightPct !== null && weightPct < SURGE_STOCK_MIN_WEIGHT_PCT) {
      rule = `기본(비중 ${SURGE_STOCK_MIN_WEIGHT_PCT}% 미만 제외)`;
    } else {
      rule = `기본 ±${SURGE_STOCK_START}%`;
      band = surgeBand(r.pct, SURGE_STOCK_START, SURGE_STOCK_STEP);
    }
    const send = shouldSendSurge(r.sym, band, sentByDate.get(d)!);
    out.diag.rows.push({
      symbol: r.sym,
      pct: Math.round(r.pct * 100) / 100,
      weightPct: weightPct === null ? null : Math.round(weightPct * 10) / 10,
      rule,
      band,
      sentBands: sentText(r.sym, d),
      wouldSend: send,
    });
    if (!send) continue;
    const label = r.market === "KR" && r.name ? r.name : r.sym;
    out.lines.push(`${r.pct >= 0 ? "🔺" : "🔻"} ${esc(label)} ${pctFmt(r.pct)} · 영향 ${krwFmt(r.pnlKrw)}`);
    out.newLogs.push({ sync_key: alertKey, symbol: surgeLogKey(r.sym, band), date: d, briefing_slot: "surge", change_pct: r.pct });
  }
  return out;
}

export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && (req.headers.get("authorization") ?? "") !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const now = new Date();
  const alertKey = process.env.TELEGRAM_ALERT_SYNC_KEY?.trim() ?? "";
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (alertKey.length < 8 || !botToken || !chatId) {
    console.warn("[price-surge] 환경변수 미설정");
    return NextResponse.json({ ok: false, skipped: "TELEGRAM_ALERT_SYNC_KEY/BOT_TOKEN/CHAT_ID 미설정" });
  }
  const ev = await evaluateSurge(alertKey, now, false);
  if (ev.skipped !== "장 시간 아님") {
    // Vercel 로그에서 왜 안 왔는지 볼 수 있게 요약만 남긴다(비밀값 없음)
    console.log(
      `[price-surge] kr=${ev.krOpen} us=${ev.usOpen} skipped=${ev.skipped ?? "-"} send=${ev.lines.length} ` +
        ev.diag.rows.map((r) => `${r.symbol}:${r.pct}%/${r.rule}/b${r.band}/sent[${r.sentBands}]`).join(" "),
    );
  }
  if (ev.skipped) return NextResponse.json({ ok: true, skipped: ev.skipped });
  if (ev.lines.length === 0) return NextResponse.json({ ok: true, sent: false, checked: ev.diag.rows.length });

  const kst = partsIn("Asia/Seoul", now);
  const hhmm = `${String(Math.floor(kst.min / 60)).padStart(2, "0")}:${String(kst.min % 60).padStart(2, "0")}`;
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  const text = [
    `🚨 <b>급등락 알림</b> (${hhmm} KST · ${ev.usOpen ? "미국장" : "국장"})`,
    ...ev.lines,
    `<i>기준: 종목 ±${SURGE_STOCK_START}%부터 ${SURGE_STOCK_STEP}%p마다(종목별 설정 우선) · 포트폴리오 ±${SURGE_PORTFOLIO_START}%부터 ${SURGE_PORTFOLIO_STEP}%p마다</i>`,
    ...(host ? [`https://${esc(host)}`] : []),
  ].join("\n");
  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true }),
    cache: "no-store",
  }).catch(() => null);
  if (!res?.ok) {
    console.error(`[price-surge] 텔레그램 전송 실패 status=${res?.status ?? "network"}`);
    return NextResponse.json({ ok: false, error: "텔레그램 전송 실패" }, { status: 502 });
  }

  const admin = createSupabaseAdmin();
  const up = await admin?.from("price_move_alert_logs").upsert(ev.newLogs, { onConflict: "sync_key,symbol,date,briefing_slot" });
  if (up?.error) console.error(`[price-surge] 로그 저장 실패: ${up.error.message}`);
  return NextResponse.json({ ok: true, sent: true, lines: ev.lines.length });
}

/**
 * POST /api/alert/price-surge { sync_key } — 급등락 점검(전송·기록 없음).
 * 대시보드 「급등락 점검」 버튼용: 저장된 「급」 기준, 종목별 등락률·적용 기준·오늘 이미 보낸 단계, 지금이라면 보낼지.
 * 장이 닫혀 있으면 미국 종목은 마지막 정규장 기준으로 계산한다.
 */
export async function POST(req: NextRequest) {
  let body: { sync_key?: unknown };
  try {
    body = (await req.json()) as { sync_key?: unknown };
  } catch {
    return NextResponse.json({ error: "JSON 파싱 실패" }, { status: 400 });
  }
  const syncKey = typeof body.sync_key === "string" ? body.sync_key.trim() : "";
  if (syncKey.length < 8) return NextResponse.json({ error: "sync_key가 필요합니다." }, { status: 400 });
  const alertKey = process.env.TELEGRAM_ALERT_SYNC_KEY?.trim() ?? "";
  const ev = await evaluateSurge(syncKey, new Date(), true);
  return NextResponse.json({
    ok: !ev.skipped,
    skipped: ev.skipped ?? null,
    isAlertAccount: alertKey.length >= 8 && alertKey === syncKey,
    marketOpenNow: { kr: ev.krOpen, us: ev.usOpen },
    usdKrw: ev.diag.usdKrw,
    portfolioPct: ev.diag.portfolioPct === null ? null : Math.round(ev.diag.portfolioPct * 100) / 100,
    thresholds: ev.diag.thresholds,
    missingQuotes: ev.diag.missingQuotes,
    rows: ev.diag.rows,
    wouldSendLines: ev.lines.length,
  });
}
