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
