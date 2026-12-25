import { getKisKrDailyCloseSeries, getKisUsDailyCloseSeries } from "@/lib/kis-quote";
import { detectChartEvents, type ChartEvent } from "@/lib/chart-signals";

/** 종목들의 일봉 차트 변화 — 서버 전용. KIS 호출 제한을 피하려고 4개씩 나눠 조회. 실패 종목은 errors에. */
export async function scanChartEvents(
  symbols: string[],
  market: "US" | "KR",
): Promise<{ events: Record<string, ChartEvent[]>; bars: Record<string, number>; errors: string[] }> {
  const uniq = [...new Set(symbols.map((s) => s.trim().toUpperCase()).filter(Boolean))];
  const events: Record<string, ChartEvent[]> = {};
  const bars: Record<string, number> = {};
  const errors: string[] = [];
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < uniq.length; i += 4) {
    if (i > 0) await sleep(200);
    await Promise.all(
      uniq.slice(i, i + 4).map(async (s) => {
        const closes = await (market === "US" ? getKisUsDailyCloseSeries(s) : getKisKrDailyCloseSeries(s)).catch(() => null);
        if (!closes || closes.length < 22) {
          errors.push(s);
          return;
        }
        bars[s] = closes.length;
        const ev = detectChartEvents(closes);
        if (ev.length > 0) events[s] = ev;
      }),
    );
  }
  return { events, bars, errors };
}
