import { useEffect, useState } from 'react';
import type { BoundedParam } from '../../modules/mosSelector/types';

interface BoundedParamRowProps {
  idPrefix: string;
  label: string;
  unit: string;
  value: BoundedParam;
  step?: number | 'any';
  minBound?: number;
  maxBound?: number;
  hint?: string;
  onChange: (next: BoundedParam) => void;
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function toDisplayStr(v: number): string {
  return Number.isFinite(v) ? String(v) : '0';
}

export function BoundedParamRow({
  idPrefix,
  label,
  unit,
  value,
  step = 'any',
  minBound = 0,
  maxBound = Infinity,
  hint,
  onChange,
}: BoundedParamRowProps) {
  const [minText, setMinText] = useState(() => toDisplayStr(value.min));
  const [typText, setTypText] = useState(() => toDisplayStr(value.typ));
  const [maxText, setMaxText] = useState(() => toDisplayStr(value.max));
  const [tolText, setTolText] = useState(() => toDisplayStr(value.tolPct));

  // 当外部 value 变化（如切换预设、切换已保存工况、精度自动推算）时同步草稿文本，同时避免打断用户正在输入的等效数字（如 "1."、"0.0"）
  useEffect(() => {
    const parsed = parseFloat(minText);
    if (!Number.isFinite(parsed) || parsed !== value.min) {
      setMinText(toDisplayStr(value.min));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value.min]);

  useEffect(() => {
    const parsed = parseFloat(typText);
    if (!Number.isFinite(parsed) || parsed !== value.typ) {
      setTypText(toDisplayStr(value.typ));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value.typ]);

  useEffect(() => {
    const parsed = parseFloat(maxText);
    if (!Number.isFinite(parsed) || parsed !== value.max) {
      setMaxText(toDisplayStr(value.max));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value.max]);

  useEffect(() => {
    const parsed = parseFloat(tolText);
    if (!Number.isFinite(parsed) || parsed !== value.tolPct) {
      setTolText(toDisplayStr(value.tolPct));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value.tolPct]);

  const applyTol = (typVal: number, tolPct: number): BoundedParam => {
    const safeTyp = clamp(typVal, minBound, maxBound);
    const safeTol = Math.max(0, tolPct);
    const delta = Math.abs(safeTyp) * (safeTol / 100);
    return {
      min: round4(clamp(safeTyp - delta, minBound, maxBound)),
      typ: round4(safeTyp),
      max: round4(clamp(safeTyp + delta, minBound, maxBound)),
      tolPct: round4(safeTol),
      autoFromTol: true,
    };
  };

  const handleTypChange = (raw: string) => {
    setTypText(raw);
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed === '-' || trimmed === '.' || trimmed === '-.') return;
    const parsed = parseFloat(trimmed);
    if (!Number.isFinite(parsed)) return;
    if (parsed < minBound || parsed > maxBound) return;
    if (value.autoFromTol) {
      const next = applyTol(parsed, value.tolPct);
      onChange(next);
      setMinText(toDisplayStr(next.min));
      setMaxText(toDisplayStr(next.max));
    } else {
      onChange({ ...value, typ: round4(parsed) });
    }
  };

  const handleTypBlur = () => {
    const parsed = parseFloat(typText);
    if (!Number.isFinite(parsed)) {
      setTypText(toDisplayStr(value.typ));
      return;
    }
    const clamped = round4(clamp(parsed, minBound, maxBound));
    setTypText(toDisplayStr(clamped));
    if (value.autoFromTol) {
      const next = applyTol(clamped, value.tolPct);
      onChange(next);
      setMinText(toDisplayStr(next.min));
      setMaxText(toDisplayStr(next.max));
    } else if (clamped !== value.typ) {
      onChange({ ...value, typ: clamped });
    }
  };

  const handleMinChange = (raw: string) => {
    setMinText(raw);
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed === '-' || trimmed === '.' || trimmed === '-.') return;
    const parsed = parseFloat(trimmed);
    if (!Number.isFinite(parsed)) return;
    if (parsed < minBound || parsed > maxBound) return;
    onChange({
      ...value,
      min: round4(parsed),
      autoFromTol: false,
    });
  };

  const handleMinBlur = () => {
    const parsed = parseFloat(minText);
    if (!Number.isFinite(parsed)) {
      setMinText(toDisplayStr(value.min));
      return;
    }
    const clamped = round4(clamp(parsed, minBound, maxBound));
    setMinText(toDisplayStr(clamped));
    if (clamped !== value.min || value.autoFromTol) {
      onChange({
        ...value,
        min: clamped,
        autoFromTol: false,
      });
    }
  };

  const handleMaxChange = (raw: string) => {
    setMaxText(raw);
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed === '-' || trimmed === '.' || trimmed === '-.') return;
    const parsed = parseFloat(trimmed);
    if (!Number.isFinite(parsed)) return;
    if (parsed < minBound || parsed > maxBound) return;
    onChange({
      ...value,
      max: round4(parsed),
      autoFromTol: false,
    });
  };

  const handleMaxBlur = () => {
    const parsed = parseFloat(maxText);
    if (!Number.isFinite(parsed)) {
      setMaxText(toDisplayStr(value.max));
      return;
    }
    const clamped = round4(clamp(parsed, minBound, maxBound));
    setMaxText(toDisplayStr(clamped));
    if (clamped !== value.max || value.autoFromTol) {
      onChange({
        ...value,
        max: clamped,
        autoFromTol: false,
      });
    }
  };

  const handleTolChange = (raw: string) => {
    setTolText(raw);
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed === '.') return;
    const parsed = parseFloat(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) return;
    const next = applyTol(value.typ, parsed);
    onChange(next);
    setMinText(toDisplayStr(next.min));
    setMaxText(toDisplayStr(next.max));
  };

  const handleTolBlur = () => {
    const parsed = parseFloat(tolText);
    if (!Number.isFinite(parsed)) {
      setTolText(toDisplayStr(value.tolPct));
      return;
    }
    const safeTol = round4(Math.max(0, parsed));
    setTolText(toDisplayStr(safeTol));
    const next = applyTol(value.typ, safeTol);
    onChange(next);
    setMinText(toDisplayStr(next.min));
    setMaxText(toDisplayStr(next.max));
  };

  const toggleMode = () => {
    if (value.autoFromTol) {
      onChange({ ...value, autoFromTol: false });
    } else {
      const next = applyTol(value.typ, value.tolPct > 0 ? value.tolPct : 5);
      onChange(next);
      setMinText(toDisplayStr(next.min));
      setMaxText(toDisplayStr(next.max));
      setTolText(toDisplayStr(next.tolPct));
    }
  };

  const minGtTyp = value.min > value.typ;
  const typGtMax = value.typ > value.max;
  const minGtMax = value.min > value.max;
  const outOfOrder = minGtTyp || typGtMax || minGtMax;
  const minInvalid = minGtTyp || minGtMax;
  const typInvalid = minGtTyp || typGtMax;
  const maxInvalid = typGtMax || minGtMax;

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[11.5px] font-medium text-fg-secondary leading-tight truncate" title={hint || label}>
          {label}
          <span className="text-fg-muted ml-1 font-mono">{unit}</span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={toggleMode}
            title={
              value.autoFromTol
                ? '当前为精度自动推算模式，点击切换为手动三值输入'
                : '当前为手动三值输入模式，点击按精度百分比自动重算 Min/Max'
            }
            className={`px-1.5 py-0.5 rounded-xs text-[10.5px] font-medium transition-colors cursor-pointer whitespace-nowrap ${
              value.autoFromTol
                ? 'bg-accent/12 text-accent border border-accent/40'
                : 'bg-well text-fg-secondary border border-line hover:text-fg'
            }`}
          >
            {value.autoFromTol ? '精度自动' : '手动三值'}
          </button>

          <label
            htmlFor={`${idPrefix}_tol`}
            className="inline-flex items-center rounded-xs border border-line-strong bg-elevated px-1 py-0.5 text-[10.5px] font-mono text-fg-secondary focus-within:border-blue-600"
            title="输入精度百分比 (±%) 自动计算 Min 和 Max"
          >
            <span className="text-fg-muted mr-0.5">±</span>
            <input
              id={`${idPrefix}_tol`}
              aria-label={`${label} 精度百分比`}
              type="number"
              step="any"
              min={0}
              max={100}
              value={tolText}
              onChange={(e) => handleTolChange(e.target.value)}
              onBlur={handleTolBlur}
              className={`w-11 bg-transparent text-right font-mono text-[11px] tabular-nums focus:outline-none ${
                value.autoFromTol ? 'text-fg' : 'text-fg-muted'
              }`}
            />
            <span className="text-fg-muted ml-0.5">%</span>
          </label>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-1.5">
        <div className="flex flex-col">
          <label htmlFor={`${idPrefix}_min`} className="text-[10px] text-fg-muted font-mono mb-0.5">
            Min
          </label>
          <input
            id={`${idPrefix}_min`}
            aria-label={`${label} 最小值`}
            type="number"
            step={step}
            min={Number.isFinite(minBound) ? minBound : undefined}
            max={Number.isFinite(maxBound) ? maxBound : undefined}
            value={minText}
            onChange={(e) => handleMinChange(e.target.value)}
            onBlur={handleMinBlur}
            className={`w-full rounded-md border px-2 py-1 font-mono text-[11.5px] tabular-nums focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20 ${
              minInvalid
                ? 'border-red-400 bg-rose-50 dark:bg-rose-950/35 text-rose-900 dark:text-rose-200'
                : value.autoFromTol
                  ? 'border-line bg-panel/90 text-fg-secondary'
                  : 'border-line-strong bg-elevated text-fg'
            }`}
          />
        </div>

        <div className="flex flex-col">
          <label htmlFor={`${idPrefix}_typ`} className="text-[10px] text-accent font-mono font-medium mb-0.5">
            Typ
          </label>
          <input
            id={`${idPrefix}_typ`}
            aria-label={`${label} 典型值`}
            type="number"
            step={step}
            min={Number.isFinite(minBound) ? minBound : undefined}
            max={Number.isFinite(maxBound) ? maxBound : undefined}
            value={typText}
            onChange={(e) => handleTypChange(e.target.value)}
            onBlur={handleTypBlur}
            className={`w-full rounded-md border px-2 py-1 font-mono text-[11.5px] font-medium tabular-nums focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20 ${
              typInvalid
                ? 'border-red-400 bg-rose-50 dark:bg-rose-950/35 text-rose-900 dark:text-rose-200'
                : 'border-line-strong bg-elevated text-fg'
            }`}
          />
        </div>

        <div className="flex flex-col">
          <label htmlFor={`${idPrefix}_max`} className="text-[10px] text-fg-muted font-mono mb-0.5">
            Max
          </label>
          <input
            id={`${idPrefix}_max`}
            aria-label={`${label} 最大值`}
            type="number"
            step={step}
            min={Number.isFinite(minBound) ? minBound : undefined}
            max={Number.isFinite(maxBound) ? maxBound : undefined}
            value={maxText}
            onChange={(e) => handleMaxChange(e.target.value)}
            onBlur={handleMaxBlur}
            className={`w-full rounded-md border px-2 py-1 font-mono text-[11.5px] tabular-nums focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20 ${
              maxInvalid
                ? 'border-red-400 bg-rose-50 dark:bg-rose-950/35 text-rose-900 dark:text-rose-200'
                : value.autoFromTol
                  ? 'border-line bg-panel/90 text-fg-secondary'
                  : 'border-line-strong bg-elevated text-fg'
            }`}
          />
        </div>
      </div>

      {outOfOrder && (
        <div role="alert" className="text-[10.5px] text-rose-700 dark:text-rose-400 font-medium">
          边界顺序错误：需满足 Min ≤ Typ ≤ Max，请核对三值输入
        </div>
      )}
    </div>
  );
}
