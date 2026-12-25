/**
 * 한국투자증권(KIS) 미국 현재가 조회 — 서버 전용.
 *
 * Railway의 broker.py / auth.py 로직을 Vercel 서버리스로 이식한 것.
 *  - appkey/secret은 서버 env(KIS_APP_KEY/KIS_APP_SECRET)에서만 읽음 → 브라우저에 절대 노출 안 됨.
 *  - KIS는 토큰 발급을 분당 1회로 제한 → Vercel은 stateless라 토큰을 Supabase(kis_token_cache)에 캐시해 재사용.
 *  - 시세 거래소 코드: 미국 거래소 운영(프리04:00~애프터20:00 ET)엔 NAS/NYS/AMS(라이브),
 *    그 외 야간(=한국 낮)엔 주간거래 BAQ/BAY/BAA(블루오션). _us_market_session과 동일.
 *
 * ⚠️ 이 파일은 서버(Route Handler)에서만 import. 클라이언트 컴포넌트에서 쓰지 말 것.
 */
import { createSupabaseAdmin } from "@/lib/supabase/admin";

export type KisUsQuote = {
  symbol: string;
  excd: string;
  price: number;
  prevClose: number;
  change: number;
  changeRate: number;
  volume: number;
  asOf: string;
  /** 프리·애프터 시간에 KIS 분봉 최신 체결가로 채운 값이면 세션 표시. (없으면 현재체결가 API 값) */
  extended?: "pre" | "post";
};

function kisBaseUrl(): string {
  const env = (process.env.KIS_ENV ?? "live").trim().toLowerCase();
  return env === "paper" || env === "vts"
    ? "https://openapivts.koreainvestment.com:29443"
    : "https://openapi.koreainvestment.com:9443";
}
const kisAppKey = () => (process.env.KIS_APP_KEY ?? "").trim();
const kisAppSecret = () => (process.env.KIS_APP_SECRET ?? "").trim();

export function kisCredentialsConfigured(): boolean {
  return kisAppKey().length > 0 && kisAppSecret().length > 0;
}

/** 미국 시세 코드 선택: 'regular'(NAS/NYS/AMS, 04:00~20:00 ET 평일) / 'extended'(BAQ/BAY/BAA, 야간·주말). */
export function usMarketSession(): "regular" | "extended" {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const wd = parts.find((p) => p.type === "weekday")?.value ?? "";
  if (wd === "Sat" || wd === "Sun") return "extended";
  const hh = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const mm = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  const etMin = (hh % 24) * 60 + mm;
  return etMin >= 4 * 60 && etMin < 20 * 60 ? "regular" : "extended";
}

/** 미국 프리(04:00~09:30 ET)·애프터(16:00~20:00 ET) 시간이면 그 구분, 아니면 null. 평일만. */
export function usExtendedHoursNow(now: Date = new Date()): "pre" | "post" | null {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const wd = parts.find((p) => p.type === "weekday")?.value ?? "";
  if (wd === "Sat" || wd === "Sun") return null;
  const hh = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const mm = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  const etMin = (hh % 24) * 60 + mm;
  if (etMin >= 4 * 60 && etMin < 9 * 60 + 30) return "pre";
  if (etMin >= 16 * 60 && etMin < 20 * 60) return "post";
  return null;
}

/** 미국 동부 날짜 YYYYMMDD */
function etYmd(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(now).replace(/-/g, "");
}

const REGULAR_TRY_ORDER = ["NAS", "NYS", "AMS"];
const DAYTIME_TRY_ORDER = ["BAQ", "BAY", "BAA"];

function moneyFloat(v: unknown): number {
  const n = typeof v === "string" ? parseFloat(v.replace(/,/g, "")) : Number(v);
  return Number.isFinite(n) ? n : 0;
}

// ── 토큰: 메모리(웜 인스턴스) + Supabase(영속) 캐시 ──────────────────────────
let memToken = "";
let memExpSec = 0;
const RENEW_BEFORE = 60; // 만료 60초 전까지 사용

