import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import {
  sanitizeRebalanceCalculatorForOwners,
  type RebalanceCalculatorByOwnerWire,
} from "@/lib/portfolio-target-weights";
import {
  filterAlertThresholdsForOwners,
  sanitizeAlertThresholdsMap,
  type AlertThresholdsByKey,
} from "@/lib/alert-thresholds";

const MIN_KEY_LEN = 8;

/** supabase-js가 네트워크 실패 시 영문 기술 메시지를 주는 경우 한국어 안내로 바꿉니다 */
function friendlyDbError(message: string): string {
  const m = message.toLowerCase();
  if (m.includes("fetch failed") || m.includes("econnrefused") || m.includes("enotfound") || m.includes("getaddrinfo")) {
    return "Supabase에 연결하지 못했습니다. Vercel의 NEXT_PUBLIC_SUPABASE_URL이 대시보드 Project URL과 한 글자도 같게 맞는지, 프로젝트가 일시 중지(Paused) 상태가 아닌지 확인하세요.";
  }
  return message;
}

function isNetworkLayerError(message: string): boolean {
  const m = message.toLowerCase();
  return m.includes("fetch failed") || m.includes("econnrefused") || m.includes("enotfound") || m.includes("getaddrinfo");
}

/** Supabase가 알 수 없는 컬럼(마이그레이션 전) 오류인지 대략 판별 */
function isLikelyMissingColumnError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    (m.includes("column") && (m.includes("does not exist") || m.includes("unknown"))) ||
    m.includes("alert_thresholds") ||
    m.includes("buy_journal")
  );
}

/** 배포 후 브라우저에서 GET /api/sync 로 Supabase·테이블 연결 여부 확인 */
export async function GET() {
  const admin = createSupabaseAdmin();
  if (!admin) {
    return NextResponse.json(
      {
        ok: false,
        supabaseConfigured: false,
        hint: "Vercel 환경 변수 NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY를 확인한 뒤 다시 배포하세요. 값 앞뒤 공백·줄바꿈이 없어야 합니다.",
      },
      { status: 503 },
    );
  }
  const { error } = await admin.from("portfolio_snapshots").select("sync_key").limit(1);
  if (error) {
    const network = isNetworkLayerError(error.message);
    return NextResponse.json(
      {
        ok: false,
        supabaseConfigured: true,
        tableError: friendlyDbError(error.message),
        hint: network
          ? "URL/프로젝트 상태를 먼저 확인하세요. fetch failed는 보통 테이블이 없어서가 아니라 Supabase 주소에 연결 자체가 안 될 때 납니다."
          : "Supabase SQL 편집기에서 supabase/portfolio_snapshots.sql을 실행해 테이블을 만드세요.",
      },
      { status: 500 },
    );
  }
  return NextResponse.json({
    ok: true,
    supabaseConfigured: true,
    tableReachable: true,
  });
}

const HOLDINGS_SORT_MODES = new Set(["manual", "valueAsc", "valueDesc", "group"]);

/** 클라이언트와 동일한 키만 허용해 jsonb에 저장 */
function parseHoldingsSortFromJson(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [name, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && HOLDINGS_SORT_MODES.has(v)) {
      out[name] = v;
    }
  }
  return out;
}

type PushBody = {
  action: "push";
  key: string;
  positions: unknown;
  cashByOwner: unknown;
  holdingsSortByOwner?: unknown;
  ownerNames?: unknown;
  sellLogByOwner?: unknown;
  buyJournal?: unknown;
  targetStockWeightByOwner?: unknown;
  ownerScratchpadByOwner?: unknown;
  rebalanceCalculatorByOwner?: unknown;
  /** 키: `보유자::티커`(대문자) */
  alertThresholdsByPosition?: unknown;
  /** 동기화 시점 대시보드 환율 — 텔레그램이 "대시보드가 본 값"을 재현하는 데 사용 */
  usdKrw?: unknown;
  eurKrw?: unknown;
};

type SellLogCurrency = "USD" | "EUR" | "KRW";
type SellLogEntry = {
  id: string;
  date: string;
  symbol: string;
  name: string;
  qty: number;
  sellPrice: number;
  avgPrice: number;
  currency: SellLogCurrency;
  fxRate: number;
  realizedKrw: number;
  note?: string;
};

function parseSellLogCurrency(raw: unknown): SellLogCurrency | null {
  return raw === "USD" || raw === "EUR" || raw === "KRW" ? raw : null;
}

