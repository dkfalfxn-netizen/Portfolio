/**
 * 일봉 차트 변화 감지(순수 함수) — 마지막 두 봉(어제→오늘 종가)에서 "새로 생긴" 신호만 돌려준다.
 * 같은 상태가 이어지는 날은 다시 알리지 않도록 모두 "전환" 기준이다.
 *  - 20일선·60일선 돌파/이탈
 *  - RSI(14, Wilder) 70 돌파(과열) / 30 하회(과매도)
 *  - 볼린저밴드(20, 2σ) 상단 돌파 / 하단 이탈
 *  - MACD(12, 26, 9) 골든크로스 / 데드크로스
 *  - 100일(받은 기간 전체) 신고가 / 신저가 — 첫날만
 */
export type ChartEvent = { kind: string; label: string; tone: "up" | "down" };

function smaAt(c: number[], n: number, i: number): number | null {
  if (i + 1 < n) return null;
  let s = 0;
  for (let k = i - n + 1; k <= i; k++) s += c[k]!;
  return s / n;
}

function bbAt(c: number[], i: number, n = 20, mult = 2): { upper: number; lower: number } | null {
  const mid = smaAt(c, n, i);
  if (mid === null) return null;
  let v = 0;
  for (let k = i - n + 1; k <= i; k++) v += (c[k]! - mid) ** 2;
  const sd = Math.sqrt(v / n);
  return { upper: mid + mult * sd, lower: mid - mult * sd };
}

function emaSeries(c: number[], n: number): number[] {
  const out: number[] = [];
  const a = 2 / (n + 1);
  c.forEach((x, i) => out.push(i === 0 ? x : a * x + (1 - a) * out[i - 1]!));
  return out;
}

/** Wilder RSI 시계열(앞 period개는 NaN) */
function rsiSeries(c: number[], period = 14): number[] {
  const out = c.map(() => NaN);
  if (c.length <= period) return out;
  let g = 0;
  let l = 0;
  for (let i = 1; i <= period; i++) {
    const d = c[i]! - c[i - 1]!;
    if (d >= 0) g += d;
    else l -= d;
  }
  g /= period;
  l /= period;
  out[period] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = period + 1; i < c.length; i++) {
    const d = c[i]! - c[i - 1]!;
    g = (g * (period - 1) + Math.max(d, 0)) / period;
    l = (l * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

/** closes: 오래된 순 일봉 종가 */
export function detectChartEvents(closes: number[]): ChartEvent[] {
  const c = closes.filter((x) => Number.isFinite(x) && x > 0);
  const n = c.length;
  if (n < 22) return [];
  const t = n - 1;
  const y = n - 2;
  const ev: ChartEvent[] = [];

  for (const p of [20, 60]) {
    const a = smaAt(c, p, y);
    const b = smaAt(c, p, t);
    if (a === null || b === null) continue;
    if (c[y]! <= a && c[t]! > b) ev.push({ kind: `ma${p}_up`, label: `${p}일선 상향 돌파`, tone: "up" });
    if (c[y]! >= a && c[t]! < b) ev.push({ kind: `ma${p}_down`, label: `${p}일선 하향 이탈`, tone: "down" });
  }

  const rsi = rsiSeries(c);
  if (Number.isFinite(rsi[y]) && Number.isFinite(rsi[t])) {
    if (rsi[y]! <= 70 && rsi[t]! > 70) ev.push({ kind: "rsi_hot", label: `RSI 70 돌파(과열, ${rsi[t]!.toFixed(0)})`, tone: "up" });
    if (rsi[y]! >= 30 && rsi[t]! < 30) ev.push({ kind: "rsi_cold", label: `RSI 30 하회(과매도, ${rsi[t]!.toFixed(0)})`, tone: "down" });
  }

  const bbY = bbAt(c, y);
  const bbT = bbAt(c, t);
  if (bbY && bbT) {
    if (c[y]! <= bbY.upper && c[t]! > bbT.upper) ev.push({ kind: "bb_upper", label: "볼린저 상단 돌파", tone: "up" });
    if (c[y]! >= bbY.lower && c[t]! < bbT.lower) ev.push({ kind: "bb_lower", label: "볼린저 하단 이탈", tone: "down" });
  }

  if (n >= 35) {
    const e12 = emaSeries(c, 12);
    const e26 = emaSeries(c, 26);
    const macd = c.map((_, i) => e12[i]! - e26[i]!);
    const sig = emaSeries(macd, 9);
    const dy = macd[y]! - sig[y]!;
    const dt = macd[t]! - sig[t]!;
    if (dy <= 0 && dt > 0) ev.push({ kind: "macd_golden", label: "MACD 골든크로스", tone: "up" });
    if (dy >= 0 && dt < 0) ev.push({ kind: "macd_dead", label: "MACD 데드크로스", tone: "down" });
  }

  const before = c.slice(0, y);
  if (before.length >= 20) {
    const maxB = Math.max(...before);
    const minB = Math.min(...before);
    const yHigh = c[y]! > maxB;
    const yLow = c[y]! < minB;
    if (c[t]! > Math.max(maxB, c[y]!) && !yHigh) ev.push({ kind: "high", label: `${n}일 신고가`, tone: "up" });
    if (c[t]! < Math.min(minB, c[y]!) && !yLow) ev.push({ kind: "low", label: `${n}일 신저가`, tone: "down" });
  }
  return ev;
}