async function issueAndStoreToken(nowSec: number): Promise<string> {
  const res = await fetch(`${kisBaseUrl()}/oauth2/tokenP`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      appkey: kisAppKey(),
      appsecret: kisAppSecret(),
    }),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`KIS 토큰 발급 실패 (status ${res.status})`);
  const j = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!j.access_token) throw new Error("KIS 토큰 응답에 access_token 없음");
  memToken = j.access_token;
  memExpSec = nowSec + (Number(j.expires_in) || 86400);
  const sb = createSupabaseAdmin();
  if (sb) {
    await sb.from("kis_token_cache").upsert({
      id: "default",
      access_token: memToken,
      expires_at: Math.floor(memExpSec),
      updated_at: new Date().toISOString(),
    });
  }
  return memToken;
}

let tokenInFlight: Promise<string> | null = null;

async function resolveToken(): Promise<string> {
  const nowSec = Date.now() / 1000;
  if (memToken && nowSec < memExpSec - RENEW_BEFORE) return memToken;

  const sb = createSupabaseAdmin();
  if (sb) {
    const { data } = await sb
      .from("kis_token_cache")
      .select("access_token, expires_at")
      .eq("id", "default")
      .maybeSingle();
    const exp = Number(data?.expires_at);
    if (data?.access_token && Number.isFinite(exp) && nowSec < exp - RENEW_BEFORE) {
      memToken = data.access_token;
      memExpSec = exp;
      return memToken;
    }
  }

  try {
    return await issueAndStoreToken(nowSec);
  } catch (e) {
    // 발급 실패(분당 1회 제한 등) → 다른 인스턴스가 막 갱신했을 수 있으니 Supabase 재확인
    if (sb) {
      const { data } = await sb
        .from("kis_token_cache")
        .select("access_token, expires_at")
        .eq("id", "default")
        .maybeSingle();
      const exp = Number(data?.expires_at);
      if (data?.access_token && Number.isFinite(exp) && nowSec < exp - RENEW_BEFORE) {
        memToken = data.access_token;
        memExpSec = exp;
        return memToken;
      }
    }
    throw e;
  }
}

/** 동시 호출(일괄 조회의 병렬 종목들)이 토큰을 중복 발급하지 않도록 in-flight 공유. */
async function getToken(): Promise<string> {
  const nowSec = Date.now() / 1000;
  if (memToken && nowSec < memExpSec - RENEW_BEFORE) return memToken;
  if (!tokenInFlight) {
    tokenInFlight = resolveToken().finally(() => {
      tokenInFlight = null;
    });
  }
  return tokenInFlight;
}

/** 최근 KIS 현재가 조회 실패 사유(진단용 — 크론 실패 알림에 표시). 비밀값은 담지 않는다. */
let lastKisError: string | null = null;
/** 초당 호출 제한(EGW00201)에 걸린 횟수 — 일괄 조회에서 재시도 여부 판단 */
let rateLimitHits = 0;
/** 종목별로 마지막에 시세가 나온 거래소 코드(세션별). 다음 조회 때 그 거래소부터 시도해 호출 수를 줄인다. */
const lastGoodExcd = new Map<string, string>();
export function getLastKisError(): string | null {
  return lastKisError;
}

async function fetchPriceForExcd(
  token: string,
  ticker: string,
  excd: string,
): Promise<{ last: number; base: number; diff: number; rate: number; tvol: number } | null> {
  const url =
    `${kisBaseUrl()}/uapi/overseas-price/v1/quotations/price` +
    `?AUTH=&EXCD=${encodeURIComponent(excd)}&SYMB=${encodeURIComponent(ticker)}`;
  const res = await fetch(url, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      authorization: `Bearer ${token}`,
      appkey: kisAppKey(),
      appsecret: kisAppSecret(),
      tr_id: "HHDFS00000300",
      custtype: "P",
    },
    cache: "no-store",
  });
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    const msg = /"msg1"\s*:\s*"([^"]*)"/.exec(t)?.[1];
    lastKisError = `HTTP ${res.status}${msg ? ` ${msg}` : ""} (${excd})`;
    if (t.includes("EGW00201") || (msg ?? "").includes("초과")) rateLimitHits++;
    return null;
  }
  const j = (await res.json()) as { output?: Record<string, unknown>; rt_cd?: string; msg1?: string };
  if (j.rt_cd && j.rt_cd !== "0") lastKisError = `${j.msg1 ?? "rt_cd " + j.rt_cd} (${excd})`;
  const o = j.output ?? {};
  return {
    last: moneyFloat(o.last),
    base: moneyFloat(o.base),
    diff: moneyFloat(o.diff),
    rate: moneyFloat(o.rate),
    tvol: moneyFloat(o.tvol),
  };
}

