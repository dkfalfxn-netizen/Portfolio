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
  /** 미리보기에서 적용할 보유자 선택(체크 해제한 보유자는 건너뜀) */
  const [excludedOwners, setExcludedOwners] = useState<string[]>([]);
  /** 백업 파일에서 되돌리기 */
  const [backup, setBackup] = useState<{ fileName: string; fileSize: number; firstDate: string; lastDate: string; before: Record<string, { owner_values?: Record<string, number> }>; owners: string[] } | null>(null);
  const [restoreOwners, setRestoreOwners] = useState<string[]>([]);
  const [restoreFrom, setRestoreFrom] = useState("");
  const [restoreTo, setRestoreTo] = useState("");
  const [restoreMsg, setRestoreMsg] = useState<string | null>(null);
  const [alertTestMsg, setAlertTestMsg] = useState<string | null>(null);

  const runAlertTest = async () => {
    setAlertTestMsg("보내는 중…");
    try {
      const r = await fetch("/api/snapshot/notify-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sync_key: syncKey.trim() }),
      });
      const j = (await r.json().catch(() => ({}))) as { error?: string };
      setAlertTestMsg(r.ok ? "텔레그램으로 테스트 알림을 보냈습니다." : `실패: ${j.error ?? r.status}`);
    } catch (e) {
      setAlertTestMsg(`실패: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const key = syncKey.trim();
  const canRun = key.length >= 8;

  const call = async (apply: boolean, owners?: string[]): Promise<RepairResponse | null> => {
    const qs = new URLSearchParams({ sync_key: key, from, to });
    if (apply) qs.set("apply", "1");
    if (owners && owners.length > 0) qs.set("owners", owners.join(","));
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
    setExcludedOwners([]);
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
    const allOwners = [...new Set(preview.ownerSummary.flatMap((d) => Object.keys(d.owners)))];
    const selected = allOwners.filter((o) => !excludedOwners.includes(o));
    if (selected.length === 0) return;
    if (!window.confirm(`${selected.join(", ")} 의 기록을 미리보기대로 덮어씁니다. 변경 전 값은 파일로 내려받습니다. 진행할까요?`)) return;
    setBusy("apply");
    setErr(null);
    try {
      const j = await call(true, selected);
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

  const onBackupFile = async (file: File | undefined) => {
    setRestoreMsg(null);
    setBackup(null);
    if (!file) return;
    try {
      const j = JSON.parse(await file.text()) as { before?: Record<string, { owner_values?: Record<string, number> }> };
      if (!j.before || typeof j.before !== "object") throw new Error("백업 파일 형식이 아닙니다(before 없음).");
      const owners = [...new Set(Object.values(j.before).flatMap((b) => Object.keys(b?.owner_values ?? {})))];
      const dates = Object.keys(j.before).sort();
      setBackup({ fileName: file.name, fileSize: file.size, firstDate: dates[0] ?? "", lastDate: dates[dates.length - 1] ?? "", before: j.before, owners });
      setRestoreOwners([]);
      setRestoreFrom(dates[0] ?? "");
      setRestoreTo(dates[dates.length - 1] ?? "");
    } catch (e) {
      setRestoreMsg(`파일을 읽지 못했습니다: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const runRestore = async () => {
    if (!backup || restoreOwners.length === 0) return;
    if (!window.confirm(`${restoreOwners.join(", ")} 의 ${restoreFrom} ~ ${restoreTo} 기록을 백업(${backup.fileName}) 값으로 되돌립니다. 되돌리기 직전 값은 파일로 내려받습니다. 진행할까요?`)) return;
    setBusy("apply");
    setRestoreMsg(null);
    try {
      const r = await fetch("/api/snapshot/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sync_key: key, owners: restoreOwners, before: backup.before, from: restoreFrom, to: restoreTo }),
      });
      const j = (await r.json().catch(() => ({}))) as { error?: string; restoredDates?: string[]; errors?: string[]; current?: unknown };
      if (!r.ok) {
        setRestoreMsg(`오류: ${j.error ?? r.status}`);
        return;
      }
      try {
        const blob = new Blob([JSON.stringify({ restoredOwners: restoreOwners, before: j.current }, null, 2)], { type: "application/json" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `daily-snapshot-before-restore-${restoreOwners.join("_")}.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      } catch {
        /* 무시 */
      }
      setRestoreMsg(
        `되돌리기 완료: ${j.restoredDates?.length ?? 0}일${j.errors && j.errors.length > 0 ? ` (오류 ${j.errors.length}건: ${j.errors.join("; ")})` : ""}`,
      );
      onApplied();
    } catch (e) {
      setRestoreMsg(`오류: ${e instanceof Error ? e.message : String(e)}`);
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
                  {busy === "apply" ? "적용 중…" : `선택 보유자 적용 (${owners.length - excludedOwners.length}명)`}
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
              {owners.length > 0 && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="text-slate-400">적용할 보유자(매매 기록이 빠진 계좌는 해제):</span>
                  {owners.map((o) => (
                    <label key={o} className="inline-flex items-center gap-1">
                      <input
                        type="checkbox"
                        checked={!excludedOwners.includes(o)}
                        onChange={(e) =>
                          setExcludedOwners((prev) => (e.target.checked ? prev.filter((x) => x !== o) : [...prev, o]))
                        }
                      />
                      {o}
                    </label>
                  ))}
                </div>
              )}
              {summary.length === 0 ? (
                <p className="text-slate-500">고칠 기록이 없습니다.</p>
              ) : summary.some((d) => Object.values(d.owners).some((c) => c.before > 0 && Math.abs(c.after - c.before) / c.before > 0.2)) ? (
                <p className="text-amber-400">
                  ⚠ 표시: 20% 넘게 바뀌는 칸입니다. 그 뒤로 입금해서 주식을 더 산 계좌라면 지금 수량이 과거에 적용돼 부풀려진 것일 수 있으니, 그 보유자는 체크를 해제하세요.
                </p>
              ) : null}
              {summary.length > 0 && (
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
                            const big = c.before > 0 && Math.abs(diff) / c.before > 0.2;
                            return (
                              <td
                                key={o}
                                className={`px-1.5 py-0.5 text-right whitespace-nowrap${big ? " bg-amber-900/30" : ""}`}
                                title={big ? "변동 20% 초과 — 이후 매수·입금이 기록에 없으면 금액이 부풀려졌을 수 있음" : undefined}
                              >
                                {big && <span className="text-amber-400">⚠ </span>}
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

          {canRun && (
            <div className="flex flex-wrap items-center gap-2 border-t border-slate-700/50 pt-2">
              <span className="font-semibold text-slate-200">기록 보류 알림 테스트</span>
              <span className="text-slate-500">미국 시세를 못 받아 기록을 건너뛰었을 때 오는 텔레그램 알림을 [테스트]로 한 번 보냅니다.</span>
              <button
                type="button"
                onClick={() => void runAlertTest()}
                className="rounded border border-slate-600 bg-slate-800 px-2 py-0.5 font-semibold text-slate-100 hover:bg-slate-700"
              >
                텔레그램 알림 테스트
              </button>
              {alertTestMsg && (
                <span className={alertTestMsg.startsWith("실패") ? "text-red-400" : "text-emerald-400"}>{alertTestMsg}</span>
              )}
            </div>
          )}

          {canRun && (
            <div className="space-y-1 border-t border-slate-700/50 pt-2">
              <p className="font-semibold text-slate-200">백업에서 되돌리기</p>
              <p className="text-slate-500">복구 적용 때 내려받은 JSON 파일을 올리고, 되돌릴 보유자만 선택하세요. 다른 보유자 값은 그대로 둡니다.</p>
              <input
                type="file"
                accept="application/json,.json"
                onChange={(e) => {
                  void onBackupFile(e.target.files?.[0]);
                  e.target.value = ""; // 같은 파일을 다시 골라도 반영되게
                }}
                className="text-slate-300 file:mr-2 file:rounded file:border file:border-slate-600 file:bg-slate-800 file:px-2 file:py-0.5 file:text-slate-100"
              />
              {backup && (
                <p className="text-slate-300">
                  고른 파일: <b className="break-all">{backup.fileName}</b> ({Math.max(1, Math.round(backup.fileSize / 1024))}KB) · 들어 있는 날짜{" "}
                  <b>
                    {backup.firstDate} ~ {backup.lastDate}
                  </b>{" "}
                  ({Object.keys(backup.before).length}일)
                </p>
              )}
              {backup && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="text-slate-400">{Object.keys(backup.before).length}일치 백업 · 기간</span>
                  <input type="date" value={restoreFrom} onChange={(e) => setRestoreFrom(e.target.value)} className="rounded border border-slate-600 bg-slate-950 px-1.5 py-0.5 text-slate-200" />
                  <span>~</span>
                  <input type="date" value={restoreTo} onChange={(e) => setRestoreTo(e.target.value)} className="rounded border border-slate-600 bg-slate-950 px-1.5 py-0.5 text-slate-200" />
                  <span className="text-slate-400">· 되돌릴 보유자:</span>
                  {backup.owners.map((o) => (
                    <label key={o} className="inline-flex items-center gap-1">
                      <input
                        type="checkbox"
                        checked={restoreOwners.includes(o)}
                        onChange={(e) =>
                          setRestoreOwners((prev) => (e.target.checked ? [...prev, o] : prev.filter((x) => x !== o)))
                        }
                      />
                      {o}
                    </label>
                  ))}
                  <button
                    type="button"
                    disabled={busy !== null || restoreOwners.length === 0}
                    onClick={() => void runRestore()}
                    className="rounded border border-amber-600 bg-amber-700/40 px-2 py-0.5 font-semibold text-amber-100 hover:bg-amber-700/60 disabled:opacity-50"
                  >
                    선택 보유자 되돌리기
                  </button>
                </div>
              )}
              {restoreMsg && <p className={restoreMsg.startsWith("되돌리기 완료") ? "text-emerald-400" : "text-red-400"}>{restoreMsg}</p>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
