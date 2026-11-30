// Pure chart-derivation helper supporting wide pay-gap, long gender-pivoted, and single-metric SQL results.

import type { SqlExecutionResult } from './sqlEngine.ts';

export type PayGapBarRow = {
  label: string;
  femaleAvg: number;
  maleAvg: number;
  gapPct: number | null;
};

export type SingleMetricBarRow = {
  label: string;
  value: number;
};

export type ChartSpec =
  | { mode: 'paygap'; data: PayGapBarRow[] }
  | { mode: 'single'; metricLabel: string; data: SingleMetricBarRow[] };

export function deriveChartSpec(sqlResult: SqlExecutionResult | null): ChartSpec | null {
  if (!sqlResult || sqlResult.rows.length === 0) return null;
  const { columns, rows } = sqlResult;

  // 1. Wide pay-gap result: female/male average columns side by side. Model-written SQL names them freely
  // (female_avg, female_avg_salary, avg_salary_female), so match by pattern, not one exact name.
  const findCol = (re: RegExp) => columns.findIndex((c) => re.test(c.toLowerCase()));
  const fIdx = findCol(/(^|_)female(_|$).*(avg|salary|pay)|(avg|salary|pay).*_female$/);
  const mIdx = findCol(/(^|_)male(_|$).*(avg|salary|pay)|(avg|salary|pay).*_male$/);
  if (fIdx !== -1 && mIdx !== -1) {
    const deptIdx = columns.indexOf('dept_cd');
    const bandIdx = columns.indexOf('job_band');
    const gapIdx = findCol(/gap/);
    const labelFallbackIdx = columns.findIndex((c, i) => i !== fIdx && i !== mIdx && typeof rows[0][i] === 'string');

    const data: PayGapBarRow[] = rows.map((r, idx) => {
      const label =
        deptIdx !== -1
          ? [r[deptIdx], bandIdx !== -1 ? r[bandIdx] : null].filter(Boolean).join(' ')
          : bandIdx !== -1
            ? String(r[bandIdx] ?? `Row ${idx + 1}`)
            : labelFallbackIdx !== -1
              ? String(r[labelFallbackIdx] ?? `Row ${idx + 1}`)
              : `Group ${idx + 1}`;
      return {
        label,
        femaleAvg: Number(r[fIdx]) || 0,
        maleAvg: Number(r[mIdx]) || 0,
        gapPct: gapIdx !== -1 && r[gapIdx] !== null ? Number(r[gapIdx]) : null,
      };
    });
    return data.length > 0 ? { mode: 'paygap', data } : null;
  }

  // 2. Long gender-grouped SQL result -> auto-pivot F vs M into pay-gap bars
  const genderIdx = columns.findIndex((c) => c.toLowerCase() === 'gender');
  if (genderIdx !== -1) {
    const metricIdx = findPrimaryMetricColumn(columns, rows, [genderIdx]);
    if (metricIdx !== -1) {
      const groupIndices = columns
        .map((c, idx) => ({ c, idx }))
        .filter(({ idx }) => idx !== genderIdx && typeof rows[0][idx] === 'string')
        .map(({ idx }) => idx);

      const grouped = new Map<string, { femaleAvg?: number; maleAvg?: number }>();
      for (const r of rows) {
        const g = String(r[genderIdx] ?? '').trim().toUpperCase();
        if (g !== 'F' && g !== 'M') continue;
        const label =
          groupIndices.length > 0
            ? groupIndices.map((idx) => String(r[idx] ?? '')).filter(Boolean).join(' ')
            : 'All';
        const val = Number(r[metricIdx]);
        if (!Number.isFinite(val)) continue;
        const entry = grouped.get(label) ?? {};
        if (g === 'F') entry.femaleAvg = Math.round(val * 100) / 100;
        else entry.maleAvg = Math.round(val * 100) / 100;
        grouped.set(label, entry);
      }

      const data: PayGapBarRow[] = [];
      for (const [label, pair] of grouped.entries()) {
        if (typeof pair.femaleAvg === 'number' && typeof pair.maleAvg === 'number') {
          const gapPct =
            pair.maleAvg > 0
              ? Math.round(((pair.femaleAvg - pair.maleAvg) / pair.maleAvg) * 10000) / 100
              : null;
          data.push({ label, femaleAvg: pair.femaleAvg, maleAvg: pair.maleAvg, gapPct });
        }
      }
      if (data.length > 0) return { mode: 'paygap', data };
    }
  }

  // 3. Generic single-metric bar chart (e.g., Department rank or Tenure quartile attrition)
  const labelCols = columns
    .map((c, idx) => ({ c, idx }))
    .filter(({ idx }) => typeof rows[0][idx] === 'string' || /quartile|tier|band|dept/i.test(columns[idx]))
    .map(({ idx }) => idx);
  const metricIdx = findPrimaryMetricColumn(columns, rows, labelCols.slice(0, 1));
  if (labelCols.length > 0 && metricIdx !== -1) {
    const labelParts = labelCols.filter((idx) => idx !== metricIdx).slice(0, 2);
    const data: SingleMetricBarRow[] = rows
      .map((r, idx) => ({
        label: labelParts.map((i) => String(r[i] ?? '')).filter(Boolean).join(' ') || `Row ${idx + 1}`,
        value: Number(r[metricIdx]),
      }))
      .filter((d) => Number.isFinite(d.value));
    if (data.length > 0) {
      return { mode: 'single', metricLabel: columns[metricIdx], data };
    }
  }

  return null;
}

function findPrimaryMetricColumn(
  columns: string[],
  rows: Array<Array<string | number | null>>,
  excludeIndices: number[],
): number {
  const excluded = new Set(excludeIndices);
  const numericIndices = columns
    .map((c, idx) => ({ c, idx }))
    .filter(({ idx }) => !excluded.has(idx) && rows.some((r) => typeof r[idx] === 'number' && Number.isFinite(r[idx] as number)));

  if (numericIndices.length === 0) return -1;
  const preferred = numericIndices.find(({ c }) => /salary|comp|pay|col_04|avg|attrition|pct/i.test(c));
  if (preferred) return preferred.idx;
  const nonCount = numericIndices.find(({ c }) => !/count|headcount|^n$/i.test(c));
  return (nonCount ?? numericIndices[0]).idx;
}