/**
 * 미국 종목 일봉 종가(수정주가) — KIS 해외주식 기간별시세(HHDFS76240000).
 * 반환: { "YYYY-MM-DD"(미국 거래일): 종가 }. 최근 약 100거래일. 실패 → null.
 * 과거 일별 스냅샷 복구용(Yahoo 일봉 실패 시 보조).
 */
export async function getKisUsDailyCloses(symbol: string): Promise<Record<string, number> | null> {
  const sym = (symbol || "").trim().toUpperCase();
  if (!sym || !kisCredentialsConfigured()) return null;
  const token = await getToken();
  for (const excd of REGULAR_TRY_ORDER) {
    try {
      const url =
        `${kisBaseUrl()}/uapi/overseas-price/v1/quotations/dailyprice` +
        `?AUTH=&EXCD=${encodeURIComponent(excd)}&SYMB=${encodeURIComponent(sym)}&GUBN=0&BYMD=&MODP=1`;
      const res = await fetch(url, {
        headers: {
          "content-type": "application/json; charset=utf-8",
          authorization: `Bearer ${token}`,
          appkey: kisAppKey(),
          appsecret: kisAppSecret(),
          tr_id: "HHDFS76240000",
          custtype: "P",
        },
        cache: "no-store",
      });
      if (!res.ok) continue;
      const j = (await res.json()) as { output2?: Array<Record<string, unknown>> };
      const out: Record<string, number> = {};
      for (const row of j.output2 ?? []) {
        const ymd = String(row.xymd ?? "");
        const c = moneyFloat(row.clos);
        if (/^\d{8}$/.test(ymd) && c > 0) out[`${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`] = c;
      }
      if (Object.keys(out).length > 0) return out;
    } catch {
      // 다음 거래소 시도
    }
  }
  return null;
}

/** 미국 종목 1건 현재가. 현재 세션에 맞는 거래소 코드로 조회. 실패·미지원·시세없음 → null. */
export async function getKisUsQuote(
  symbol: string,
  opts: { regularOnly?: boolean } = {},
): Promise<KisUsQuote | null> {
  const sym = (symbol || "").trim().toUpperCase();
  if (!sym || !kisCredentialsConfigured()) return null;
  const token = await getToken();
  const session = usMarketSession();
  const baseOrder = session === "regular" ? REGULAR_TRY_ORDER : DAYTIME_TRY_ORDER;
  const cacheKey = `${session}:${sym}`;
  const known = lastGoodExcd.get(cacheKey);
  const order = known ? [known, ...baseOrder.filter((e) => e !== known)] : baseOrder;
  for (const excd of order) {
    try {
      const r = await fetchPriceForExcd(token, sym, excd);
      if (r && r.last > 0) {
        lastGoodExcd.set(cacheKey, excd);
        // 프리·애프터: 현재체결가 API는 정규장 종가에 머문다 → 분봉의 최신 체결가로 대체
        if (session === "regular" && !opts.regularOnly) {
          const ext = await getKisExtendedHoursQuote(token, sym, excd).catch(() => null);
          if (ext) return ext;
        }
        return {
          symbol: sym,
          excd,
          price: r.last,
          prevClose: r.base,
          change: r.diff,
          changeRate: r.rate,
          volume: r.tvol,
          asOf: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
        };
      }
    } catch {
      // 다음 거래소 시도
    }
  }
  return null;
}

/** 종목별 "오늘(ET) 이전 마지막 정규장 종가" 캐시 — 하루 한 번만 조회 */
const prevRegularCloseCache = new Map<string, { etDate: string; close: number }>();

