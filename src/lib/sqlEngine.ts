// Read-only SQLite sandbox validator, vetted HR SQL recipes, and in-browser sql.js executor.

import initSqlJs from 'sql.js';
import type { ParsedDataset } from './dataset.ts';

export type SqlValidationResult = {
  allowed: boolean;
  reason?: string;
};

export type SqlExecutionResult = {
  columns: string[];
  rows: Array<Array<string | number | null>>;
  elapsedMs: number;
};

export type SqlRecipeId =
  | 'PAY_GAP_BY_BAND'
  | 'DEPT_COMP_RANK'
  | 'TENURE_QUARTILE_ATTRITION'
  | 'BAND_SEPARATION_BREAKDOWN'
  | 'LONG_TENURE_COMP';

export type SqlRecipe = {
  id: SqlRecipeId;
  title: string;
  question: string;
  sql: string;
};

export const SQL_RECIPES: SqlRecipe[] = [
  {
    id: 'PAY_GAP_BY_BAND',
    title: 'Within-band gender pay gap & voluntary attrition',
    question: 'Measure within-band gender pay gap and voluntary attrition across ENG_CORE and SALES_EMEA (L4 and L5).',
    sql: `WITH cell_pay AS (
  SELECT dept_cd, job_band, gender, COUNT(*) AS n, ROUND(AVG(col_04), 2) AS avg_salary,
         ROUND(100.0 * SUM(CASE WHEN termination_type = 'VOLUNTARY' THEN 1 ELSE 0 END) / COUNT(*), 2) AS vol_attrition_pct
  FROM hr_comp_roster
  WHERE dept_cd IN ('ENG_CORE', 'SALES_EMEA', 'PRODUCT_OPS', 'DATA_LAB', 'SUPPORT_APAC')
    AND job_band IN ('L4', 'L5')
  GROUP BY dept_cd, job_band, gender
)
SELECT f.dept_cd, f.job_band, f.avg_salary AS female_avg, m.avg_salary AS male_avg,
       ROUND(100.0 * (f.avg_salary - m.avg_salary) / m.avg_salary, 2) AS pay_gap_pct,
       f.vol_attrition_pct AS female_vol_attr_pct, m.vol_attrition_pct AS male_vol_attr_pct,
       MIN(f.n, m.n) AS n
FROM cell_pay f
JOIN cell_pay m ON f.dept_cd = m.dept_cd AND f.job_band = m.job_band AND f.gender = 'F' AND m.gender = 'M'
ORDER BY pay_gap_pct ASC`,
  },
  {
    id: 'DEPT_COMP_RANK',
    title: 'Department average salary rank (bucket floor >= 15)',
    question: 'Rank departments by average monthly compensation and voluntary separations (excluding rare groups under 15).',
    sql: `WITH dept_stats AS (
  SELECT dept_cd, COUNT(*) AS n, ROUND(AVG(col_04), 2) AS avg_salary,
         SUM(CASE WHEN termination_type = 'VOLUNTARY' THEN 1 ELSE 0 END) AS vol_n
  FROM hr_comp_roster
  GROUP BY dept_cd
  HAVING COUNT(*) >= 15
)
SELECT dept_cd, n, avg_salary, vol_n, RANK() OVER (ORDER BY avg_salary DESC) AS pay_rank
FROM dept_stats
ORDER BY pay_rank`,
  },
  {
    id: 'TENURE_QUARTILE_ATTRITION',
    title: 'Tenure quartile voluntary attrition',
    question: 'Compute voluntary attrition percentage across employee tenure quartiles using NTILE(4).',
    sql: `WITH q AS (
  SELECT tenure_mo, termination_type, NTILE(4) OVER (ORDER BY tenure_mo, emp_id) AS quartile
  FROM hr_comp_roster
)
SELECT quartile, COUNT(*) AS n,
       ROUND(100.0 * SUM(CASE WHEN termination_type = 'VOLUNTARY' THEN 1 ELSE 0 END) / COUNT(*), 2) AS vol_attrition_pct
FROM q
GROUP BY quartile
ORDER BY quartile`,
  },
  {
    id: 'BAND_SEPARATION_BREAKDOWN',
    title: 'Job band separation breakdown',
    question: 'Break down voluntary vs involuntary separations and average base salary by job band.',
    sql: `SELECT job_band, COUNT(*) AS n,
       SUM(CASE WHEN termination_type = 'VOLUNTARY' THEN 1 ELSE 0 END) AS voluntary_n,
       SUM(CASE WHEN termination_type = 'INVOLUNTARY' THEN 1 ELSE 0 END) AS involuntary_n,
       ROUND(AVG(col_04), 2) AS avg_salary
FROM hr_comp_roster
GROUP BY job_band
ORDER BY job_band`,
  },
  {
    id: 'LONG_TENURE_COMP',
    title: 'Long-tenure (>=36 months) compensation by band',
    question: 'Compare average base salary by job band for employees with at least 36 months of tenure.',
    sql: `SELECT job_band, COUNT(*) AS n, ROUND(AVG(col_04), 2) AS avg_salary
FROM hr_comp_roster
WHERE tenure_mo >= 36
GROUP BY job_band
ORDER BY job_band`,
  },
];

