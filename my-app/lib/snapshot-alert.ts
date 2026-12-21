/** 크론 저장 실패(미국 시세 전부 실패) 시 텔레그램으로 "대시보드 열기" 요청. 실패해도 크론은 계속. */
export async function notifySnapshotSkippedByTelegram(
  symbols: string[],
  today: string,
  opts: { test?: boolean; diag?: string } = {},
): Promise<boolean> {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!botToken || !chatId) return false;
  const kstHour = new Date(Date.now() + 9 * 3600 * 1000).getUTCHours();
  const retryLine =
    kstHour < 17 ? "17시에 한 번 더 자동으로 시도합니다." : "오늘 자동 시도는 이번이 마지막이었습니다.";
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const text = [
    ...(opts.test ? ["🧪 <b>[테스트]</b> 실제 실패가 아니라 알림 모양 확인용입니다."] : []),
    "⚠️ <b>일별 자산 기록 보류</b>",
    `미국 종목 시세를 KIS·야후 모두에서 받지 못해 오늘(${esc(today)}) 기록을 저장하지 않았습니다.`,
    `종목: ${esc(symbols.join(", "))}`,
    ...(opts.diag ? [`원인: ${esc(opts.diag)}`] : []),
    retryLine,
    "오늘 안에 대시보드를 한 번 열어주시면 그 시점 값으로 저장됩니다.",
    ...(host ? [`https://${esc(host)}`] : []),
  ].join("\n");
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true }),
      cache: "no-store",
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** 크론 자체가 빠졌거나(미실행) 실패한 날을 알려 "확인 필요"를 요청. 실패해도 크론은 계속. */
export async function notifyCronHealthByTelegram(lines: string[]): Promise<boolean> {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!botToken || !chatId || lines.length === 0) return false;
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const text = [
    "🔎 <b>서버 자동 기록 확인 필요</b>",
    ...lines.map(esc),
    "같은 알림이 반복되면 Vercel 크론(플랜 변경 여부·Cron Jobs 실행 기록)을 확인해 주세요.",
    ...(host ? [`https://${esc(host)}`] : []),
  ].join("\n");
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true }),
      cache: "no-store",
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** 크론 점검 알림 문구 결정(순수 함수). before = 이번 실행 전 서버 자동 기록 유무 */
export function cronHealthLines(a: {
  today: string;
  yesterday: string;
  isSecondRun: boolean;
  before: { today: boolean; yesterday: boolean; yesterdayClient: boolean };
  alertKeySaved: boolean;
}): string[] {
  const lines: string[] = [];
  // 오늘 첫 실행(1차, 또는 1차가 빠져 2차가 첫 실행)일 때만 어제를 본다 — 같은 내용 중복 방지
  const isFirstRunToday = !a.isSecondRun || !a.before.today;
  if (isFirstRunToday && !a.before.yesterday) {
    lines.push(
      `어제(${a.yesterday}) 서버 자동 기록이 없습니다 — 16시·17시 두 번 모두 안 돌았거나 실패했습니다.` +
        (a.before.yesterdayClient ? " (대시보드가 대신 저장한 값은 있음)" : " (대시보드 저장도 없음 → 어제 값 누락)"),
    );
  }
  if (a.isSecondRun && !a.before.today) {
    lines.push(
      `오늘(${a.today}) 16시 서버 자동 기록이 안 됐습니다(미실행 또는 실패). 17시 재시도: ${
        a.alertKeySaved ? "성공 ✅" : "실패 ❌ — 오늘 안에 대시보드를 한 번 열어주세요"
      }`,
    );
  }
  return lines;
}