/** 오늘(ET) 이전 마지막 정규장 종가 — KIS 기간별시세. 프리·애프터 등락률의 기준(대시보드 야후 규칙과 같음) */
async function getPrevRegularClose(token: string, sym: string, excd: string): Promise<number | null> {
  const today = etYmd();
  const hit = prevRegularCloseCache.get(`${excd}:${sym}`);
  if (hit && hit.etDate === today) return hit.close;
  const url =
    `${kisBaseUrl()}/uapi/overseas-price/v1/quotations/dailyprice` +
    `?AUTH=&EXCD=${encodeURIComponent(excd)}&SYMB=${encodeURIComponent(sym)}&GUBN=0&BYMD=&MODP=0`;
  const res = await fetch(url, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      authorization: `Bearer ${token}`,
      appkey: kisAppKey(),
      appsecret: kisAppSecret(),
      tr_id: "HHDFS76240000",
      custtype: "P",
    },
    cache: "no-store",
  });
  if (!res.ok) return null;
  const j = (await res.json()) as { output2?: Array<Record<string, unknown>> };
  let best: { ymd: string; close: number } | null = null;
  for (const row of j.output2 ?? []) {
    const ymd = String(row.xymd ?? "");
    const c = moneyFloat(row.clos);
    if (!/^\d{8}$/.test(ymd) || !(c > 0) || ymd >= today) continue;
    if (!best || ymd > best.ymd) best = { ymd, close: c };
  }
  if (!best) return null;
  prevRegularCloseCache.set(`${excd}:${sym}`, { etDate: today, close: best.close });
  return best.close;
}

/**
 * 미국 종목들의 "오늘(ET) 이전 마지막 정규장 종가" — 일별 자산 기록의 공식 기준가.
 * 데이장·시간외 가격 대신 매일 같은 기준(정규장 종가)으로 기록하기 위함. 실패 종목은 생략.
 */
export async function getKisUsLastRegularCloses(symbols: string[]): Promise<Record<string, number>> {
  const uniq = [...new Set(symbols.map((s) => (s || "").trim().toUpperCase()).filter(Boolean))];
  const out: Record<string, number> = {};
  if (uniq.length === 0 || !kisCredentialsConfigured()) return out;
  const token = await getToken();
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const one = async (sym: string) => {
    const known = lastGoodExcd.get(`regular:${sym}`);
    const order = known ? [known, ...REGULAR_TRY_ORDER.filter((e) => e !== known)] : REGULAR_TRY_ORDER;
    for (const excd of order) {
      try {
        const c = await getPrevRegularClose(token, sym, excd);
        if (c && c > 0) {
          lastGoodExcd.set(`regular:${sym}`, excd);
          out[sym] = c;
          return;
        }
      } catch {
        // 다음 거래소
      }
    }
  };
  const run = async (list: string[]) => {
    for (let i = 0; i < list.length; i += 4) {
      if (i > 0) await sleep(150);
      await Promise.all(list.slice(i, i + 4).map(one));
    }
  };
  await run(uniq);
  const missing = uniq.filter((s) => !out[s]);
  if (missing.length > 0) {
    await sleep(1100);
    await run(missing);
  }
  return out;
}

/**
 * 프리·애프터 시간이면 KIS 분봉(해외주식분봉조회, 프리·애프터 체결 포함)의 최신 체결가로 시세를 만든다.
 * 오늘(ET) 체결이 아직 없거나(프리 직후 등) 조회 실패면 null → 기존 현재체결가 값을 쓴다.
 */
async function getKisExtendedHoursQuote(token: string, sym: string, excd: string): Promise<KisUsQuote | null> {
  const ext = usExtendedHoursNow();
  if (!ext) return null;
  const rows = await fetchMinutePage(token, sym, excd, "", 5);
  const newest = rows[0];
  if (!newest || newest.xymd !== etYmd() || !(newest.last > 0)) return null;
  const prevClose = await getPrevRegularClose(token, sym, excd).catch(() => null);
  if (!prevClose) return null;
  const change = newest.last - prevClose;
  // 분봉 시각(한국시간 kymd/khms) → ISO
  const k = `${newest.kymd.slice(0, 4)}-${newest.kymd.slice(4, 6)}-${newest.kymd.slice(6, 8)}T${newest.khms.slice(0, 2)}:${newest.khms.slice(2, 4)}:${newest.khms.slice(4, 6)}+09:00`;
  const t = Date.parse(k);
  return {
    symbol: sym,
    excd,
    price: newest.last,
    prevClose,
    change,
    changeRate: (change / prevClose) * 100,
    volume: 0,
    asOf: (Number.isFinite(t) ? new Date(t) : new Date()).toISOString().replace(/\.\d{3}Z$/, "Z"),
    extended: ext,
  };
}