export function validateReadOnlySql(sql: string, allowedTables: Set<string>): SqlValidationResult {
  const trimmed = sql.trim().replace(/;+\s*$/, '');
  if (!trimmed) return { allowed: false, reason: 'Empty SQL statement' };
  if (trimmed.includes(';')) return { allowed: false, reason: 'Stacked SQL statements are forbidden' };
  if (/(--|\/\*|\*\/)/.test(trimmed)) return { allowed: false, reason: 'SQL comments are forbidden' };
  if (!/^(SELECT|WITH)\b/i.test(trimmed)) return { allowed: false, reason: 'Query must start with SELECT or WITH' };

  const forbidden =
    /\b(ATTACH|DETACH|PRAGMA|INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|VACUUM|LOAD_EXTENSION|sqlite_master|sqlite_schema)\b/i;
  const hit = trimmed.match(forbidden);
  if (hit) return { allowed: false, reason: `Forbidden SQL keyword: ${hit[0]}` };

  const ctes = new Set(
    [...trimmed.matchAll(/\b(?:WITH|,)\s*([a-zA-Z_][a-zA-Z0-9_]*)\s+AS\s*\(/gi)].map((m) => m[1].toLowerCase()),
  );
  const refs = [...trimmed.matchAll(/\b(?:FROM|JOIN)\s+([a-zA-Z_][a-zA-Z0-9_]*)/gi)].map((m) => m[1]);
  for (const r of refs) {
    if (!allowedTables.has(r) && !ctes.has(r.toLowerCase())) {
      return { allowed: false, reason: `Unknown or unauthorized table reference: ${r}` };
    }
  }
  return { allowed: true };
}

export const SMALL_CELL_FLOOR = 15;

// Heuristic answer check for model-written SQL before it is accepted: every category value the question
// names (dept codes, bands) must appear as a string literal, and a pay-gap or attrition question must touch
// the column that carries it. It catches a query that answers a different question; it does not prove correctness.
export function checkQuestionCoverage(
  sql: string,
  question: string,
  categoryValues: Record<string, Record<string, string>>,
): SqlValidationResult {
  const literals = new Set([...sql.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replace(/''/g, "'")));
  for (const [col, shares] of Object.entries(categoryValues)) {
    for (const value of Object.keys(shares)) {
      if (value.length < 2) continue;
      const named = new RegExp(`(^|[^A-Za-z0-9_])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Za-z0-9_])`).test(question);
      if (named && !literals.has(value)) {
        return { allowed: false, reason: `question names ${col} = ${value} but the SQL never filters or groups on it` };
      }
    }
  }
  const q = question.toLowerCase();
  if (/\b(gap|gender|equity)\b/.test(q) && !/\bgender\b/i.test(sql)) {
    return { allowed: false, reason: 'question asks about a gender pay gap but the SQL never uses gender' };
  }
  if (/\battrition|separation/.test(q) && !/\btermination_type\b/i.test(sql)) {
    return { allowed: false, reason: 'question asks about attrition but the SQL never uses termination_type' };
  }
  return { allowed: true };
}

export class SmallCellError extends Error {}

const normSql = (s: string) => s.replace(/\s+/g, ' ').trim().replace(/;+$/, '');
const VETTED_SQL = new Set(SQL_RECIPES.map((r) => normSql(r.sql)));

// Generated SQL may only return aggregates: it must GROUP BY, emit COUNT(*) AS n, and every result row
// must cover at least SMALL_CELL_FLOOR employees. Vetted recipes skip the text checks but not the row floor.
// This is a guard on model output, not a formal k-anonymity proof.
export function checkSmallCellFloor(
  sql: string,
  result: Pick<SqlExecutionResult, 'columns' | 'rows'>,
  k = SMALL_CELL_FLOOR,
): SqlValidationResult {
  if (!VETTED_SQL.has(normSql(sql))) {
    // Blank string literals first so keywords hidden inside quotes do not satisfy the checks.
    const code = sql.replace(/'(?:[^']|'')*'/g, "''");
    if (!/\bGROUP\s+BY\b/i.test(code)) return { allowed: false, reason: 'Generated SQL must aggregate with GROUP BY' };
    if (!/\bCOUNT\s*\(\s*\*\s*\)\s+AS\s+n\b/i.test(code)) {
      return { allowed: false, reason: 'Generated SQL must emit COUNT(*) AS n per result row' };
    }
    // A row of bare counts is unreadable: at least one grouping column must reach the result.
    const grouped = [...code.matchAll(/\bGROUP\s+BY\s+([\s\S]+?)(?=\bHAVING\b|\bORDER\b|\bLIMIT\b|\)|$)/gi)]
      .flatMap((m) => m[1].split(',').map((e) => e.trim().split('.').pop()!.toLowerCase()));
    // A grouped column may reach the result under an alias (job_band AS band) or by position (GROUP BY 1).
    const shown = new Set(grouped);
    for (const g of grouped) {
      for (const m of code.matchAll(new RegExp(`\\b${g.replace(/\W/g, '')}\\s+AS\\s+(\\w+)`, 'gi'))) shown.add(m[1].toLowerCase());
    }
    const positional = grouped.some((g) => /^\d+$/.test(g));
    if (!positional && !result.columns.some((c) => c.toLowerCase() !== 'n' && shown.has(c.toLowerCase()))) {
      return { allowed: false, reason: 'Result must show the column it groups by' };
    }
  }
  const nIdx = result.columns.findIndex((c) => c.toLowerCase() === 'n');
  if (nIdx < 0) return { allowed: false, reason: 'Result has no n column' };
  const small = result.rows.find((row) => typeof row[nIdx] !== 'number' || (row[nIdx] as number) < k);
  if (small) return { allowed: false, reason: `A result row covers fewer than ${k} employees` };
  return { allowed: true };
}

