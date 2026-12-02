import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { todayKST } from "@/lib/date-utils";
import { notifySnapshotSkippedByTelegram } from "@/lib/snapshot-alert";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * 일별 기록 보류 텔레그램 알림 테스트 — 실제 실패 때와 같은 문구에 [테스트] 표시를 붙여 1통 보낸다.
 * POST { sync_key } — 등록된 동기화 키일 때만 전송(아무나 호출해 알림을 보내지 못하게).
 */
export async function POST(req: NextRequest) {
  let body: { sync_key?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "JSON 파싱 실패" }, { status: 400 });
  }
  const syncKey = typeof body.sync_key === "string" ? body.sync_key.trim() : "";
  if (syncKey.length < 8) return NextResponse.json({ error: "sync_key가 필요합니다." }, { status: 400 });

  const admin = createSupabaseAdmin();
  if (!admin) return NextResponse.json({ error: "Supabase가 설정되지 않았습니다." }, { status: 503 });
  const { data: snap, error } = await admin
    .from("portfolio_snapshots")
    .select("positions")
    .eq("sync_key", syncKey)
    .maybeSingle();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!snap) return NextResponse.json({ error: "등록되지 않은 동기화 키입니다." }, { status: 404 });

  const positions = (Array.isArray(snap.positions) ? snap.positions : []) as { symbol?: string; currency?: string }[];
  const usSymbols = [
    ...new Set(positions.filter((p) => p.currency === "USD" && p.symbol).map((p) => String(p.symbol).trim().toUpperCase())),
  ].sort();

  const sent = await notifySnapshotSkippedByTelegram(usSymbols.length > 0 ? usSymbols : ["(미국 종목 없음)"], todayKST(), {
    test: true,
  });
  if (!sent) {
    return NextResponse.json({ error: "텔레그램 전송 실패 (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID 확인)" }, { status: 502 });
  }
  return NextResponse.json({ ok: true });
}
