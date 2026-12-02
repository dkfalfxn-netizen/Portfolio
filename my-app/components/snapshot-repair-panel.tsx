"use client";

import { useState } from "react";
import { fmtInt } from "@/lib/format-money";

/**
 * 과거 일별 기록 복구 — /api/snapshot/repair 를 화면에서 미리보기 → 적용.
 * 미국 종목 가격이 "마지막 저장가"로 고정돼 기록된 날만 실제 종가로 재계산한다(규칙은 라우트 주석).
 * 적용 시 변경 전 값을 JSON 파일로 내려받아 백업한다.
 */

type OwnerChange = { before: number; after: number };
type RepairResponse = {
  mode?: string;
  error?: string;
  rowsChecked?: number;
  priceSource?: Record<string, string>;
  ownerSummary?: { date: string; owners: Record<string, OwnerChange> }[];
  skipped?: { date: string; owner: string; group: string; reason: string }[];
  updatedDates?: string[];
  errors?: string[];
  before?: unknown;
};

function ymdDaysAgo(n: number): string {
  const d = new Date(Date.now() + 9 * 3600 * 1000 - n * 86400 * 1000);
  return d.toISOString().slice(0, 10);
}

export function SnapshotRepairPanel({ syncKey, onApplied }: { syncKey: string; onApplied: () => void }) {
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState(() => ymdDaysAgo(90));
  const [to, setTo] = useState(() => ymdDaysAgo(1));
  const [busy, setBusy] = useState<"preview" | "apply" | null>(null);
  const [preview, setPreview] = useState<RepairResponse | null>(null);
  const [applied, setApplied] = useState<RepairResponse | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const key = syncKey.trim();
  const canRun = key.length >= 8;

  const call = async (apply: boolean): Promise<RepairResponse | null> => {
    const qs = new URLSearchParams({ sync_key: key, from, to });
    if (apply) qs.set("apply", "1");
    const r = await fetch(`/api/snapshot/repair?${qs.toString()}`, { cache: "no-store" });
    const j = (await r.json().catch(() => ({}))) as RepairResponse;
    if (!r.ok) {
      setErr(j.error ?? `요청 실패 (${r.status})`);
      return null;
    }
    return j;
  };

  const runPreview = async () => {
    setBusy("preview");
    setErr(null);
    setApplied(null);
    setPreview(null);
    try {
      setPreview(await call(false));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const runApply = async () => {
    if (!preview?.ownerSummary?.length) return;
    if (!window.confirm(`${preview.ownerSummary.length}일치 기록을 미리보기대로 덮어씁니다. 변경 전 값은 파일로 내려받습니다. 진행할까요?`)) return;
    setBusy("apply");
    setErr(null);
    try {
      const j = await call(true);
      if (!j) return;
      setApplied(j);
      // 변경 전 값 백업 파일
      try {
        const blob = new Blob([JSON.stringify({ range: { from, to }, before: j.before, ownerSummary: j.ownerSummary }, null, 2)], {
          type: "application/json",
        });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `daily-snapshot-backup-${from}_${to}.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      } catch {
        /* 백업 다운로드 실패는 무시(응답에는 남아 있음) */
      }
      setPreview(null);
      onApplied();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const summary = preview?.ownerSummary ?? [];
  const owners = [...new Set(summary.flatMap((d) => Object.keys(d.owners)))];
  const skippedCount = preview?.skipped?.length ?? 0;
  const failedSources = Object.entries(preview?.priceSource ?? {}).filter(([, v]) => v === "실패");

  return (
    <div className="mt-3 rounded-md border border-slate-700/50 bg-slate-900/30 p-2 text-[11px] text-slate-300 sm:text-xs">
      <button
        type="button"
        className="font-semibold text-slate-200 hover:text-white"
        onClick={() => setOpen((v) => !v)}
      >
        {open ? "▼" : "▶"} 과거 기록 복구 (미국 종목 가격이 고정돼 기록된 날 바로잡기)
      </button>

      {open && (
        <div className="mt-2 space-y-2">
          <p className="text-slate-500">
            서버 기록 중 미국 종목 가격이 며칠째 똑같이 고정된 날만 그날 직전 미국 종가로 다시 계산합니다. 정상 기록된 날·국내 종목·현금은
            그대로 두고, 그날 이후 해당 종목 매매 기록이 있으면(수량 불확실) 건너뜁니다. 먼저 미리보기로 확인하세요.
          </p>
          {!canRun ? (
            <p className="text-amber-400">동기화 키가 설정돼 있어야 사용할 수 있습니다.</p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="rounded border border-slate-600 bg-slate-950 px-1.5 py-0.5 text-slate-200" />
              <span>~</span>
              <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="rounded border border-slate-600 bg-slate-950 px-1.5 py-0.5 text-slate-200" />
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void runPreview()}
                className="rounded border border-slate-600 bg-slate-800 px-2 py-0.5 font-semibold text-slate-100 hover:bg-slate-700 disabled:opacity-50"
              >
                {busy === "preview" ? "확인 중…" : "미리보기"}
              </button>
              {summary.length > 0 && (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void runApply()}
                  className="rounded border border-amber-600 bg-amber-700/40 px-2 py-0.5 font-semibold text-amber-100 hover:bg-amber-700/60 disabled:opacity-50"
                >
                  {busy === "apply" ? "적용 중…" : `적용 (${summary.length}일)`}
                </button>
              )}
            </div>
          )}

          {err && <p className="text-red-400">오류: {err}</p>}

          {preview && (
            <div className="space-y-1">
              <p>
                검사 {preview.rowsChecked ?? 0}일 · 수정 대상 <b>{summary.length}일</b> · 건너뜀 {skippedCount}건
                {failedSources.length > 0 && (
                  <span className="text-amber-400"> · 종가 조회 실패: {failedSources.map(([s]) => s).join(", ")}</span>
                )}
              </p>
              {summary.length === 0 ? (
                <p className="text-slate-500">고칠 기록이 없습니다.</p>
              ) : (
                <div className="max-h-72 overflow-auto rounded border border-slate-700/50">
                  <table className="w-full border-collapse tabular-nums">
                    <thead className="sticky top-0 bg-slate-900">
                      <tr>
                        <th className="px-1.5 py-1 text-left">날짜</th>
                        {owners.map((o) => (
                          <th key={o} className="px-1.5 py-1 text-right whitespace-nowrap">{o}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {summary.map((d) => (
                        <tr key={d.date} className="border-t border-slate-800">
                          <td className="px-1.5 py-0.5 whitespace-nowrap">{d.date}</td>
                          {owners.map((o) => {
                            const c = d.owners[o];
                            if (!c) return <td key={o} className="px-1.5 py-0.5 text-right text-slate-600">—</td>;
                            const diff = c.after - c.before;
                            return (
                              <td key={o} className="px-1.5 py-0.5 text-right whitespace-nowrap">
                                <span className="text-slate-500">{fmtInt(Math.round(c.before / 10000))}</span>
                                {" → "}
                                <span className="text-slate-100">{fmtInt(Math.round(c.after / 10000))}만</span>
                                <span className={diff < 0 ? " text-blue-400" : " text-red-400"}>
                                  {" "}({diff > 0 ? "+" : ""}{fmtInt(Math.round(diff / 10000))})
                                </span>
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {skippedCount > 0 && (
                <details>
                  <summary className="cursor-pointer text-slate-400">건너뛴 항목 {skippedCount}건</summary>
                  <ul className="mt-1 max-h-40 overflow-auto text-slate-500">
                    {preview.skipped!.map((s, i) => (
                      <li key={i}>
                        {s.date} · {s.owner} · {s.group}: {s.reason}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}

          {applied && (
            <p className="text-emerald-400">
              적용 완료: {applied.updatedDates?.length ?? 0}일 수정
              {applied.errors && applied.errors.length > 0 ? ` (오류 ${applied.errors.length}건: ${applied.errors.join("; ")})` : ""}. 변경 전
              값은 내려받은 JSON 파일에 있습니다.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