/** 여러 종목 일괄 조회. {SYMBOL: quote} 맵 반환(시세 없는 종목은 생략). */
export async function getKisUsQuotes(symbols: string[]): Promise<Record<string, KisUsQuote>> {
  const uniq = [...new Set(symbols.map((s) => (s || "").trim().toUpperCase()).filter(Boolean))];
  const out: Record<string, KisUsQuote> = {};
  // KIS는 초당 호출 수 제한이 있어(초과 시 "초당 거래건수 초과") 종목 수가 많으면 한꺼번에 보내지 않고 나눠 보낸다.
  const CONCURRENCY = 4;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const run = async (list: string[]) => {
    for (let i = 0; i < list.length; i += CONCURRENCY) {
      if (i > 0) await sleep(120);
      await Promise.all(
        list.slice(i, i + CONCURRENCY).map(async (sym) => {
          try {
            const q = await getKisUsQuote(sym);
            if (q) out[sym] = q;
          } catch (e) {
            lastKisError = e instanceof Error ? e.message : String(e); // 토큰 발급 실패 등
          }
        }),
      );
    }
  };
  const hitsBefore = rateLimitHits;
  await run(uniq);
  // 호출 제한에 걸려 빠진 종목이 있으면 잠깐 쉬고 그 종목만 한 번 더
  const missing = uniq.filter((s) => !out[s]);
  if (missing.length > 0 && rateLimitHits > hitsBefore) {
    await sleep(1100);
    await run(missing);
  }
  return out;
}

// ── 미국 분봉(일중 차트) — KIS 해외주식분봉조회 ─────────────────────────────
type KisMinuteRow = { kymd: string; khms: string; xymd: string; xhms: string; last: number };

async function fetchMinutePage(
  token: string,
  ticker: string,
  excd: string,
  keyb: string,
  nrec = 120,
): Promise<KisMinuteRow[]> {
  const url =
    `${kisBaseUrl()}/uapi/overseas-price/v1/quotations/inquire-time-itemchartprice` +
    `?AUTH=&EXCD=${encodeURIComponent(excd)}&SYMB=${encodeURIComponent(ticker)}` +
    `&NMIN=1&PINC=1&NEXT=${keyb ? "1" : ""}&NREC=${nrec}&FILL=&KEYB=${keyb}`;
  const res = await fetch(url, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      authorization: `Bearer ${token}`,
      appkey: kisAppKey(),
      appsecret: kisAppSecret(),
      tr_id: "HHDFS76950200",
      custtype: "P",
    },
    cache: "no-store",
  });
  if (!res.ok) return [];
  const j = (await res.json()) as { output2?: Array<Record<string, unknown>> };
  return (j.output2 ?? [])
    .map((o) => ({
      kymd: String(o.kymd ?? ""),
      khms: String(o.khms ?? ""),
      xymd: String(o.xymd ?? ""),
      xhms: String(o.xhms ?? ""),
      last: moneyFloat(o.last),
    }))
    .filter((r) => r.last > 0 && r.kymd.length === 8 && r.khms.length === 6);
}