function sanitizeSellLogForOwners(
  raw: unknown,
  allowed: Set<string>,
): Record<string, SellLogEntry[]> {
  const out: Record<string, SellLogEntry[]> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [owner, entries] of Object.entries(raw as Record<string, unknown>)) {
    if (!allowed.has(owner) || !Array.isArray(entries)) continue;
    const cleaned: SellLogEntry[] = [];
    for (const item of entries) {
      if (!item || typeof item !== "object") continue;
      const e = item as Record<string, unknown>;
      // 클라이언트와 동일한 최소 기준(id·symbol·qty·realizedKrw)으로만 검증.
      // name·fxRate 등 누락 필드는 기본값으로 복원해 서버 저장 시 소실 방지.
      const id = typeof e.id === "string" ? e.id.trim() : "";
      const symbol = typeof e.symbol === "string" ? e.symbol.trim() : "";
      const qty = Number(e.qty);
      const realizedKrw = Number(e.realizedKrw);
      // qty > 0 강제: 0·음수는 무효 거래로 차단
      if (!id || !symbol || !Number.isFinite(qty) || qty <= 0 || !Number.isFinite(realizedKrw)) continue;

      const currency = parseSellLogCurrency(e.currency) ?? "KRW";
      const date = typeof e.date === "string" ? e.date.trim() : "";
      const name = typeof e.name === "string" && e.name.trim() ? e.name.trim() : symbol;
      // Number() 강제 변환: 클라이언트가 문자열로 전송해도 올바르게 파싱
      const sellPriceRaw = Number(e.sellPrice);
      const avgPriceRaw = Number(e.avgPrice);
      const sellPrice = Number.isFinite(sellPriceRaw) && sellPriceRaw >= 0 ? sellPriceRaw : 0;
      const avgPrice = Number.isFinite(avgPriceRaw) && avgPriceRaw >= 0 ? avgPriceRaw : 0;
      const fxRate = typeof e.fxRate === "number" && Number.isFinite(e.fxRate) && (e.fxRate as number) > 0 ? e.fxRate : 1;
      const note = typeof e.note === "string" && e.note.trim() ? e.note.trim() : undefined;
      cleaned.push({
        id,
        date,
        symbol,
        name,
        qty,
        sellPrice,
        avgPrice,
        currency,
        fxRate,
        realizedKrw,
        note,
      });
    }
    out[owner] = cleaned;
  }
  return out;
}

type BuyJournalCurrency = "USD" | "EUR" | "KRW";
type BuyJournalEntry = {
  id: string;
  date: string;
  owner: string;
  symbol: string;
  name: string;
  qty: number;
  buyPrice: number;
  currency: BuyJournalCurrency;
  fxRate: number;
  totalKrw: number;
  fxPending?: boolean;
};

/** 클라이언트 BUY_JOURNAL_MAX와 동일 — 서버 저장 상한 */
const BUY_JOURNAL_MAX = 500;

/** 매수저널 검증: 클라이언트 loadBuyJournal과 동일 최소 기준(id·owner·symbol·qty>0) */
function sanitizeBuyJournalForOwners(raw: unknown, allowed: Set<string>): BuyJournalEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: BuyJournalEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const e = item as Record<string, unknown>;
    const id = typeof e.id === "string" ? e.id.trim() : "";
    const owner = typeof e.owner === "string" ? e.owner.trim() : "";
    const symbol = typeof e.symbol === "string" ? e.symbol.trim() : "";
    const qty = Number(e.qty);
    if (!id || !owner || !symbol || !allowed.has(owner)) continue;
    if (!Number.isFinite(qty) || qty <= 0) continue;
    const currency: BuyJournalCurrency =
      e.currency === "USD" || e.currency === "EUR" || e.currency === "KRW" ? e.currency : "KRW";
    const buyPriceRaw = Number(e.buyPrice);
    const buyPrice = Number.isFinite(buyPriceRaw) && buyPriceRaw >= 0 ? buyPriceRaw : 0;
    const fxRate =
      typeof e.fxRate === "number" && Number.isFinite(e.fxRate) && e.fxRate > 0 ? e.fxRate : 1;
    const totalKrwRaw = Number(e.totalKrw);
    const totalKrw = Number.isFinite(totalKrwRaw) ? totalKrwRaw : qty * buyPrice * fxRate;
    out.push({
      id,
      date: typeof e.date === "string" ? e.date.trim() : "",
      owner,
      symbol,
      name: typeof e.name === "string" && e.name.trim() ? e.name.trim() : symbol,
      qty,
      buyPrice,
      currency,
      fxRate,
      totalKrw,
      ...(e.fxPending === true ? { fxPending: true } : {}),
      ...(e.fxPending === true && typeof e.fxAtAdd === "number" && Number.isFinite(e.fxAtAdd) && e.fxAtAdd > 0
        ? { fxAtAdd: e.fxAtAdd }
        : {}),
    });
  }
  return out.slice(-BUY_JOURNAL_MAX);
}

function parseOwnerNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const name = item.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

