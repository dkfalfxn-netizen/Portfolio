/**
 * 일별 스냅샷 복구 계산(순수 함수) — /api/snapshot/repair 에서 사용. 규칙은 라우트 주석 참고.
 */
export type RepairSnapRow = {
  date: string;
  owner_values: Record<string, number> | null;
  breakdown_values: Record<string, number> | null;
  total_value: number | null;
  usd_krw: number | null;
};

/** KST 날짜 d 기록에 해당하는 미국 종가: 미국 거래일 < d 중 가장 최근 */
export function closeBefore(closes: Record<string, number>, kstDate: string): { date: string; close: number } | null {
  let best: string | null = null;
  for (const d of Object.keys(closes)) {
    if (d < kstDate && (best === null || d > best)) best = d;
  }
  return best ? { date: best, close: closes[best]! } : null;
}

export function computeSnapshotRepairs({
  rows,
  groupsByOwner,
  mixedGroups,
  lastTrade,
  closesBySymbol,
}: {
  rows: RepairSnapRow[];
  groupsByOwner: Map<string, Map<string, { symbol: string; qty: number }[]>>;
  mixedGroups: Set<string>;
  lastTrade: Map<string, string>;
  closesBySymbol: Record<string, Record<string, number>>;
}) {
  // 그룹별 암시 가격(고정 여부 판정용) — 날짜별
  const implied = (row: RepairSnapRow, owner: string, label: string, items: { qty: number }[]): number | null => {
    const v = row.breakdown_values?.[`${owner} · ${label}`];
    const fx = Number(row.usd_krw);
    const qty = items.reduce((s, x) => s + x.qty, 0);
    if (typeof v !== "number" || !(v > 0) || !(fx > 0) || !(qty > 0)) return null;
    return v / (qty * fx);
  };

  type Change = {
    date: string;
    owner: string;
    group: string;
    before: number;
    after: number;
    closes: Record<string, { usDate: string; close: number }>;
  };
  const changes: Change[] = [];
  const skipped: { date: string; owner: string; group: string; reason: string }[] = [];
  const updates: { date: string; owner_values: Record<string, number>; breakdown_values: Record<string, number>; total_value: number }[] = [];
  const before: Record<string, { owner_values: unknown; breakdown_values: unknown; total_value: unknown }> = {};

  for (const row of rows) {
    const fx = Number(row.usd_krw);
    if (!(fx > 0) || !row.owner_values || !row.breakdown_values) continue;
    const ov = { ...row.owner_values };
    const bv = { ...row.breakdown_values };
    let changed = false;

    for (const [owner, groups] of groupsByOwner) {
      for (const [label, items] of groups) {
        const key = `${owner} · ${label}`;
        if (mixedGroups.has(key)) continue;
        const oldV = bv[key];
        if (typeof oldV !== "number" || !(oldV > 0) || typeof ov[owner] !== "number") continue;

        const imp = implied(row, owner, label, items);
        const repeated =
          imp !== null &&
          rows.some((r) => {
            if (r.date === row.date) return false;
            const o = implied(r, owner, label, items);
            return o !== null && Math.abs(o - imp) / imp < 1e-6;
          });
        if (!repeated) continue; // 날마다 값이 바뀐 정상 기록

        const traded = items.find((x) => {
          const t = lastTrade.get(`${owner}|${x.symbol}`);
          return t !== undefined && t >= row.date;
        });
        if (traded) {
          skipped.push({ date: row.date, owner, group: label, reason: `${traded.symbol} 이후 매매 기록 있음(수량 불확실)` });
          continue;
        }

        const used: Change["closes"] = {};
        let newV = 0;
        let ok = true;
        for (const x of items) {
          const c = closesBySymbol[x.symbol] ? closeBefore(closesBySymbol[x.symbol]!, row.date) : null;
          if (!c) {
            ok = false;
            break;
          }
          used[x.symbol] = { usDate: c.date, close: c.close };
          newV += x.qty * c.close * fx;
        }
        if (!ok) {
          skipped.push({ date: row.date, owner, group: label, reason: "종가 조회 실패" });
          continue;
        }
        if (Math.abs(newV - oldV) / newV < 0.01) continue;

        ov[owner] = ov[owner]! - oldV + newV;
        bv[key] = newV;
        changed = true;
        changes.push({ date: row.date, owner, group: label, before: Math.round(oldV), after: Math.round(newV), closes: used });
      }
    }

    if (changed) {
      before[row.date] = { owner_values: row.owner_values, breakdown_values: row.breakdown_values, total_value: row.total_value };
      const total = Object.values(ov).reduce((s, v) => s + (Number.isFinite(v) ? v : 0), 0);
      updates.push({ date: row.date, owner_values: ov, breakdown_values: bv, total_value: total });
    }
  }

  return { changes, skipped, updates, before };
}