/** 다음 페이지 조회키: 마지막(가장 오래된) 행의 거래소 시각 − 1분 (YYYYMMDDHHMMSS). */
function prevMinuteKey(row: KisMinuteRow): string {
  const y = +row.xymd.slice(0, 4), mo = +row.xymd.slice(4, 6) - 1, d = +row.xymd.slice(6, 8);
  const h = +row.xhms.slice(0, 2), mi = +row.xhms.slice(2, 4);
  const t = new Date(Date.UTC(y, mo, d, h, mi - 1, 0));
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(t.getUTCFullYear(), 4)}${p(t.getUTCMonth() + 1)}${p(t.getUTCDate())}${p(t.getUTCHours())}${p(t.getUTCMinutes())}00`;
}

const minuteCache = new Map<string, { at: number; points: number[] }>();
const MINUTE_CACHE_TTL_MS = 30 * 1000;

/**
 * 미국 종목의 "현재 세션" 1분봉 종가 배열(오래된 순).
 *  - 데이장(extended, BAQ/BAY/BAA): 오늘(한국 날짜) 봉만 → 아직 오늘 봉이 없으면 [] (전날 봉을 남기지 않음)
 *  - 프리·정규·애프터(regular, NAS/NYS/AMS): 가장 최근 거래소 날짜의 전체 봉
 * 시세가 없거나 실패하면 null → 호출측이 Yahoo 차트로 폴백.
 */
export async function getKisUsIntraday(symbol: string): Promise<number[] | null> {
  const sym = (symbol || "").trim().toUpperCase();
  if (!sym || !kisCredentialsConfigured()) return null;
  const session = usMarketSession();
  const cacheKey = `${session}:${sym}`;
  const hit = minuteCache.get(cacheKey);
  if (hit && Date.now() - hit.at < MINUTE_CACHE_TTL_MS) return hit.points;

  const token = await getToken();
  const order = session === "regular" ? REGULAR_TRY_ORDER : DAYTIME_TRY_ORDER;
  const kstToday = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" })
    .format(new Date())
    .replace(/-/g, "");
  let answered = false;
  for (const excd of order) {
    try {
      const kept: KisMinuteRow[] = [];
      let keyb = "";
      let newestDay = "";
      for (let page = 0; page < 6; page++) {
        const rows = await fetchMinutePage(token, sym, excd, keyb);
        if (rows.length === 0) break;
        answered = true;
        if (page === 0) newestDay = session === "regular" ? rows[0]!.xymd : kstToday;
        let reachedBoundary = false;
        for (const r of rows) {
          const day = session === "regular" ? r.xymd : r.kymd;
          const inWindow = day === newestDay;
          if (inWindow) kept.push(r);
          else reachedBoundary = true;
        }
        if (reachedBoundary || rows.length < 120) break;
        keyb = prevMinuteKey(rows[rows.length - 1]!);
      }
      if (kept.length >= 2) {
        let pts = kept.reverse().map((r) => r.last);
        const maxPts = 100;
        if (pts.length > maxPts) {
          const step = Math.ceil(pts.length / maxPts);
          const out: number[] = [];
          for (let i = 0; i < pts.length; i += step) out.push(pts[i]!);
          if (out[out.length - 1] !== pts[pts.length - 1]) out.push(pts[pts.length - 1]!);
          pts = out;
        }
        minuteCache.set(cacheKey, { at: Date.now(), points: pts });
        return pts;
      }
    } catch {
      // 다음 거래소 시도
    }
  }
  // 데이장인데 거래소는 응답했으나 오늘 봉이 없음(개장 전) → 빈 배열(전날 차트 대신 "—")
  if (session === "extended" && answered) {
    minuteCache.set(cacheKey, { at: Date.now(), points: [] });
    return [];
  }
  return null;
}

/**
 * 현재 세션이 전체 길이 중 얼마나 진행됐는지(0~1). 차트를 장 초에는 왼쪽에 짧게 그리기 위한 값.
 *  - extended(데이장/BA*): 20:00 ET ~ 04:00 ET (8시간)
 *  - regular(프리·정규·애프터): 04:00 ET ~ 20:00 ET (16시간)
 * 주말 등 세션 판별이 애매하면 1(전체 폭).
 */
export function usSessionProgress(now: Date = new Date()): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const wd = parts.find((p) => p.type === "weekday")?.value ?? "";
  if (wd === "Sat" || wd === "Sun") return 1;
  const hh = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const mm = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  const etMin = (hh % 24) * 60 + mm;
  if (usMarketSession() === "regular") {
    return Math.min(1, Math.max(0, (etMin - 4 * 60) / (16 * 60)));
  }
  const elapsed = etMin >= 20 * 60 ? etMin - 20 * 60 : etMin + 4 * 60;
  return Math.min(1, Math.max(0, elapsed / (8 * 60)));
}

// ── 국내 ETF 구성종목 (KIS: ETF 구성종목시세) ───────────────────────────────

export type KisEtfComponent = {
  /** 구성종목 코드(국내 6자리 등) */
  code: string;
  name: string;
  /** ETF 내 비중(%) */
  weightPct: number | null;
  price: number | null;
  previousClose: number | null;
  changePct: number | null;
};

export type KisEtfComponentsResult = {
  items: KisEtfComponent[];
  /** 비어 있을 때 원인 진단(키 값 등 비밀은 포함하지 않음) — 화면에 힌트로 노출 */
  diag: string;
};

const KIS_ETF_COMPONENT_TTL_MS = 60 * 1000;
const kisEtfComponentCache = new Map<string, { at: number; items: KisEtfComponent[] }>();

function pickStr(o: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

type KisEtfJsonResult =
  | { kind: "notjson"; status: number; text: string }
  | { kind: "json"; ok: boolean; status: number; j: Record<string, unknown>; msg: string };

async function fetchKisEtfComponentJson(code: string): Promise<KisEtfJsonResult> {
  const token = await getToken();
  const url =
    `${kisBaseUrl()}/uapi/etfetn/v1/quotations/inquire-component-stock-price` +
    `?FID_COND_MRKT_DIV_CODE=J&FID_INPUT_ISCD=${encodeURIComponent(code)}&FID_COND_SCR_DIV_CODE=11216`;
  const res = await fetch(url, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      authorization: `Bearer ${token}`,
      appkey: kisAppKey(),
      appsecret: kisAppSecret(),
      tr_id: "FHKST121600C0",
      custtype: "P",
    },
    cache: "no-store",
  });
  const text = await res.text();
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { kind: "notjson", status: res.status, text };
  }
  const msg = `${String(j.msg_cd ?? "")} ${String(j.msg1 ?? "")}`.trim();
  return { kind: "json", ok: res.ok, status: res.status, j, msg };
}

/** 진단용 대조군: 평범한 국내 주식형 ETF(KODEX 200)도 같은 호출로 구성종목이 오는지 확인 */
let kisEtfControlCache: string | null = null;
async function kisEtfControlProbe(): Promise<string> {
  if (kisEtfControlCache) return kisEtfControlCache;
  try {
    const r = await fetchKisEtfComponentJson("069500");
    if (r.kind === "notjson") return `비JSON(HTTP ${r.status})`;
    const o2 = r.j.output2;
    const desc = Array.isArray(o2) ? `array(${o2.length})` : typeof o2;
    kisEtfControlCache = `${desc}${String(r.j.rt_cd) !== "0" ? ` rt_cd=${String(r.j.rt_cd)} ${r.msg}` : ""}`;
    return kisEtfControlCache;
  } catch (e) {
    return `예외(${e instanceof Error ? e.message.slice(0, 40) : "?"})`;
  }
}

/**
 * 국내 ETF 구성종목 + 비중 + 전일대비.
 * ETF 6자리 코드(예: 381180)를 넣는다. 미설정·실패·빈 응답이면 items=[] 와 diag 를 돌려준다.
 */
export async function getKisEtfComponents(etfCode: string): Promise<KisEtfComponentsResult> {
  const code = (etfCode || "").trim().toUpperCase();
  if (!code) return { items: [], diag: "ETF 코드가 비어 있음" };
  if (!kisCredentialsConfigured()) {
    return { items: [], diag: "서버에 KIS_APP_KEY/KIS_APP_SECRET 이 설정되지 않음" };
  }
  const cached = kisEtfComponentCache.get(code);
  if (cached && Date.now() - cached.at < KIS_ETF_COMPONENT_TTL_MS) return { items: cached.items, diag: "" };

  try {
    const r = await fetchKisEtfComponentJson(code);
    if (r.kind === "notjson") return { items: [], diag: `KIS 응답이 JSON이 아님 (HTTP ${r.status}): ${r.text.slice(0, 80)}` };
    const { j, status, msg } = r;
    if (!r.ok) return { items: [], diag: `KIS HTTP ${status} ${msg}`.trim() };
    if (j.rt_cd !== undefined && String(j.rt_cd) !== "0") {
      return { items: [], diag: `KIS rt_cd=${String(j.rt_cd)} ${msg}`.trim() };
    }

    const list = Array.isArray(j.output2) ? (j.output2 as Record<string, unknown>[]) : [];
    if (list.length === 0) {
      const o2 = j.output2;
      const o2desc = Array.isArray(o2) ? `array(${o2.length})` : o2 === null ? "null" : typeof o2;
      const o1 = j.output1 && typeof j.output1 === "object" ? Object.keys(j.output1 as object).slice(0, 8).join(",") : String(typeof j.output1);
      const control = code === "069500" ? "" : ` / 대조 069500=${await kisEtfControlProbe()}`;
      return {
        items: [],
        diag: `KIS 응답에 구성종목(output2) 없음 — rt_cd=${String(j.rt_cd)} msg=${msg || "-"} output2=${o2desc} output1.keys=[${o1}]${control}`,
      };
    }

    const items: KisEtfComponent[] = list
      .map((o): KisEtfComponent => {
        const price = moneyFloat(o.stck_prpr);
        const diffAbs = moneyFloat(o.prdy_vrss);
        const sign = String(o.prdy_vrss_sign ?? "");
        const down = sign === "4" || sign === "5";
        const diff = down ? -Math.abs(diffAbs) : Math.abs(diffAbs);
        let rate = moneyFloat(o.prdy_ctrt);
        if (down && rate > 0) rate = -rate;
        const weight = moneyFloat(o.etf_cnfg_issu_rlim);
        return {
          code: pickStr(o, "stck_shrn_iscd", "stck_iscd", "mksc_shrn_iscd"),
          name: pickStr(o, "hts_kor_isnm", "stck_hnm"),
          weightPct: weight > 0 ? weight : null,
          price: price > 0 ? price : null,
          previousClose: price > 0 ? price - diff : null,
          changePct: price > 0 ? rate : null,
        };
      })
      .filter((x) => x.code.length > 0);

    items.sort((a, b) => (b.weightPct ?? -1) - (a.weightPct ?? -1));
    if (items.length === 0) return { items: [], diag: "KIS 구성종목 항목에 종목코드 필드가 없음" };
    kisEtfComponentCache.set(code, { at: Date.now(), items });
    return { items, diag: "" };
  } catch (e) {
    return { items: [], diag: `KIS 호출 예외: ${e instanceof Error ? e.message : String(e)}`.slice(0, 160) };
  }
}

// ── 일봉 종가 시계열 (차트 변화 알림용) ──────────────────────────────────────

/** 국내 종목·ETF 일봉 종가(오래된 순, 최대 약 100봉) — KIS 국내주식기간별시세(FHKST03010100). 실패 → null */
export async function getKisKrDailyCloseSeries(code: string): Promise<number[] | null> {
  let c = (code || "").trim().toUpperCase();
  if (c.startsWith("KRX:")) c = c.slice(4);
  else if (c.startsWith("KQ:")) c = c.slice(3);
  if (/^[A-Z][0-9A-Z]{6}$/.test(c)) c = c.slice(1);
  if (!/^[0-9][0-9A-Z]{5}$/.test(c) || !kisCredentialsConfigured()) return null;
  const token = await getToken();
  const ymd = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(d).replace(/-/g, "");
  const end = ymd(new Date());
  const start = ymd(new Date(Date.now() - 160 * 86400_000));
  const url =
    `${kisBaseUrl()}/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice` +
    `?FID_COND_MRKT_DIV_CODE=J&FID_INPUT_ISCD=${encodeURIComponent(c)}` +
    `&FID_INPUT_DATE_1=${start}&FID_INPUT_DATE_2=${end}&FID_PERIOD_DIV_CODE=D&FID_ORG_ADJ_PRC=0`;
  try {
    const res = await fetch(url, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        authorization: `Bearer ${token}`,
        appkey: kisAppKey(),
        appsecret: kisAppSecret(),
        tr_id: "FHKST03010100",
        custtype: "P",
      },
      cache: "no-store",
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { output2?: Array<Record<string, unknown>> };
    const rows = (j.output2 ?? [])
      .map((o) => ({ d: String(o.stck_bsop_date ?? ""), c: moneyFloat(o.stck_clpr) }))
      .filter((r) => /^\d{8}$/.test(r.d) && r.c > 0)
      .sort((a, b) => a.d.localeCompare(b.d));
    return rows.length > 0 ? rows.map((r) => r.c) : null;
  } catch {
    return null;
  }
}

/** 미국 종목 일봉 종가(오래된 순, 수정주가, 최대 약 100봉). 실패 → null */
export async function getKisUsDailyCloseSeries(symbol: string): Promise<number[] | null> {
  const m = await getKisUsDailyCloses(symbol);
  if (!m) return null;
  return Object.keys(m)
    .sort()
    .map((k) => m[k]!);
}