function parseCashPairInfer(raw: unknown): { usd: number; krw: number } {
  if (!raw || typeof raw !== "object") return { usd: 0, krw: 0 };
  const o = raw as { usd?: unknown; krw?: unknown };
  const usd = Number(o.usd ?? 0);
  const krw = Number(o.krw ?? 0);
  return {
    usd: Number.isFinite(usd) && usd >= 0 ? usd : 0,
    krw: Number.isFinite(krw) && krw >= 0 ? krw : 0,
  };
}

function inferOwnerNamesFromSnapshot(row: {
  owner_names?: unknown;
  positions?: unknown;
  cash_by_owner?: unknown;
  holdings_sort_by_owner?: unknown;
  sell_log_by_owner?: unknown;
}): string[] {
  const explicit = parseOwnerNames(row.owner_names);
  if (explicit.length > 0) {
    return explicit;
  }
  const fromPositions = Array.isArray(row.positions)
    ? row.positions
        .map((p) => (p && typeof p === "object" ? (p as { owner?: unknown }).owner : undefined))
        .filter((name): name is string => typeof name === "string")
    : [];
  /** 레거시: 잔액 0인 cash 키만으로는 보유자 부활하지 않도록 제외 (정렬 JSON 키도 제외) */
  const fromCash: string[] = [];
  if (row.cash_by_owner && typeof row.cash_by_owner === "object") {
    for (const [name, value] of Object.entries(row.cash_by_owner as Record<string, unknown>)) {
      if (typeof name !== "string" || !name.trim()) continue;
      const { usd, krw } = parseCashPairInfer(value);
      if (usd > 0 || krw > 0) fromCash.push(name);
    }
  }
  const fromSellLog: string[] = [];
  if (row.sell_log_by_owner && typeof row.sell_log_by_owner === "object") {
    for (const [name, entries] of Object.entries(row.sell_log_by_owner as Record<string, unknown>)) {
      if (typeof name !== "string" || !name.trim()) continue;
      if (Array.isArray(entries) && entries.length > 0) fromSellLog.push(name);
    }
  }
  return parseOwnerNames([...fromPositions, ...fromCash, ...fromSellLog]);
}

function sanitizePositionsForOwners(positions: unknown, allowed: Set<string>): unknown[] {
  if (!Array.isArray(positions)) return [];
  return positions.filter((p) => {
    if (!p || typeof p !== "object") return false;
    const owner = (p as { owner?: unknown }).owner;
    return typeof owner === "string" && allowed.has(owner);
  });
}

function sanitizeCashForOwners(
  cash: unknown,
  allowed: Set<string>,
): Record<string, unknown> {
  if (!cash || typeof cash !== "object") return {};
  const obj = cash as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const name of allowed) {
    if (Object.prototype.hasOwnProperty.call(obj, name)) {
      out[name] = obj[name];
    }
  }
  return out;
}

function sanitizeHoldingsSortForOwners(
  sort: Record<string, string>,
  allowed: Set<string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(sort)) {
    if (allowed.has(k)) out[k] = v;
  }
  return out;
}

type TargetMap = Record<string, Record<string, number>>;

/** 보유자별 메모 문자열(jsonb): 보유자당 최대 길이 */
const MAX_OWNER_SCRATCH_LEN = 50_000;

function sanitizeOwnerScratchpadsForOwners(
  raw: unknown,
  allowed: Set<string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [owner, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof owner !== "string" || !owner.trim() || !allowed.has(owner)) continue;
    if (typeof v !== "string") continue;
    let s = v.replace(/\u0000/g, "");
    if (s.length > MAX_OWNER_SCRATCH_LEN) s = s.slice(0, MAX_OWNER_SCRATCH_LEN);
    out[owner] = s;
  }
  return out;
}

function sanitizeTargetStockWeightsForOwners(raw: unknown, allowed: Set<string>): TargetMap {
  const out: TargetMap = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [owner, inner] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof owner !== "string" || !owner.trim() || !allowed.has(owner)) continue;
    if (!inner || typeof inner !== "object" || Array.isArray(inner)) continue;
    const row: Record<string, number> = {};
    for (const [ticker, v] of Object.entries(inner as Record<string, unknown>)) {
      if (typeof ticker !== "string" || !ticker.trim()) continue;
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0 && n <= 100) row[ticker] = n;
    }
    if (Object.keys(row).length) out[owner] = row;
  }
  return out;
}