export class LocalSqlRunner {
  private db: any = null;
  private tableName = 'hr_comp_roster';

  async loadDataset(dataset: ParsedDataset): Promise<void> {
    const SQL = await initSqlJs({
      locateFile: () => './sql-wasm.wasm',
    });
    if (this.db) {
      this.db.close();
    }
    const db = new SQL.Database();
    this.tableName = dataset.tableName;

    const colDefs = dataset.columns.map((col) => {
      const sample = dataset.rows.find((r) => r[col] !== '' && r[col] !== undefined)?.[col];
      const sqlType = typeof sample === 'number' ? (Number.isInteger(sample) ? 'INTEGER' : 'REAL') : 'TEXT';
      return `"${col}" ${sqlType}`;
    });

    db.run(`CREATE TABLE "${dataset.tableName}" (${colDefs.join(', ')});`);
    const placeholders = dataset.columns.map(() => '?').join(',');
    const stmt = db.prepare(`INSERT INTO "${dataset.tableName}" VALUES (${placeholders});`);

    db.run('BEGIN TRANSACTION;');
    try {
      for (const row of dataset.rows) {
        stmt.run(dataset.columns.map((c) => row[c] ?? null));
      }
      db.run('COMMIT;');
    } catch (err) {
      db.run('ROLLBACK;');
      throw err;
    } finally {
      stmt.free();
    }
    this.db = db;
  }

  executeReadOnly(sql: string): SqlExecutionResult {
    if (!this.db) {
      throw new Error('Local SQLite database has not loaded a dataset yet.');
    }
    const check = validateReadOnlySql(sql, new Set([this.tableName]));
    if (!check.allowed) {
      throw new Error(`SQL sandbox blocked query: ${check.reason}`);
    }
    const t0 = performance.now();
    const res = this.db.exec(sql);
    const elapsedMs = Number((performance.now() - t0).toFixed(2));
    const out: SqlExecutionResult = res.length
      ? { columns: res[0].columns, rows: res[0].values, elapsedMs }
      : { columns: [], rows: [], elapsedMs };
    const floor = checkSmallCellFloor(sql, out);
    if (!floor.allowed) {
      throw new SmallCellError(floor.reason ?? 'Small-cell guard blocked the result');
    }
    return out;
  }
}
