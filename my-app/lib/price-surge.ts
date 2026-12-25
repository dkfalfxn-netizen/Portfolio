/**
 * 급등락 알림 기준(순수 함수).
 *  - 개별 종목: 전일 대비 ±5% 이상, 이후 3%p마다(5·8·11…) 한 번씩. 총자산 대비 비중 1% 미만 종목은 제외(잡음 방지).
 *  - 포트폴리오(열린 시장 종목들의 오늘 손익 ÷ 직전 일별 기록 총자산): ±3% 이상, 이후 1%p마다(3·4·5…).
 * 같은 날·같은 방향·같은 단계는 한 번만 보낸다(기록된 최고 단계보다 높아질 때만).
 */
export const SURGE_STOCK_START = 5;
export const SURGE_STOCK_STEP = 3;
export const SURGE_STOCK_MIN_WEIGHT_PCT = 1;
export const SURGE_PORTFOLIO_START = 3;
export const SURGE_PORTFOLIO_STEP = 1;

/** 등락률이 넘은 가장 높은 단계(부호 포함). 시작값 미만이면 0. 예: 9.2%, start 5, step 3 → 8 */
export function surgeBand(pct: number, start: number, step: number): number {
  const a = Math.abs(pct);
  if (!Number.isFinite(a) || a < start) return 0;
  const band = start + Math.floor((a - start) / step + 1e-9) * step;
  return pct < 0 ? -band : band;
}

/** 로그 키: "MU|+5" / "PORTFOLIO|-3" */
export function surgeLogKey(id: string, band: number): string {
  return `${id}|${band > 0 ? "+" : ""}${band}`;
}

/** 이미 보낸 로그 키들에서, id·방향별 최고 단계 */
export function maxSentBands(keys: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const k of keys) {
    const i = k.lastIndexOf("|");
    if (i <= 0) continue;
    const id = k.slice(0, i);
    const band = Number(k.slice(i + 1));
    if (!Number.isFinite(band) || band === 0) continue;
    const dirKey = `${id}|${band > 0 ? "up" : "down"}`;
    const cur = out.get(dirKey) ?? 0;
    if (Math.abs(band) > Math.abs(cur)) out.set(dirKey, band);
  }
  return out;
}

/** 이번에 보낼지: 넘은 단계가 같은 방향으로 이미 보낸 단계보다 높을 때만 */
export function shouldSendSurge(id: string, band: number, sent: Map<string, number>): boolean {
  if (band === 0) return false;
  const prev = sent.get(`${id}|${band > 0 ? "up" : "down"}`) ?? 0;
  return Math.abs(band) > Math.abs(prev);
}