export async function POST(req: NextRequest) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "JSON 파싱 실패" }, { status: 400 });
  }

  const admin = createSupabaseAdmin();
  if (!admin) {
    return NextResponse.json(
      {
        error:
          "서버에 Supabase가 설정되지 않았습니다. NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY를 확인하세요.",
      },
      { status: 503 },
    );
  }

  const action = (body as { action?: string }).action;
  const key = typeof (body as { key?: unknown }).key === "string" ? (body as { key: string }).key : "";

  if (!key || key.length < MIN_KEY_LEN) {
    return NextResponse.json(
      { error: `동기화 키는 ${MIN_KEY_LEN}자 이상이어야 합니다.` },
      { status: 400 },
    );
  }

  // 자동 push 전 가벼운 확인용: 서버 스냅샷의 updated_at만 반환.
  // 다른 기기가 그 사이 push했는지(서버가 더 최신인지)를 본문 전송 없이 판별한다.
  if (action === "meta") {
    const { data, error } = await admin
      .from("portfolio_snapshots")
      .select("updated_at")
      .eq("sync_key", key)
      .maybeSingle();
    if (error) {
      return NextResponse.json({ error: friendlyDbError(error.message) }, { status: 500 });
    }
    return NextResponse.json({
      found: !!data,
      updated_at: typeof data?.updated_at === "string" ? data.updated_at : null,
    });
  }

  if (action === "pull") {
    let withSellLog = await admin
      .from("portfolio_snapshots")
      .select(
        "positions, cash_by_owner, holdings_sort_by_owner, owner_names, sell_log_by_owner, buy_journal, target_stock_weight_by_owner, owner_scratchpad_by_owner, rebalance_calculator_by_owner, alert_thresholds_by_position, updated_at",
      )
      .eq("sync_key", key)
      .maybeSingle();

    if (withSellLog.error) {
      const msg = (withSellLog.error.message ?? "").toLowerCase();
      // buy_journal·alert_thresholds 컬럼 마이그레이션 전 스키마 폴백 (두 컬럼 모두 제외 후 재시도)
      const maybeMissingAlertCol =
        msg.includes("alert_thresholds") ||
        msg.includes("buy_journal") ||
        (msg.includes("column") && msg.includes("does not exist"));
      if (maybeMissingAlertCol) {
        withSellLog = await admin
          .from("portfolio_snapshots")
          .select(
            "positions, cash_by_owner, holdings_sort_by_owner, owner_names, sell_log_by_owner, target_stock_weight_by_owner, owner_scratchpad_by_owner, rebalance_calculator_by_owner, updated_at",
          )
          .eq("sync_key", key)
          .maybeSingle();
      }
    }

    // 1차 fallback: target_stock_weight_by_owner·owner_scratchpad_by_owner 컬럼 마이그레이션 미적용 시
    const withoutWeightCols = withSellLog.error
      ? await admin
          .from("portfolio_snapshots")
          .select(
            "positions, cash_by_owner, holdings_sort_by_owner, owner_names, sell_log_by_owner, updated_at",
          )
          .eq("sync_key", key)
          .maybeSingle()
      : null;
    // 2차 fallback: owner_names·sell_log_by_owner 컬럼도 없는 아주 오래된 스키마
    const fallback = withoutWeightCols?.error
      ? await admin
          .from("portfolio_snapshots")
          .select("positions, cash_by_owner, holdings_sort_by_owner, updated_at")
          .eq("sync_key", key)
          .maybeSingle()
      : null;
    const data = (withSellLog.data ??
      withoutWeightCols?.data ??
      fallback?.data) as
      | {
          positions?: unknown;
          cash_by_owner?: unknown;
          holdings_sort_by_owner?: unknown;
          owner_names?: unknown;
          sell_log_by_owner?: unknown;
          buy_journal?: unknown;
          target_stock_weight_by_owner?: unknown;
          owner_scratchpad_by_owner?: unknown;
          rebalance_calculator_by_owner?: unknown;
          alert_thresholds_by_position?: unknown;
          updated_at?: string | null;
        }
      | null;
    const error = fallback?.error ?? withoutWeightCols?.error ?? withSellLog.error;

    if (error) {
      return NextResponse.json({ error: friendlyDbError(error.message) }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json({
        found: false,
        positions: [],
        cash_by_owner: {},
        holdings_sort_by_owner: {},
        sell_log_by_owner: {},
        buy_journal: [],
        owner_names: [],
        target_stock_weight_by_owner: {},
        owner_scratchpad_by_owner: {},
        rebalance_calculator_by_owner: {},
        alert_thresholds_by_position: {},
        updated_at: null,
      });
    }
    const ownerList = inferOwnerNamesFromSnapshot(data);
    const allowed = new Set(ownerList);
    const sortParsed = parseHoldingsSortFromJson(data.holdings_sort_by_owner ?? {});
    const sanitizedTargetsSparse = sanitizeTargetStockWeightsForOwners(
      data.target_stock_weight_by_owner,
      allowed,
    );
    const sanitizedCalcSparse = sanitizeRebalanceCalculatorForOwners(
      (data as { rebalance_calculator_by_owner?: unknown }).rebalance_calculator_by_owner ?? {},
      allowed,
    );
    const target_stock_weight_by_owner: TargetMap = {};
    const rebalance_calculator_by_owner: RebalanceCalculatorByOwnerWire = {};
    for (const name of ownerList) {
      if (typeof name !== "string" || !name.trim()) continue;
      const n = name.trim();
      target_stock_weight_by_owner[n] = sanitizedTargetsSparse[n] ?? {};
      rebalance_calculator_by_owner[n] = sanitizedCalcSparse[n] ?? {
        groupTargets: {},
        memberSplits: {},
        memberSplitModes: {},
      };
    }
    const alertThresholdsRaw = (data as { alert_thresholds_by_position?: unknown }).alert_thresholds_by_position;
    const alert_thresholds_by_position = filterAlertThresholdsForOwners(
      sanitizeAlertThresholdsMap(alertThresholdsRaw),
      allowed,
    );
    return NextResponse.json({
      found: true,
      positions: sanitizePositionsForOwners(data.positions, allowed),
      cash_by_owner: sanitizeCashForOwners(data.cash_by_owner, allowed),
      holdings_sort_by_owner: sanitizeHoldingsSortForOwners(sortParsed, allowed),
      sell_log_by_owner: sanitizeSellLogForOwners(data.sell_log_by_owner, allowed),
      buy_journal: sanitizeBuyJournalForOwners(data.buy_journal, allowed),
      owner_names: ownerList,
      target_stock_weight_by_owner,
      owner_scratchpad_by_owner: sanitizeOwnerScratchpadsForOwners(
        data.owner_scratchpad_by_owner,
        allowed,
      ),
      rebalance_calculator_by_owner,
      alert_thresholds_by_position,
      updated_at: data.updated_at,
    });
  }

  if (action === "push") {
    const b = body as PushBody;
    if (!Array.isArray(b.positions) || b.cashByOwner === null || typeof b.cashByOwner !== "object") {
      return NextResponse.json({ error: "positions·cashByOwner 형식이 올바르지 않습니다." }, { status: 400 });
    }

    let holdingsSort: Record<string, string>;
    if ("holdingsSortByOwner" in b && b.holdingsSortByOwner != null && typeof b.holdingsSortByOwner === "object") {
      holdingsSort = parseHoldingsSortFromJson(b.holdingsSortByOwner);
    } else {
      const { data: existing } = await admin
        .from("portfolio_snapshots")
        .select("holdings_sort_by_owner")
        .eq("sync_key", key)
        .maybeSingle();
      holdingsSort = parseHoldingsSortFromJson(existing?.holdings_sort_by_owner ?? {});
    }
    let ownerNames: string[];
    if ("ownerNames" in b) {
      ownerNames = parseOwnerNames(b.ownerNames);
    } else {
      const inferred = [
        ...Object.keys((b.cashByOwner as Record<string, unknown>) ?? {}),
        ...(
          Array.isArray(b.positions)
            ? b.positions
                .map((p) => (p && typeof p === "object" ? (p as { owner?: unknown }).owner : undefined))
                .filter((name): name is string => typeof name === "string")
            : []
        ),
      ];
      ownerNames = parseOwnerNames(inferred);
    }
    if (ownerNames.length === 0) {
      ownerNames = parseOwnerNames([
        ...Object.keys((b.cashByOwner as Record<string, unknown>) ?? {}),
        ...(
          Array.isArray(b.positions)
            ? b.positions
                .map((p) => (p && typeof p === "object" ? (p as { owner?: unknown }).owner : undefined))
                .filter((name): name is string => typeof name === "string")
            : []
        ),
      ]);
    }

    const allowed = new Set(ownerNames);
    const positionsOut = sanitizePositionsForOwners(b.positions, allowed);
    const cashOut = sanitizeCashForOwners(b.cashByOwner, allowed);
    const holdingsSortOut = sanitizeHoldingsSortForOwners(holdingsSort, allowed);
    let sellLogOut: Record<string, SellLogEntry[]>;
    if ("sellLogByOwner" in b) {
      sellLogOut = sanitizeSellLogForOwners(b.sellLogByOwner, allowed);
    } else {
      const { data: existing } = await admin
        .from("portfolio_snapshots")
        .select("sell_log_by_owner")
        .eq("sync_key", key)
        .maybeSingle();
      sellLogOut = sanitizeSellLogForOwners(existing?.sell_log_by_owner ?? {}, allowed);
    }

    let buyJournalOut: BuyJournalEntry[];
    {
      // 목표 비중과 동일 규칙: 비어있으면 서버 기존값 보존.
      // (저널이 없는 다른 기기·구버전 클라이언트의 push가 서버 매수 기록을 지우는 것 방지)
      const incomingRaw = "buyJournal" in b && b.buyJournal != null ? b.buyJournal : null;
      const incomingSanitized =
        incomingRaw != null ? sanitizeBuyJournalForOwners(incomingRaw, allowed) : null;
      const incomingIsEmpty = incomingSanitized == null || incomingSanitized.length === 0;
      if (!incomingIsEmpty) {
        buyJournalOut = incomingSanitized!;
      } else {
        const { data: existing, error: loadErr } = await admin
          .from("portfolio_snapshots")
          .select("buy_journal")
          .eq("sync_key", key)
          .maybeSingle();
        buyJournalOut = loadErr
          ? [] // 컬럼 미생성(마이그레이션 전) — 아래 upsert 폴백에서 buy_journal 자체가 제외됨
          : sanitizeBuyJournalForOwners(
              (existing as { buy_journal?: unknown } | null)?.buy_journal ?? [],
              allowed,
            );
      }
    }

    let targetWeightsOut: TargetMap;
    {
      // 클라이언트에서 보낸 값이 있어도, 비어있으면 서버 기존값을 보존합니다.
      // (빈 localStorage를 가진 다른 기기의 auto-push가 서버 목표 비중을 덮어쓰는 버그 방지)
      const incomingRaw =
        "targetStockWeightByOwner" in b && b.targetStockWeightByOwner != null
          ? b.targetStockWeightByOwner
          : null;
      const incomingSanitized = incomingRaw != null
        ? sanitizeTargetStockWeightsForOwners(incomingRaw, allowed)
        : null;
      const incomingIsEmpty =
        incomingSanitized == null || Object.keys(incomingSanitized).length === 0;

      if (!incomingIsEmpty) {
        // 클라이언트에 실제 데이터가 있는 경우: 클라이언트 값 사용
        targetWeightsOut = incomingSanitized!;
      } else {
        // 클라이언트 값이 비어있는 경우: 서버 기존값을 그대로 유지
        const { data: existing } = await admin
          .from("portfolio_snapshots")
          .select("target_stock_weight_by_owner")
          .eq("sync_key", key)
          .maybeSingle();
        targetWeightsOut = sanitizeTargetStockWeightsForOwners(
          existing?.target_stock_weight_by_owner ?? {},
          allowed,
        );
      }
    }

    let scratchPadsOut: Record<string, string>;
    {
      const incomingRaw =
        "ownerScratchpadByOwner" in b && b.ownerScratchpadByOwner != null ? b.ownerScratchpadByOwner : null;
      const incomingSanitized =
        incomingRaw != null ? sanitizeOwnerScratchpadsForOwners(incomingRaw, allowed) : null;
      const incomingIsEmpty = incomingSanitized == null || Object.keys(incomingSanitized).length === 0;

      if (!incomingIsEmpty) {
        scratchPadsOut = incomingSanitized!;
      } else {
        const { data: existing } = await admin
          .from("portfolio_snapshots")
          .select("owner_scratchpad_by_owner")
          .eq("sync_key", key)
          .maybeSingle();
        scratchPadsOut = sanitizeOwnerScratchpadsForOwners(
          existing?.owner_scratchpad_by_owner ?? {},
          allowed,
        );
      }
    }

    let rebalanceCalculatorOut: RebalanceCalculatorByOwnerWire;
    {
      const incomingRaw =
        "rebalanceCalculatorByOwner" in b && b.rebalanceCalculatorByOwner != null
          ? b.rebalanceCalculatorByOwner
          : null;
      const incomingSanitized =
        incomingRaw != null
          ? sanitizeRebalanceCalculatorForOwners(incomingRaw, allowed)
          : null;
      const incomingIsEmpty =
        incomingSanitized == null || Object.keys(incomingSanitized).length === 0;
      if (!incomingIsEmpty) {
        rebalanceCalculatorOut = incomingSanitized!;
      } else {
        const { data: existing } = await admin
          .from("portfolio_snapshots")
          .select("rebalance_calculator_by_owner")
          .eq("sync_key", key)
          .maybeSingle();
        rebalanceCalculatorOut = sanitizeRebalanceCalculatorForOwners(
          (existing as { rebalance_calculator_by_owner?: unknown } | null)?.rebalance_calculator_by_owner ?? {},
          allowed,
        );
      }
    }

    let alertThresholdsOut: AlertThresholdsByKey;
    if (Object.prototype.hasOwnProperty.call(b, "alertThresholdsByPosition")) {
      const raw = (b as PushBody).alertThresholdsByPosition;
      alertThresholdsOut =
        raw == null ? {} : filterAlertThresholdsForOwners(sanitizeAlertThresholdsMap(raw), allowed);
    } else {
      const res = await admin
        .from("portfolio_snapshots")
        .select("alert_thresholds_by_position")
        .eq("sync_key", key)
        .maybeSingle();
      alertThresholdsOut = res.error
        ? {}
        : filterAlertThresholdsForOwners(
            sanitizeAlertThresholdsMap(
              (res.data as { alert_thresholds_by_position?: unknown } | null)?.alert_thresholds_by_position,
            ),
            allowed,
          );
    }

    // 동기화 시점 환율(있을 때만 저장). 미전송 시 컬럼을 payload에서 빼서 서버 기존값 보존.
    const fxUsdRaw = Number((b as PushBody).usdKrw);
    const fxEurRaw = Number((b as PushBody).eurKrw);
    const fxCols: { usd_krw?: number; eur_krw?: number } = {};
    if (Number.isFinite(fxUsdRaw) && fxUsdRaw > 0) fxCols.usd_krw = fxUsdRaw;
    if (Number.isFinite(fxEurRaw) && fxEurRaw > 0) fxCols.eur_krw = fxEurRaw;

    const updatedAt = new Date().toISOString();
    const payload = {
      sync_key: key,
      positions: positionsOut,
      cash_by_owner: cashOut,
      holdings_sort_by_owner: holdingsSortOut,
      owner_names: ownerNames,
      sell_log_by_owner: sellLogOut,
      buy_journal: buyJournalOut,
      target_stock_weight_by_owner: targetWeightsOut,
      owner_scratchpad_by_owner: scratchPadsOut,
      rebalance_calculator_by_owner: rebalanceCalculatorOut,
      alert_thresholds_by_position: alertThresholdsOut,
      ...fxCols,
      updated_at: updatedAt,
    };
    let withOwnerNames = await admin
      .from("portfolio_snapshots")
      .upsert(payload, { onConflict: "sync_key" });
    // usd_krw·eur_krw 컬럼 미생성(supabase/portfolio_snapshots_fx.sql 미실행) 폴백.
    // 환율 컬럼만 빼고 나머지(owner_names·sell_log 등)는 보존해 재시도 — 데이터 손실 방지.
    if (
      withOwnerNames.error &&
      Object.keys(fxCols).length > 0 &&
      /usd_krw|eur_krw/.test(withOwnerNames.error.message)
    ) {
      const { usd_krw: _dropUsd, eur_krw: _dropEur, ...restNoFx } = payload;
      withOwnerNames = await admin
        .from("portfolio_snapshots")
        .upsert(restNoFx, { onConflict: "sync_key" });
    }
    // buy_journal 컬럼 미생성(supabase/buy_journal_column.sql 미실행) 폴백
    if (withOwnerNames.error && isLikelyMissingColumnError(withOwnerNames.error.message)) {
      const { buy_journal: _dropBuyJournal, ...restNoBuyJournal } = payload;
      withOwnerNames = await admin
        .from("portfolio_snapshots")
        .upsert(restNoBuyJournal, { onConflict: "sync_key" });
    }
    if (withOwnerNames.error && isLikelyMissingColumnError(withOwnerNames.error.message)) {
      const { alert_thresholds_by_position: _drop, buy_journal: _dropBj, ...rest } = payload;
      withOwnerNames = await admin
        .from("portfolio_snapshots")
        .upsert(rest, { onConflict: "sync_key" });
    }
    // owner_names·sell_log_by_owner 컬럼이 없는 구 스키마 폴백.
    // 스키마 오류일 때만 재시도 — 네트워크 오류 등 다른 원인엔 그대로 실패 반환.
    const error =
      withOwnerNames.error && isLikelyMissingColumnError(withOwnerNames.error.message)
        ? (
            await admin
              .from("portfolio_snapshots")
              .upsert(
                {
                  sync_key: key,
                  positions: positionsOut,
                  cash_by_owner: cashOut,
                  holdings_sort_by_owner: holdingsSortOut,
                  target_stock_weight_by_owner: targetWeightsOut,
                  owner_scratchpad_by_owner: scratchPadsOut,
                  rebalance_calculator_by_owner: rebalanceCalculatorOut,
                  alert_thresholds_by_position: alertThresholdsOut,
                  updated_at: updatedAt,
                },
                { onConflict: "sync_key" },
              )
          ).error
        : withOwnerNames.error;

    let resolvedError = error;
    if (resolvedError && isLikelyMissingColumnError(resolvedError.message)) {
      resolvedError = (
        await admin
          .from("portfolio_snapshots")
          .upsert(
            {
              sync_key: key,
              positions: positionsOut,
              cash_by_owner: cashOut,
              holdings_sort_by_owner: holdingsSortOut,
              target_stock_weight_by_owner: targetWeightsOut,
              owner_scratchpad_by_owner: scratchPadsOut,
              rebalance_calculator_by_owner: rebalanceCalculatorOut,
              updated_at: updatedAt,
            },
            { onConflict: "sync_key" },
          )
      ).error;
    }

    if (resolvedError) {
      return NextResponse.json({ error: friendlyDbError(resolvedError.message) }, { status: 500 });
    }
    return NextResponse.json({ ok: true, updated_at: updatedAt });
  }

  if (action === "pushTargetWeights") {
    const raw = (body as { targetStockWeightByOwner?: unknown }).targetStockWeightByOwner;
    const padBody = body as { ownerScratchpadByOwner?: unknown };
    if (raw != null && (typeof raw !== "object" || Array.isArray(raw))) {
      return NextResponse.json(
        { error: "targetStockWeightByOwner 형식이 올바르지 않습니다." },
        { status: 400 },
      );
    }
    if (
      "ownerScratchpadByOwner" in padBody &&
      padBody.ownerScratchpadByOwner != null &&
      (typeof padBody.ownerScratchpadByOwner !== "object" || Array.isArray(padBody.ownerScratchpadByOwner))
    ) {
      return NextResponse.json(
        { error: "ownerScratchpadByOwner 형식이 올바르지 않습니다." },
        { status: 400 },
      );
    }
    const calcBody = body as { rebalanceCalculatorByOwner?: unknown };
    if (
      "rebalanceCalculatorByOwner" in calcBody &&
      calcBody.rebalanceCalculatorByOwner != null &&
      (typeof calcBody.rebalanceCalculatorByOwner !== "object" || Array.isArray(calcBody.rebalanceCalculatorByOwner))
    ) {
      return NextResponse.json(
        { error: "rebalanceCalculatorByOwner 형식이 올바르지 않습니다." },
        { status: 400 },
      );
    }
    const { data: row, error: loadErr } = await admin
      .from("portfolio_snapshots")
      .select("owner_names, target_stock_weight_by_owner, owner_scratchpad_by_owner, rebalance_calculator_by_owner")
      .eq("sync_key", key)
      .maybeSingle();
    if (loadErr) {
      return NextResponse.json({ error: friendlyDbError(loadErr.message) }, { status: 500 });
    }
    if (!row) {
      return NextResponse.json(
        {
          error: "서버에 잔고가 없습니다. 먼저 잔고를 『서버로 올리기』한 뒤 다시 시도하세요.",
        },
        { status: 404 },
      );
    }
    const namesFromRow = parseOwnerNames((row as { owner_names?: unknown }).owner_names);
    const allowed = new Set(namesFromRow);
    if (allowed.size === 0 && raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const k of Object.keys(raw as Record<string, unknown>)) {
        if (typeof k === "string" && k.trim()) allowed.add(k);
      }
    }
    const nextSlice = sanitizeTargetStockWeightsForOwners(raw === undefined || raw === null ? {} : raw, allowed);
    const prev = sanitizeTargetStockWeightsForOwners(
      (row as { target_stock_weight_by_owner?: unknown }).target_stock_weight_by_owner ?? {},
      new Set(allowed),
    );
    const merged: TargetMap = { ...prev, ...nextSlice };
    const prevScratch = sanitizeOwnerScratchpadsForOwners(
      (row as { owner_scratchpad_by_owner?: unknown }).owner_scratchpad_by_owner ?? {},
      new Set(allowed),
    );
    let mergedScratch: Record<string, string>;
    if (!Object.prototype.hasOwnProperty.call(padBody, "ownerScratchpadByOwner")) {
      mergedScratch = prevScratch;
    } else {
      const rawPad = padBody.ownerScratchpadByOwner;
      const nextPad = sanitizeOwnerScratchpadsForOwners(
        rawPad === undefined || rawPad === null ? {} : rawPad,
        allowed,
      );
      mergedScratch = { ...prevScratch, ...nextPad };
    }
    const prevCalc = sanitizeRebalanceCalculatorForOwners(
      (row as { rebalance_calculator_by_owner?: unknown }).rebalance_calculator_by_owner ?? {},
      new Set(allowed),
    );
    let mergedCalc: RebalanceCalculatorByOwnerWire;
    if (!Object.prototype.hasOwnProperty.call(calcBody, "rebalanceCalculatorByOwner")) {
      mergedCalc = prevCalc;
    } else {
      const incoming = calcBody.rebalanceCalculatorByOwner;
      const nextCalc = sanitizeRebalanceCalculatorForOwners(
        incoming === undefined || incoming === null ? {} : incoming,
        allowed,
      );
      mergedCalc = { ...prevCalc, ...nextCalc };
    }
    const updatedAt = new Date().toISOString();
    const { error: upErr } = await admin
      .from("portfolio_snapshots")
      .update({
        target_stock_weight_by_owner: merged,
        owner_scratchpad_by_owner: mergedScratch,
        rebalance_calculator_by_owner: mergedCalc,
        updated_at: updatedAt,
      })
      .eq("sync_key", key);
    if (upErr) {
      return NextResponse.json({ error: friendlyDbError(upErr.message) }, { status: 500 });
    }
    return NextResponse.json({ ok: true, updated_at: updatedAt });
  }

  return NextResponse.json(
    { error: "action은 meta, pull, push, pushTargetWeights 중 하나여야 합니다." },
    { status: 400 },
  );
}
