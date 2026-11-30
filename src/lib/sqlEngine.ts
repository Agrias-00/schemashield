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
  WHERE dept_cd IN ('ENG_CORE', 'SALES_EMEA')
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
  const refs = [...trimmed.matchAll(/\b(?:FROM|JOIN)\s+["`[]?([a-zA-Z_][a-zA-Z0-9_]*)/gi)].map((m) => m[1]);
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

// Names that may appear in a SELECT item without being columns.
const SQL_WORDS = new Set(
  'case when then else end and or not null is in as cast real integer text numeric float round abs coalesce ifnull nullif iif like between distinct true false lower upper length substr trim min max printf'.split(' '),
);

/** Content of the parenthesised group opening at s[open] (exclusive), or null when unbalanced. */
function groupBody(s: string, open: number): string | null {
  let lvl = 0;
  for (let j = open; j < s.length; j++) {
    if (s[j] === '(') lvl++;
    else if (s[j] === ')' && --lvl === 0) return s.slice(open + 1, j);
  }
  return null;
}

/** Splits on commas outside parentheses. */
function splitTop(s: string): string[] {
  const parts: string[] = [];
  let lvl = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(') lvl++;
    else if (ch === ')') lvl--;
    if (ch === ',' && lvl === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** Keeps the parentheses but blanks what is inside them, so nested queries do not count as this level. */
function flatten(s: string): string {
  let lvl = 0;
  let out = '';
  for (const ch of s) {
    if (ch === ')') lvl--;
    out += lvl > 0 && ch !== ')' ? ' ' : ch;
    if (ch === '(') lvl++;
  }
  return out;
}

/** Removes every call whose name matches rx (name and arguments). */
function stripCalls(s: string, rx: RegExp): string {
  let out = s;
  for (let m = out.match(rx); m && m.index !== undefined; m = out.match(rx)) {
    const open = m.index + m[0].length - 1;
    const body = groupBody(out, open);
    if (body === null) break;
    out = out.slice(0, m.index) + ' ' + out.slice(open + body.length + 2);
  }
  return out;
}

interface SelectClause {
  /** Name of the CTE whose body this SELECT is, if any. */
  cte: string | null;
  items: string;
  from: string | null;
  groupBy: string | null;
  compound: boolean;
  /** The same clauses cut from the unblanked SQL, for probe queries that need the literals. */
  raw: { items: string; from: string | null; where: string | null; groupBy: string | null; having: string | null };
}

/** Each SELECT in the statement with its own clauses (nested queries are listed separately). */
function selectClauses(code: string, orig = code): SelectClause[] {
  const out: SelectClause[] = [];
  for (const m of code.matchAll(/\bSELECT\b/gi)) {
    const start = m.index! + m[0].length;
    let lvl = 0;
    let end = code.length;
    for (let j = start; j < code.length; j++) {
      if (code[j] === '(') lvl++;
      else if (code[j] === ')' && lvl-- === 0) {
        end = j;
        break;
      }
    }
    const body = code.slice(start, end);
    const origBody = orig.slice(start, end);
    const flat = flatten(body);
    const kw = [...flat.matchAll(/\b(FROM|WHERE|GROUP\s+BY|HAVING|ORDER\s+BY|LIMIT|WINDOW|UNION|INTERSECT|EXCEPT)\b/gi)];
    const clause = (name: string, from = body) => {
      const k = kw.findIndex((x) => x[1].replace(/\s+/g, ' ').toUpperCase() === name);
      if (k < 0) return null;
      return from.slice(kw[k].index! + kw[k][0].length, k + 1 < kw.length ? kw[k + 1].index! : body.length);
    };
    const itemsEnd = kw.length ? kw[0].index! : body.length;
    out.push({
      cte: code.slice(0, m.index).match(/\b([A-Za-z_]\w*)\s+AS\s*\(\s*$/i)?.[1].toLowerCase() ?? null,
      items: body.slice(0, itemsEnd),
      from: clause('FROM'),
      groupBy: clause('GROUP BY'),
      compound: kw.some((x) => /UNION|INTERSECT|EXCEPT/i.test(x[1])),
      raw: {
        items: origBody.slice(0, itemsEnd),
        from: clause('FROM', origBody),
        where: clause('WHERE', origBody),
        groupBy: clause('GROUP BY', origBody),
        having: clause('HAVING', origBody),
      },
    });
  }
  return out;
}

// SQLite returns a "bare" column of an aggregate query from an arbitrary row of the group, so
// SELECT dept_cd, full_name, COUNT(*) AS n ... GROUP BY dept_cd would pass the row floor and still print a name.
// Every SELECT that reads the raw table must therefore aggregate, and each of its items must be a grouped
// column, a literal or a COUNT/SUM/AVG/TOTAL; MIN/MAX of one column, windows over raw rows, GROUP_CONCAT and
// compound queries are refused because each can return one person's value.
// A per-person column (anything outside the categorical columns) may only be aggregated as it is (AVG(col_04))
// or as the plain value of a CASE branch. Arithmetic (col_04 * (1 / (ABS(emp_id - 1) + 1))) or a condition on it
// (CASE WHEN emp_id = 1, CASE emp_id WHEN 1, col_04 > 400000) can pick out one person. A CASE that yields a
// per-person value may test categorical columns only; one the query does not group by can still narrow a group to an
// intersection of one (gender = 'F' AND job_band = 'L6'), so it passes only with a row-count probe (probing true).
// grouped is null for a row-level CTE item, whose later grouping is unknown.
// A trailing alias ("expr AS a", "expr a") but not an operand ("0 + full_name").
const ALIAS_RX = /(?:\s+AS|(?<=[\w)\]'"]))\s+[A-Za-z_]\w*\s*$/i;
const LITERAL_RX = /^(?:'\s*'|-?\d+(?:\.\d+)?|NULL)$/i;
const IDENT_RX = /^[A-Za-z_][\w.]*$/;

function identifiers(expr: string): string[] {
  return [...expr.matchAll(/[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?/g)]
    .map((m) => m[0].split('.').pop()!.toLowerCase())
    .filter((n) => !SQL_WORDS.has(n));
}

/** The WHEN conditions (a simple CASE's operand included) and THEN/ELSE values of one flat CASE, or null. */
function caseParts(expr: string): { conds: string[]; values: string[] } | null {
  const c = expr.trim().match(/^CASE\b([\s\S]*)\bEND$/i);
  if (!c || /\bCASE\b/i.test(c[1])) return null;
  const operand = c[1].split(/\bWHEN\b/i)[0];
  const conds = operand.trim() ? [operand.trim()] : [];
  const values: string[] = [];
  for (const m of c[1].matchAll(/\b(WHEN|THEN|ELSE)\b([\s\S]*?)(?=\bWHEN\b|\bTHEN\b|\bELSE\b|$)/gi)) {
    (m[1].toUpperCase() === 'WHEN' ? conds : values).push(m[2].trim());
  }
  return conds.length ? { conds, values } : null;
}

function valueIssue(expr: string, safeCols: Set<string>, grouped: Set<string> | null, probing: boolean): string | null {
  const unsafe = identifiers(expr).filter((n) => !safeCols.has(n));
  if (!unsafe.length || expr.trim() === '*' || IDENT_RX.test(expr.trim()) || LITERAL_RX.test(expr.trim())) return null;
  const parts = caseParts(expr);
  if (!parts) return `an expression on ${unsafe[0]}`;
  const columns = new Set(parts.values.filter((v) => !LITERAL_RX.test(v)).map((v) => v.toLowerCase()));
  if ([...columns].some((v) => !IDENT_RX.test(v))) return `an expression on ${unsafe[0]}`;
  // Two value columns (THEN col_04 ELSE gender) would let the probe count the wrong one.
  if (columns.size > 1) return 'CASE branches that yield different columns';
  const names = parts.conds.flatMap(identifiers);
  const bad = names.find((n) => !safeCols.has(n));
  if (bad) return `a condition on ${bad}`;
  const ungrouped = columns.size ? names.find((n) => !grouped?.has(n)) : undefined;
  if (ungrouped && !(grouped && probing)) return `a condition on ${ungrouped}, which the query does not group by`;
  return null;
}

/** Cuts raw at the top-level commas of blank (the same text with literals blanked). */
function splitRaw(blank: string, raw: string): string[] {
  const out: string[] = [];
  let lvl = 0;
  let from = 0;
  for (let j = 0; j < blank.length; j++) {
    if (blank[j] === '(') lvl++;
    else if (blank[j] === ')') lvl--;
    else if (blank[j] === ',' && lvl === 0) {
      out.push(raw.slice(from, j).trim());
      from = j + 1;
    }
  }
  out.push(raw.slice(from).trim());
  return out.filter(Boolean);
}

/** Columns whose values are few (at most 50) and each shared by at least k rows: safe to filter or group on. */
export function categoricalColumns(dataset: Pick<ParsedDataset, 'columns' | 'rows'>, k = SMALL_CELL_FLOOR): Set<string> {
  const out = new Set<string>();
  for (const col of dataset.columns) {
    const counts = new Map<string, number>();
    for (const r of dataset.rows) {
      const v = String(r[col] ?? '');
      counts.set(v, (counts.get(v) ?? 0) + 1);
      if (counts.size > 50) break;
    }
    if (counts.size <= 50 && [...counts.values()].every((n) => n >= k)) out.add(col.toLowerCase());
  }
  return out;
}

/**
 * Probe queries for one SELECT: per group and per value of every categorical column its CASE conditions test (a
 * cell), the non-null count of each per-person column it sums or averages. Any sum or difference of its conditional
 * aggregates is a sum over such cells, so each cell must hold 0 or at least k values. Only groups its HAVING keeps
 * are probed; when HAVING names an alias the probe cannot resolve, the fallback probes every group.
 */
function cellProbes(s: SelectClause, prefix: string, cols: string[], conds: string[]): string[] {
  const groups = splitRaw(s.groupBy!, s.raw.groupBy!);
  const items = splitRaw(s.items, s.raw.items).map((i) => i.replace(ALIAS_RX, ''));
  const keys = groups.map((g) => (/^\d+$/.test(g) ? items[Number(g) - 1] ?? g : g));
  const where = s.raw.where ? ` WHERE ${s.raw.where}` : '';
  const rowsWithKeys = `(SELECT *, ${keys.map((k, i) => `${k} AS __g${i}`).join(', ')} FROM ${s.raw.from}${where}) o`;
  const counts = cols.map((c, i) => `COUNT(o.${c}) AS c${i}`).join(', ');
  const cellBy = [...keys.map((_, i) => `o.__g${i}`), ...conds.map((c) => `o.${c}`)].join(', ');
  const all = `${prefix}SELECT ${counts} FROM ${rowsWithKeys} GROUP BY ${cellBy}`;
  if (!s.raw.having) return [all];
  const kept = `SELECT ${s.raw.items}, ${keys.map((k, i) => `${k} AS __k${i}`).join(', ')} FROM ${s.raw.from}${where} GROUP BY ${s.raw.groupBy} HAVING ${s.raw.having}`;
  const match = keys.map((_, i) => `h.__k${i} IS o.__g${i}`).join(' AND ');
  return [`${prefix}SELECT ${counts} FROM ${rowsWithKeys} WHERE EXISTS (SELECT 1 FROM (${kept}) h WHERE ${match}) GROUP BY ${cellBy}`, all];
}

// probes collects one counting query per conditional aggregate on an ungrouped categorical column; without it such
// a query is refused, with it the caller must run each probe and check its counts (checkSmallCellFloor does).
export function checkAggregateOnly(sql: string, safeCols: Set<string> = new Set(), probes?: string[][]): SqlValidationResult {
  // Blank string literals but keep their length, so clause offsets also cut the original SQL.
  // Quoted identifiers ("hr_comp_roster", `col`, [col]) are read as bare names, also length-preserving.
  const code = sql
    .replace(/'(?:[^']|'')*'/g, (m) => `'${' '.repeat(m.length - 2)}'`)
    .replace(/"([^"]*)"|`([^`]*)`|\[([^\]]*)\]/g, (_m, a, b, c) => ` ${a ?? b ?? c} `);
  if (/\bGROUP_CONCAT\s*\(/i.test(code)) return { allowed: false, reason: 'GROUP_CONCAT is not allowed in generated SQL' };
  const ctes = new Set([...code.matchAll(/\b(?:WITH|,)\s*([a-zA-Z_][a-zA-Z0-9_]*)\s+AS\s*\(/gi)].map((m) => m[1].toLowerCase()));
  // A CTE that keeps one row per person (WITH q AS (SELECT ... FROM hr_comp_roster)) is raw too.
  const rowLevelCtes = new Set<string>();
  // Probes repeat the statement's CTEs: the text before its last top-level SELECT.
  let mainSelect = 0;
  let depth = 0;
  for (let j = 0; j < code.length; j++) {
    if (code[j] === '(') depth++;
    else if (code[j] === ')') depth--;
    else if (depth === 0 && /^SELECT\b/i.test(code.slice(j, j + 7)) && !/\w/.test(code[j - 1] ?? '')) mainSelect = j;
  }
  const prefix = sql.slice(0, mainSelect);
  for (const s of selectClauses(code, sql)) {
    if (s.compound) return { allowed: false, reason: 'UNION, INTERSECT and EXCEPT are not allowed in generated SQL' };
    const refs = s.from ? [...flatten(s.from).matchAll(/(?:^\s*|\bJOIN\s+|,\s*)([A-Za-z_]\w*)/gi)].map((m) => m[1].toLowerCase()) : [];
    if (!refs.some((r) => !ctes.has(r) || rowLevelCtes.has(r))) continue; // reads only aggregated CTEs or subqueries, checked on their own
    // A join can repeat one person's row into every group (JOIN ... ON a.emp_id = 1).
    if (/\bJOIN\b|,/i.test(flatten(s.from!))) return { allowed: false, reason: 'Joins over per-person rows are not allowed in generated SQL' };
    if (s.groupBy === null && s.cte) {
      for (const item of splitTop(s.items)) {
        const expr = item.replace(ALIAS_RX, '');
        // An alias that reuses a categorical name (col_04 AS gender) would be read as that column later.
        const alias = item.slice(expr.length).replace(/^\s*(?:AS\s+)?/i, '').trim().toLowerCase();
        if (alias && safeCols.has(alias) && expr.trim().split('.').pop()!.toLowerCase() !== alias) {
          return { allowed: false, reason: `A row-level CTE may not name another expression ${alias}` };
        }
        // A rank or bucket (NTILE) is aggregated later; FIRST_VALUE, LAG and the like copy one person's value.
        if (/^\s*(?:NTILE|ROW_NUMBER|RANK|DENSE_RANK|PERCENT_RANK|CUME_DIST)\s*\([\s\S]*\)\s*OVER\s*\(/i.test(expr)) continue;
        if (/\bOVER\b/i.test(expr)) return { allowed: false, reason: 'Only rank and bucket window functions are allowed on per-person rows' };
        const issue = valueIssue(expr, safeCols, null, false);
        if (issue) return { allowed: false, reason: `A row-level CTE item with ${issue} can single out one person` };
      }
      rowLevelCtes.add(s.cte); // rows may feed a later aggregate, which is checked when it reads this CTE
      continue;
    }
    if (s.groupBy === null) return { allowed: false, reason: 'A SELECT over the raw table must GROUP BY' };
    // A window over raw rows (COUNT(*) OVER ()) keeps one output row per person; over a CTE of aggregates it is fine.
    if (/\bOVER\s*(\(|[A-Za-z_])/i.test(s.items)) return { allowed: false, reason: 'Window functions over the raw table are not allowed' };
    for (const m of s.items.matchAll(/\b(MIN|MAX)\s*\(/gi)) {
      const args = groupBody(s.items, m.index! + m[0].length - 1);
      if (args !== null && splitTop(args).length === 1) {
        return { allowed: false, reason: `${m[1].toUpperCase()} of one column returns one person's value` };
      }
    }
    // A condition on a per-person column inside an aggregate (AVG(CASE WHEN emp_id = 1 THEN col_04 END))
    // narrows it to one person even when the group itself passes the floor.
    const grouped = splitTop(s.groupBy).map((g) => g.split('.').pop()!.trim().toLowerCase());
    const groupedSet = new Set(grouped);
    const probeCols: string[] = [];
    const probeConds: string[] = [];
    for (const m of s.items.matchAll(/\b(COUNT|SUM|AVG|TOTAL|FILTER)\s*\(/gi)) {
      const fn = m[1].toUpperCase();
      const open = m.index! + m[0].length - 1;
      const args = groupBody(s.items, open);
      if (args === null) continue;
      if (fn === 'FILTER') {
        const bad = identifiers(args.replace(/^\s*WHERE\b/i, '')).find((n) => !safeCols.has(n) || !groupedSet.has(n));
        if (bad) return { allowed: false, reason: `FILTER on ${bad}, which is not a grouped categorical column, can single out one person` };
        continue;
      }
      const distinct = /^\s*DISTINCT\b/i.test(args);
      const arg = args.replace(/^\s*DISTINCT\b/i, '');
      if (splitTop(arg).length !== 1) return { allowed: false, reason: `${fn} takes one argument` };
      const issue = valueIssue(arg, safeCols, groupedSet, probes !== undefined);
      if (issue) return { allowed: false, reason: `${fn} over ${issue} can single out one person` };
      if (fn === 'COUNT' || !identifiers(arg).some((n) => !safeCols.has(n))) continue;
      // SUM(DISTINCT col_04) over 14 zeros and one salary is that salary.
      if (distinct) return { allowed: false, reason: `${fn}(DISTINCT ...) of a per-person column can single out one person` };
      const parts = caseParts(arg);
      const col = parts ? parts.values.find((v) => !LITERAL_RX.test(v))! : arg.trim();
      if (!probeCols.includes(col.split('.').pop()!.toLowerCase())) probeCols.push(col.split('.').pop()!.toLowerCase());
      for (const c of parts?.conds.flatMap(identifiers) ?? []) if (!groupedSet.has(c) && !probeConds.includes(c)) probeConds.push(c);
    }
    if (probes && probeCols.length) probes.push(cellProbes(s, prefix, probeCols, probeConds));
    const items = splitTop(s.items.replace(/^\s*(DISTINCT|ALL)\b/i, ''));
    for (const [i, item] of items.entries()) {
      if (grouped.includes(String(i + 1))) continue;
      // Drop a trailing alias ("expr AS a", "expr a") but not an operand ("0 + full_name").
      const expr = item.replace(ALIAS_RX, '');
      if (/(^|\.)\*$/.test(expr.trim())) return { allowed: false, reason: 'SELECT * is not allowed in an aggregate query' };
      const rest = stripCalls(expr, /\b(COUNT|SUM|AVG|TOTAL)\s*\(/i);
      for (const id of rest.matchAll(/[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?/g)) {
        const name = id[0].split('.').pop()!.toLowerCase();
        if (!SQL_WORDS.has(name) && !grouped.includes(name)) {
          return { allowed: false, reason: `${name} is neither grouped nor aggregated, so it would show one row's value` };
        }
      }
    }
  }
  return { allowed: true };
}

const normSql = (s: string) => s.replace(/\s+/g, ' ').trim().replace(/;+$/, '');
const VETTED_SQL = new Set(SQL_RECIPES.map((r) => normSql(r.sql)));

// Generated SQL may only return aggregates: it must GROUP BY, emit COUNT(*) AS n, and every result row
// must cover at least SMALL_CELL_FLOOR employees. Vetted recipes skip the text checks but not the row floor.
// This is a guard on model output, not a formal k-anonymity proof.
export function checkSmallCellFloor(
  sql: string,
  result: Pick<SqlExecutionResult, 'columns' | 'rows'>,
  k = SMALL_CELL_FLOOR,
  safeCols: Set<string> = new Set(),
  runProbe?: (sql: string) => unknown[][],
): SqlValidationResult {
  const vetted = VETTED_SQL.has(normSql(sql));
  if (!vetted) {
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
  // Vetted recipes skip the text checks but not the probes: a CSV with one non-null salary in a group still leaks.
  const probes: string[][] = [];
  const aggOnly = checkAggregateOnly(sql, safeCols, runProbe ? probes : undefined);
  if (!vetted && !aggOnly.allowed) return aggOnly;
  {
    // Each conditional aggregate must keep 0 rows, all rows, or at least k rows on each side of its condition in
    // every group; otherwise its value, or the group total minus it, describes fewer than k people.
    for (const alternatives of probes) {
      let rows: unknown[][] | null = null;
      let failure = '';
      for (const p of alternatives) {
        try {
          rows = runProbe!(p);
          break;
        } catch (err) {
          failure = err instanceof Error ? err.message : String(err);
        }
      }
      if (!rows) return { allowed: false, reason: `Row-count probe failed: ${failure}` };
      for (const cell of rows.map((r) => r.map((v) => Number(v ?? 0)))) {
        if (cell.some((c) => c !== 0 && c < k)) {
          return { allowed: false, reason: `A conditional aggregate covers fewer than ${k} employees in some group` };
        }
      }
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
  private safeCols = new Set<string>();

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
    this.safeCols = categoricalColumns(dataset);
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
    const floor = checkSmallCellFloor(sql, out, SMALL_CELL_FLOOR, this.safeCols, (probe) => {
      if (!validateReadOnlySql(probe, new Set([this.tableName])).allowed) throw new Error('probe is not read-only');
      return this.db.exec(probe)[0]?.values ?? [];
    });
    if (!floor.allowed) {
      throw new SmallCellError(floor.reason ?? 'Small-cell guard blocked the result');
    }
    return out;
  }
}
