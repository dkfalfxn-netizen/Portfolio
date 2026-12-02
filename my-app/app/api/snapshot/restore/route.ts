import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * 과거 기록 복구(/api/snapshot/repair) 되돌리기 — 복구 적용 때 내려받은 백업(before)에서
 * 선택한 보유자의 값만 원래대로 되돌린다. 다른 보유자 값은 현재 그대로 두고 total_value만 재계산.
 *
 * POST { sync_key, owners: string[], before: { [date]: { owner_values, breakdown_values } }, from?, to? }
 *   from/to(YYYY-MM-DD)를 주면 그 범위 날짜만 되돌린다.
 * 응답에 되돌리기 직전 값(current)을 담는다(재백업용).
 */
type Rec = Record<string, number>;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

export async function POST(req: NextRequest) {
  let body: { sync_key?: unknown; owners?: unknown; before?: unknown; from?: unknown; to?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "JSON 파싱 실패" }, { status: 400 });
  }
  const syncKey = typeof body.sync_key === "string" ? body.sync_key.trim() : "";
  if (syncKey.length < 8) return NextResponse.json({ error: "sync_key가 필요합니다." }, { status: 400 });
  const owners = Array.isArray(body.owners) ? body.owners.filter((o): o is string => typeof o === "string" && o.trim() !== "") : [];
  if (owners.length === 0) return NextResponse.json({ error: "되돌릴 보유자를 선택하세요." }, { status: 400 });
  const before = body.before && typeof body.before === "object" ? (body.before as Record<string, { owner_values?: Rec; breakdown_values?: Rec }>) : null;
  if (!before) return NextResponse.json({ error: "백업(before) 데이터가 없습니다." }, { status: 400 });

  const rangeFrom = typeof body.from === "string" && YMD.test(body.from) ? body.from : null;
  const rangeTo = typeof body.to === "string" && YMD.test(body.to) ? body.to : null;

  const admin = createSupabaseAdmin();
  if (!admin) return NextResponse.json({ error: "Supabase가 설정되지 않았습니다." }, { status: 503 });

  const restored: string[] = [];
  const skipped: { date: string; reason: string }[] = [];
  const current: Record<string, { owner_values: unknown; breakdown_values: unknown; total_value: unknown }> = {};
  const errors: string[] = [];

  for (const [date, b] of Object.entries(before)) {
    if ((rangeFrom && date < rangeFrom) || (rangeTo && date > rangeTo)) continue;
    if (!YMD.test(date) || !b?.owner_values) {
      skipped.push({ date, reason: "형식 오류" });
      continue;
    }
    const { data: row, error } = await admin
      .from("portfolio_daily_snapshots")
      .select("owner_values, breakdown_values, total_value")
      .eq("sync_key", syncKey)
      .eq("date", date)
      .maybeSingle();
    if (error) {
      errors.push(`${date}: ${error.message}`);
      continue;
    }
    if (!row) {
      skipped.push({ date, reason: "서버에 해당 날짜 기록 없음" });
      continue;
    }
    const ov: Rec = { ...((row.owner_values as Rec) ?? {}) };
    const bv: Rec = { ...((row.breakdown_values as Rec) ?? {}) };
    let changed = false;
    for (const owner of owners) {
      const oldV = b.owner_values[owner];
      if (typeof oldV !== "number") continue;
      if (ov[owner] !== oldV) changed = true;
      ov[owner] = oldV;
      const prefix = `${owner} · `;
      if (b.breakdown_values) {
        for (const k of Object.keys(bv)) if (k.startsWith(prefix)) delete bv[k];
        for (const [k, v] of Object.entries(b.breakdown_values)) if (k.startsWith(prefix)) bv[k] = v;
      }
    }
    if (!changed) continue;
    current[date] = { owner_values: row.owner_values, breakdown_values: row.breakdown_values, total_value: row.total_value };
    const total = Object.values(ov).reduce((s, v) => s + (Number.isFinite(v) ? v : 0), 0);
    const { error: upErr } = await admin
      .from("portfolio_daily_snapshots")
      .update({ owner_values: ov, breakdown_values: bv, total_value: total })
      .eq("sync_key", syncKey)
      .eq("date", date);
    if (upErr) errors.push(`${date}: ${upErr.message}`);
    else restored.push(date);
  }

  return NextResponse.json({ ok: errors.length === 0, owners, restoredDates: restored, skipped, errors, current });
}
