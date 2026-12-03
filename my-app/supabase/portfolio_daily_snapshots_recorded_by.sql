-- Supabase SQL 편집기에서 한 번 실행하세요.
-- 일별 스냅샷이 "서버 자동 기록(크론)"으로 저장됐는지 "대시보드 저장"인지 구분하기 위한 시각 컬럼.
-- (없어도 앱은 동작합니다 — 대시보드 상단에 구분 없이 '최근 기록 저장' 시각만 표시됩니다.)

ALTER TABLE public.portfolio_daily_snapshots
  ADD COLUMN IF NOT EXISTS cron_recorded_at timestamptz,
  ADD COLUMN IF NOT EXISTS client_recorded_at timestamptz;
