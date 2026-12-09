import { BuyJournalEntry, Position } from "@/lib/portfolio-types";

const lotCost = (b: BuyJournalEntry) => b.qty * b.buyPrice;
const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * 정산환율(매수 2영업일 뒤 09:00 KST)을 보유표 매입환율에 반영한다. 순수 함수.
 *
 *  - 새로 추가한 종목(position.purchaseFxPending): 매입환율을 그 매수일의 정산환율로 교체.
 *  - 이미 보유 중인 종목의 추가 매수(매수기록 fxPending + fxAtAdd): 보유표 매입환율에는 추가분이
 *    fxAtAdd(추가 당시 환율)로 섞여 있으므로, 추가분의 달러 원가 비중만큼만 정산환율과의 차이를 더한다.
 *      새 환율 = 기존 환율 + (정산환율 − fxAtAdd) × (추가분 달러 원가 ÷ 보유 전체 달러 원가)
 *
 * rateByDate: 매수일(YYYY-MM-DD) → 정산환율. 여기에 있는 날짜만 처리한다.
 */
export function applyFxSettlementToPositions(
  positions: Position[],
  buyJournal: BuyJournalEntry[],
  rateByDate: Record<string, number>,
): { positions: Position[]; changed: boolean } {
  let changed = false;
  const next = positions.map((p) => {
    if (p.currency !== "USD") return p;
    const posCost = p.quantity * p.avgPrice;
    const pendingLots = buyJournal.filter(
      (b) =>
        b.fxPending === true &&
        b.currency === "USD" &&
        b.owner === p.owner &&
        b.symbol === p.symbol &&
        typeof b.fxAtAdd === "number" &&
        Number.isFinite(b.fxAtAdd) &&
        b.fxAtAdd > 0,
    );
    const ownDate = p.purchaseFxPending && typeof p.purchaseDate === "string" ? p.purchaseDate : null;
    // 포지션 자체의 정산대기 날짜와 같은 날 매수분은 포지션 교체로 함께 처리되므로 제외
    const addOnLots = pendingLots.filter((b) => b.date !== ownDate);

    let rate = p.purchaseUsdKrw;
    let out: Position = p;
    let touched = false;

    if (ownDate && rateByDate[ownDate] != null) {
      const settle = rateByDate[ownDate];
      const wOther =
        posCost > 0 ? Math.min(1, addOnLots.reduce((s, b) => s + lotCost(b), 0) / posCost) : 0;
      const atAdd = p.purchaseFxAtAdd;
      if (wOther > 0 && typeof rate === "number" && rate > 0 && typeof atAdd === "number" && atAdd > 0) {
        // 정산 전에 다른 날짜 추가 매수가 섞였으면, 처음 매수분 비중만큼만 보정
        rate = rate + (settle - atAdd) * (1 - wOther);
      } else {
        rate = settle;
      }
      const { purchaseFxPending: _drop, ...rest } = p;
      void _drop;
      out = rest;
      touched = true;
    }

    for (const b of addOnLots) {
      const settle = rateByDate[b.date];
      if (settle == null) continue;
      if (typeof rate !== "number" || !(rate > 0) || !(posCost > 0)) continue;
      const w = Math.min(1, lotCost(b) / posCost);
      rate = rate + (settle - (b.fxAtAdd as number)) * w;
      touched = true;
    }

    if (!touched || typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) {
      return touched ? out : p;
    }
    changed = true;
    return { ...out, purchaseUsdKrw: round3(rate) };
  });
  // 포지션 pending만 해제되고 환율이 무효였던 경우도 변경으로 본다
  if (!changed && next.some((p, i) => p !== positions[i])) changed = true;
  return { positions: changed ? next : positions, changed };
}
