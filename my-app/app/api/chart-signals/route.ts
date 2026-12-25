import { NextRequest, NextResponse } from "next/server";
import { scanChartEvents } from "@/lib/chart-signal-scan";
import { isKrxListedEquityCode } from "@/lib/finance-symbols";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * 일봉 차트 변화 점검(확인용, 발송 없음): GET /api/chart-signals?symbols=MU,SOXX,381180
 * 시장 데이터만 다루며 포트폴리오 정보는 읽지 않는다. 한 번에 최대 20종목.
 */
export async function GET(req: NextRequest) {
  const syms = (req.nextUrl.searchParams.get("symbols") ?? "")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
    .slice(0, 20);
  if (syms.length === 0) return NextResponse.json({ error: "symbols 파라미터가 필요합니다." }, { status: 400 });
  const isKr = (s: string) => isKrxListedEquityCode(s.replace(/^(KRX:|KQ:)/, ""));
  const [us, kr] = await Promise.all([
    scanChartEvents(syms.filter((s) => !isKr(s)), "US"),
    scanChartEvents(syms.filter(isKr), "KR"),
  ]);
  return NextResponse.json({
    events: { ...us.events, ...kr.events },
    bars: { ...us.bars, ...kr.bars },
    errors: [...us.errors, ...kr.errors],
  });
}
