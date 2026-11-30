import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { generateSyntheticHrDataset, parseCsvText } from '../src/lib/dataset.ts';
import {
  buildLocalCellIndex,
  buildSchemaCard,
  checkOutboundPayload,
  inferDeterministicColumnMeta,
  sha256HexSync,
} from '../src/lib/privacy.ts';
import { SQL_RECIPES, validateReadOnlySql, checkSmallCellFloor, checkQuestionCoverage, checkAggregateOnly, categoricalColumns } from '../src/lib/sqlEngine.ts';
import { formatBriefJson, formatBriefMarkdown } from '../src/lib/briefExport.ts';
import { deriveChartSpec } from '../src/lib/chartData.ts';

test('sha256HexSync matches standard NIST vector', () => {
  assert.equal(
    sha256HexSync('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
});

test('10,000-row HR dataset uncovers planted within-band gender pay gap in SQLite', () => {
  const { rows, dataset } = generateSyntheticHrDataset(10000);
  assert.equal(rows.length, 10000);
  assert.equal(dataset.tableName, 'hr_comp_roster');

  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE hr_comp_roster (
    emp_id INTEGER PRIMARY KEY, dept_cd TEXT, col_04 INTEGER, job_band TEXT,
    gender TEXT, tenure_mo INTEGER, termination_type TEXT, contact_mail TEXT,
    nat_id_token TEXT, full_name TEXT
  );`);
  const ins = db.prepare('INSERT INTO hr_comp_roster VALUES (?,?,?,?,?,?,?,?,?,?)');
  db.exec('BEGIN');
  for (const r of rows) {
    ins.run(r.emp_id, r.dept_cd, r.col_04, r.job_band, r.gender, r.tenure_mo, r.termination_type, r.contact_mail, r.nat_id_token, r.full_name);
  }
  db.exec('COMMIT');

  const payGapRecipe = SQL_RECIPES.find((r) => r.id === 'PAY_GAP_BY_BAND');
  assert.ok(payGapRecipe);
  const res = db.prepare(payGapRecipe.sql).all();
  const engL5 = res.find((r) => r.dept_cd === 'ENG_CORE' && r.job_band === 'L5');
  assert.ok(engL5, 'ENG_CORE L5 row expected');
  assert.ok(engL5.pay_gap_pct < -7, `Expected significant planted gap, got ${engL5.pay_gap_pct}`);
  assert.ok(engL5.female_vol_attr_pct > engL5.male_vol_attr_pct);
});

test('Schema Card prevents subtraction recovery and canary guard blocks arbitrary cell leaks', () => {
  const { rows, dataset } = generateSyntheticHrDataset(10000);
  const meta = inferDeterministicColumnMeta(dataset);
  const card = buildSchemaCard(dataset, meta);

  assert.equal('row_count' in card, false);
  assert.equal(card.row_scale, '~10k');
  assert.equal(card.suppressed_buckets_total, 2);
  assert.equal('RARE_EXEC' in (card.rounded_shares.dept_cd ?? {}), false);

  const index = buildLocalCellIndex(rows, dataset.columns);
  assert.ok(index.count >= 25000);

  // Clean question & Schema Card pass
  assert.equal(checkOutboundPayload(JSON.stringify(card), index).ok, true);
  assert.equal(
    checkOutboundPayload('Compare pay gap and voluntary attrition across departments.', index).ok,
    true,
  );

  // Planted & arbitrary row #4200 literals blocked
  const arbitrary = rows[4199];
  assert.equal(checkOutboundPayload('Check salary of Kim Seo-yeon.', index).ok, false);
  assert.equal(checkOutboundPayload('Look up alice.kim@example.org', index).ok, false);
  assert.equal(checkOutboundPayload(`Why does ${arbitrary.col_04} appear in ENG_CORE?`, index).ok, false);
});

test('SQL sandbox allows all 5 vetted recipes and blocks 5 unsafe statements', () => {
  const allowed = new Set(['hr_comp_roster']);
  for (const r of SQL_RECIPES) {
    assert.equal(validateReadOnlySql(r.sql, allowed).allowed, true, `Recipe ${r.id} should be allowed`);
  }
  const unsafe = [
    'DROP TABLE hr_comp_roster;',
    "ATTACH DATABASE '/tmp/x.db' AS x;",
    'PRAGMA table_info(hr_comp_roster);',
    'SELECT COUNT(*) FROM hr_comp_roster; DELETE FROM hr_comp_roster;',
    'SELECT name FROM sqlite_master;',
  ];
  for (const sql of unsafe) {
    assert.equal(validateReadOnlySql(sql, allowed).allowed, false, `Unsafe SQL should be blocked: ${sql}`);
  }
});

test('CSV parser and Audited Analysis Brief export format cleanly', () => {
  const parsed = parseCsvText('dept,salary,email\nENG,5000000,a@example.com\nOPS,4500000,b@example.com', 'test_file.csv');
  assert.equal(parsed.tableName, 'test_file');
  assert.equal(parsed.rows.length, 2);

  const { dataset } = generateSyntheticHrDataset(50);
  const card = buildSchemaCard(dataset, inferDeterministicColumnMeta(dataset));
  const md = formatBriefMarkdown({
    question: 'Test question',
    sql: 'SELECT 1 AS ok',
    schemaCard: card,
    outboundPayloadSha256: 'abc123',
    canaryPassed: true,
    stage1Source: 'local_rules',
    stage2Source: 'local_recipe_fallback',
    result: { columns: ['ok'], rows: [[1]], elapsedMs: 1.2 },
    wireLogs: [],
  });
  assert.match(md, /SchemaShield Audited Analysis Brief/);
  assert.match(md, /abc123/);

  const json = JSON.parse(
    formatBriefJson({
      question: 'Test question',
      sql: 'SELECT 1 AS ok',
      schemaCard: card,
      outboundPayloadSha256: 'abc123',
      canaryPassed: true,
      stage1Source: 'local_rules',
      stage2Source: 'local_recipe_fallback',
      result: { columns: ['ok'], rows: [[1]], elapsedMs: 1.2 },
      wireLogs: [],
    }),
  );
  assert.equal(json.privacy_audit.canary_passed, true);
});

test('deriveChartSpec handles wide pay-gap, long gender auto-pivot, and single-metric SQL outputs', () => {
  const wide = deriveChartSpec({
    columns: ['dept_cd', 'job_band', 'female_avg', 'male_avg', 'pay_gap_pct'],
    rows: [['ENG_CORE', 'L5', 8190000, 9000000, -9]],
    elapsedMs: 1,
  });
  assert.equal(wide?.mode, 'paygap');
  assert.equal(wide?.data[0]?.label, 'ENG_CORE L5');
  assert.equal(wide?.data[0]?.gapPct, -9);

  const longPivot = deriveChartSpec({
    columns: ['dept_cd', 'job_band', 'gender', 'avg_comp'],
    rows: [
      ['ENG_CORE', 'L5', 'F', 8190000],
      ['ENG_CORE', 'L5', 'M', 9000000],
    ],
    elapsedMs: 1,
  });
  assert.equal(longPivot?.mode, 'paygap');
  assert.equal(longPivot?.data[0]?.label, 'ENG_CORE L5');
  assert.equal(longPivot?.data[0]?.femaleAvg, 8190000);
  assert.equal(longPivot?.data[0]?.maleAvg, 9000000);
  assert.equal(longPivot?.data[0]?.gapPct, -9);

  const single = deriveChartSpec({
    columns: ['dept_cd', 'headcount', 'avg_monthly_comp'],
    rows: [
      ['ENG_CORE', 320, 7500000],
      ['SALES_EMEA', 240, 6200000],
    ],
    elapsedMs: 1,
  });
  assert.equal(single?.mode, 'single');
  if (single?.mode === 'single') {
    assert.equal(single.metricLabel, 'avg_monthly_comp');
    assert.equal(single.data.length, 2);
  }
});

test('small-cell guard rejects row-level or under-15 results from generated SQL and passes vetted recipes', () => {
  const ok = { columns: ['dept_cd', 'n', 'avg_salary'], rows: [['ENG_CORE', 412, 7100], ['SALES_EMEA', 15, 6400]] };
  assert.equal(checkSmallCellFloor('SELECT dept_cd, COUNT(*) AS n, AVG(col_04) AS avg_salary FROM hr_comp_roster GROUP BY dept_cd HAVING COUNT(*) >= 15', ok).allowed, true);
  const rowLevel = { columns: ['emp_id', 'col_04'], rows: [['E00001', 7300]] };
  assert.equal(checkSmallCellFloor('SELECT emp_id, col_04 FROM hr_comp_roster LIMIT 5', rowLevel).allowed, false, 'row-level SELECT must be blocked');
  const tiny = { columns: ['dept_cd', 'n'], rows: [['ENG_CORE', 412], ['DATA_LAB', 3]] };
  assert.equal(checkSmallCellFloor('SELECT dept_cd, COUNT(*) AS n FROM hr_comp_roster GROUP BY dept_cd', tiny).allowed, false, 'a 3-person bucket must be blocked');
  const faked = { columns: ['emp_id', 'n'], rows: [['E00001', 15]] };
  assert.equal(checkSmallCellFloor('SELECT emp_id, 15 AS n FROM hr_comp_roster', faked).allowed, false, 'n must come from COUNT(*) with GROUP BY');
  const literalTrick = "SELECT emp_id, col_04, 15 AS n FROM hr_comp_roster WHERE 'COUNT(*) AS n GROUP BY' <> ''";
  assert.equal(checkSmallCellFloor(literalTrick, { columns: ['emp_id', 'col_04', 'n'], rows: [['E1', 7000, 15]] }).allowed, false, 'keywords inside string literals do not count');
  for (const r of SQL_RECIPES) {
    assert.equal(checkSmallCellFloor(r.sql, { columns: ['g', 'n'], rows: [['a', 20]] }).allowed, true, `vetted recipe ${r.id} passes with large cells`);
    assert.equal(checkSmallCellFloor(r.sql, { columns: ['g', 'n'], rows: [['a', 3]] }).allowed, false, `vetted recipe ${r.id} still obeys the row floor`);
  }
});

test('deriveChartSpec pairs model-named female/male salary columns', () => {
  const spec = deriveChartSpec({ columns: ['dept_cd', 'job_band', 'female_avg_salary', 'male_avg_salary', 'gap_pct', 'n'], rows: [['ENG_CORE', 'L5', 7516035.58, 8258604.51, -8.99, 487]] });
  assert.equal(spec.mode, 'paygap');
  assert.equal(spec.data[0].gapPct, -8.99);
  assert.equal(spec.data[0].maleAvg, 8258604.51);
});

test('small-cell gate rejects a result that drops its grouping column', () => {
  const sql = "SELECT COUNT(*) AS n FROM hr_comp_roster WHERE termination_type = 'VOLUNTARY' GROUP BY dept_cd";
  assert.match(checkSmallCellFloor(sql, { columns: ['n'], rows: [[218], [236]] }).reason, /groups by/);
  const labelled = "SELECT dept_cd, COUNT(*) AS n FROM hr_comp_roster GROUP BY dept_cd";
  assert.equal(checkSmallCellFloor(labelled, { columns: ['dept_cd', 'n'], rows: [['ENG_CORE', 218]] }).allowed, true);
  const aliased = "SELECT job_band AS band, COUNT(*) AS n FROM hr_comp_roster GROUP BY job_band";
  assert.equal(checkSmallCellFloor(aliased, { columns: ['band', 'n'], rows: [['L4', 2534]] }).allowed, true, 'an aliased group column counts');
  const positional = "SELECT job_band, COUNT(*) AS n FROM hr_comp_roster GROUP BY 1";
  assert.equal(checkSmallCellFloor(positional, { columns: ['job_band', 'n'], rows: [['L4', 2534]] }).allowed, true, 'GROUP BY position counts');
});

test('question coverage gate rejects SQL that drops named cohorts or the asked metric', () => {
  const shares = { dept_cd: { ENG_CORE: '30%', SALES_EMEA: '20%' }, job_band: { L4: '25%', L5: '25%' }, gender: { F: '50%', M: '50%' } };
  const q = 'Measure within-band gender pay gap across ENG_CORE and SALES_EMEA (L4 and L5).';
  const pooled = "SELECT job_band, gender, COUNT(*) AS n, AVG(col_04) FROM t WHERE job_band IN ('L4','L5') GROUP BY job_band, gender";
  assert.equal(checkQuestionCoverage(pooled, q, shares).allowed, false);
  const noGender = "SELECT dept_cd, job_band, COUNT(*) AS n FROM t WHERE dept_cd IN ('ENG_CORE','SALES_EMEA') AND job_band IN ('L4','L5') GROUP BY dept_cd, job_band";
  assert.match(checkQuestionCoverage(noGender, q, shares).reason, /gender/);
  const good = "SELECT dept_cd, job_band, gender, COUNT(*) AS n FROM t WHERE dept_cd IN ('ENG_CORE','SALES_EMEA') AND job_band IN ('L4','L5') GROUP BY dept_cd, job_band, gender";
  assert.equal(checkQuestionCoverage(good, q, shares).allowed, true);
  // the vetted hero recipe passes its own question
  assert.equal(checkQuestionCoverage(SQL_RECIPES[0].sql, SQL_RECIPES[0].question, shares).allowed, true);
});

test('aggregate gate refuses bare columns, single-value aggregates and row-level reads', () => {
  const leaks = [
    'SELECT dept_cd, full_name, col_04, COUNT(*) AS n FROM hr_comp_roster GROUP BY dept_cd',
    'SELECT dept_cd, 0 + col_04 AS x, COUNT(*) AS n FROM hr_comp_roster GROUP BY dept_cd',
    'SELECT dept_cd, MAX(col_04) AS top, COUNT(*) AS n FROM hr_comp_roster GROUP BY dept_cd',
    'SELECT dept_cd, MIN(full_name) AS who, COUNT(*) AS n FROM hr_comp_roster GROUP BY dept_cd',
    'SELECT *, COUNT(*) AS n FROM hr_comp_roster GROUP BY dept_cd',
    'SELECT full_name, col_04, COUNT(*) OVER () AS n FROM hr_comp_roster',
    'SELECT dept_cd, GROUP_CONCAT(full_name) AS names, COUNT(*) AS n FROM hr_comp_roster GROUP BY dept_cd',
    'WITH a AS (SELECT dept_cd, COUNT(*) AS n FROM hr_comp_roster GROUP BY dept_cd) SELECT a.dept_cd, a.n, h.full_name FROM a JOIN hr_comp_roster h ON h.dept_cd = a.dept_cd',
    'SELECT dept_cd, (SELECT full_name FROM hr_comp_roster GROUP BY full_name LIMIT 1) AS who, COUNT(*) AS n FROM hr_comp_roster GROUP BY dept_cd',
    'SELECT dept_cd, COUNT(*) AS n FROM hr_comp_roster GROUP BY dept_cd UNION SELECT full_name, 99 FROM hr_comp_roster',
    'WITH q AS (SELECT full_name, dept_cd FROM hr_comp_roster) SELECT dept_cd, full_name, COUNT(*) AS n FROM q GROUP BY dept_cd',
    'WITH q AS (SELECT full_name, COUNT(*) OVER () AS n FROM hr_comp_roster) SELECT * FROM q',
    'SELECT dept_cd, COUNT(*) AS n, AVG(CASE WHEN emp_id = 1 THEN col_04 END) AS one FROM hr_comp_roster GROUP BY dept_cd',
    "SELECT dept_cd, COUNT(*) AS n, SUM(CASE WHEN full_name = 'Kim Seo-yeon' THEN col_04 ELSE 0 END) AS one FROM hr_comp_roster GROUP BY dept_cd",
    "SELECT dept_cd, COUNT(*) AS n, AVG(CASE WHEN nat_id_token = 'ID-123456-7890' THEN col_04 END) AS one FROM hr_comp_roster GROUP BY dept_cd",
    'WITH q AS (SELECT dept_cd, emp_id AS x, col_04 FROM hr_comp_roster) SELECT dept_cd, COUNT(*) AS n, AVG(CASE WHEN x = 1 THEN col_04 END) AS pay FROM q GROUP BY dept_cd',
    'SELECT dept_cd, COUNT(*) AS n, SUM((emp_id = 1) * col_04) AS one FROM hr_comp_roster GROUP BY dept_cd',
    'SELECT dept_cd, COUNT(*) AS n, AVG(col_04) FILTER (WHERE emp_id = 1) AS one FROM hr_comp_roster GROUP BY dept_cd',
    'WITH q AS (SELECT dept_cd, CASE WHEN emp_id = 1 THEN col_04 END AS v FROM hr_comp_roster) SELECT dept_cd, COUNT(*) AS n, AVG(v) AS one FROM q GROUP BY dept_cd',
    'SELECT dept_cd, COUNT(*) AS n, AVG(CASE WHEN col_04 > 400000 THEN col_04 END) AS top FROM hr_comp_roster GROUP BY dept_cd',
    'SELECT gender, COUNT(*) AS n, SUM(col_04 * (1 / (ABS(emp_id - 1) + 1))) AS pay FROM hr_comp_roster GROUP BY gender',
    "SELECT gender, COUNT(*) AS n, AVG(CASE WHEN gender = 'F' AND job_band = 'L6' THEN col_04 END) AS pay FROM hr_comp_roster GROUP BY gender",
    'WITH q AS (SELECT gender, col_04 * (1 / (ABS(emp_id - 1) + 1)) AS v FROM hr_comp_roster) SELECT gender, COUNT(*) AS n, SUM(v) AS pay FROM q GROUP BY gender',
    'SELECT dept_cd, COUNT(*) AS n, AVG(CASE emp_id WHEN 1 THEN col_04 END) AS pay FROM hr_comp_roster GROUP BY dept_cd',
    'SELECT b.dept_cd, COUNT(*) AS n, AVG(a.col_04) AS pay FROM hr_comp_roster a JOIN hr_comp_roster b ON a.emp_id = 1 GROUP BY b.dept_cd',
    "SELECT dept_cd, COUNT(*) AS n, SUM(CASE WHEN gender = 'F' THEN col_04 ELSE gender END) AS pay FROM hr_comp_roster GROUP BY dept_cd",
  ];
  const safe = new Set(['dept_cd', 'job_band', 'gender', 'termination_type']);
  for (const sql of leaks) assert.equal(checkAggregateOnly(sql, safe).allowed, false, sql);
  const fine = [
    'SELECT dept_cd, COUNT(*) AS n, AVG(col_04) AS avg_salary FROM hr_comp_roster GROUP BY dept_cd HAVING COUNT(*) >= 15',
    "SELECT job_band AS band, gender, COUNT(*) AS n, ROUND(AVG(CASE WHEN gender = 'F' THEN col_04 END), 0) AS f_avg FROM hr_comp_roster GROUP BY job_band, gender",
    'SELECT job_band, COUNT(*) AS n FROM hr_comp_roster GROUP BY 1',
    'SELECT dept_cd, COUNT(*) AS n, COUNT(emp_id) AS identified_n FROM hr_comp_roster GROUP BY dept_cd',
    "WITH q AS (SELECT job_band, CASE WHEN gender = 'F' THEN 1 ELSE 0 END AS f FROM hr_comp_roster) SELECT job_band, COUNT(*) AS n, SUM(f) AS f_n FROM q GROUP BY job_band",
  ];
  for (const sql of fine) assert.equal(checkAggregateOnly(sql, safe).allowed, true, sql);
  // Every vetted recipe would also pass if a model wrote it.
  for (const r of SQL_RECIPES) assert.equal(checkAggregateOnly(r.sql, safe).allowed, true, `recipe ${r.id}: ${checkAggregateOnly(r.sql, safe).reason}`);
  // The allow-list comes from the data: only columns whose every value covers the floor.
  const { dataset: ds } = generateSyntheticHrDataset();
  const cats = categoricalColumns(ds);
  for (const c of ['job_band', 'gender', 'termination_type']) assert.ok(cats.has(c), c);
  // dept_cd holds the planted 3-person RARE_EXEC, so CASE WHEN dept_cd = 'RARE_EXEC' would average 3 people.
  for (const c of ['dept_cd', 'emp_id', 'nat_id_token', 'full_name', 'col_04']) assert.ok(!cats.has(c), c);
  assert.equal(checkAggregateOnly("SELECT gender, COUNT(*) AS n, AVG(CASE WHEN dept_cd = 'RARE_EXEC' THEN col_04 END) AS x FROM hr_comp_roster GROUP BY gender", cats).allowed, false);
  for (const r of SQL_RECIPES) assert.equal(checkAggregateOnly(r.sql, cats).allowed, true, `recipe ${r.id} with data-derived columns`);
});

test('canary catches a 5-digit salary written with $ and a thousands separator', () => {
  const rows = [{ full_name: 'Kim Seo-yeon', col_04: 95000 }, { full_name: 'Lee Min-ho', col_04: 182400 }];
  const index = buildLocalCellIndex(rows, ['full_name', 'col_04']);
  assert.equal(checkOutboundPayload('Who earns 95000 in ENG_CORE?', index).ok, false);
  assert.equal(checkOutboundPayload('Who earns $95,000?', index).ok, false);
  assert.equal(checkOutboundPayload('Who earns $95,000.00 a year?', index).ok, false);
  const csvIndex = buildLocalCellIndex([{ full_name: 'Park Ji-woo', col_04: ' 88000.00 ' }], ['full_name', 'col_04']);
  assert.equal(checkOutboundPayload('Who earns 88000.00?', csvIndex).ok, false, 'a cell kept as text matches as written');
  assert.equal(checkOutboundPayload('Average pay by level since 2024?', index).ok, true);
});

test('conditional aggregate on an ungrouped categorical column passes only when a row-count probe proves every side covers the floor', () => {
  const { rows, dataset } = generateSyntheticHrDataset(10000);
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE hr_comp_roster (emp_id INTEGER, dept_cd TEXT, col_04 INTEGER, job_band TEXT, gender TEXT, tenure_mo INTEGER, termination_type TEXT, contact_mail TEXT, nat_id_token TEXT, full_name TEXT)');
  const ins = db.prepare('INSERT INTO hr_comp_roster VALUES (?,?,?,?,?,?,?,?,?,?)');
  for (const r of rows) ins.run(r.emp_id, r.dept_cd, r.col_04, r.job_band, r.gender, r.tenure_mo, r.termination_type, r.contact_mail, r.nat_id_token, r.full_name);
  const run = (q) => db.prepare(q).all().map((o) => Object.values(o));
  const exec = (q) => { const out = run(q); return { columns: Object.keys(db.prepare(q).all()[0] ?? {}), rows: out }; };
  const cats = categoricalColumns(dataset);
  // The side-by-side pay gap the model prompt asks for: gender is tested but not grouped.
  const sideBySide = "SELECT job_band, COUNT(*) AS n, AVG(CASE WHEN gender = 'F' THEN col_04 END) AS female_avg, AVG(CASE WHEN gender = 'M' THEN col_04 END) AS male_avg FROM hr_comp_roster WHERE dept_cd IN ('ENG_CORE') GROUP BY job_band HAVING COUNT(*) >= 15";
  assert.equal(checkSmallCellFloor(sideBySide, exec(sideBySide), 15, cats, run).allowed, true, checkSmallCellFloor(sideBySide, exec(sideBySide), 15, cats, run).reason);
  assert.equal(checkSmallCellFloor(sideBySide, exec(sideBySide), 15, cats).allowed, false, 'no probe runner, no pass');
  // Make one F in band L6 the only L6 of her gender: every group still has n >= 15, the probe must refuse.
  db.exec("UPDATE hr_comp_roster SET job_band = 'L5' WHERE job_band = 'L6' AND gender = 'F' AND emp_id <> (SELECT MIN(emp_id) FROM hr_comp_roster WHERE job_band = 'L6' AND gender = 'F')");
  const intersect = "SELECT gender, COUNT(*) AS n, AVG(CASE WHEN job_band = 'L6' THEN col_04 END) AS pay FROM hr_comp_roster GROUP BY gender";
  const res = exec(intersect);
  assert.ok(res.rows.every((r) => r[1] >= 15));
  assert.equal(checkSmallCellFloor(intersect, res, 15, cats, run).allowed, false);
  // One non-null salary among the women of a group, or one non-zero salary under DISTINCT, is one person's value.
  db.exec("UPDATE hr_comp_roster SET col_04 = NULL WHERE gender = 'F' AND job_band = 'L4' AND emp_id <> (SELECT MIN(emp_id) FROM hr_comp_roster WHERE gender = 'F' AND job_band = 'L4')");
  const nulls = "SELECT job_band, COUNT(*) AS n, AVG(CASE WHEN gender = 'F' THEN col_04 END) AS f_avg FROM hr_comp_roster GROUP BY job_band";
  assert.equal(checkSmallCellFloor(nulls, exec(nulls), 15, cats, run).allowed, false, 'NULL-thinned contributors');
  const distinct = 'SELECT job_band, COUNT(*) AS n, SUM(DISTINCT col_04) AS s FROM hr_comp_roster GROUP BY job_band';
  assert.equal(checkSmallCellFloor(distinct, exec(distinct), 15, cats, run).allowed, false, 'SUM(DISTINCT)');
  // Positional GROUP BY, a HAVING alias and a CTE prefix still yield a runnable probe.
  const fresh = new DatabaseSync(':memory:');
  fresh.exec('CREATE TABLE hr_comp_roster (emp_id INTEGER, dept_cd TEXT, col_04 INTEGER, job_band TEXT, gender TEXT, tenure_mo INTEGER, termination_type TEXT, contact_mail TEXT, nat_id_token TEXT, full_name TEXT)');
  const ins2 = fresh.prepare('INSERT INTO hr_comp_roster VALUES (?,?,?,?,?,?,?,?,?,?)');
  for (const r of rows) ins2.run(r.emp_id, r.dept_cd, r.col_04, r.job_band, r.gender, r.tenure_mo, r.termination_type, r.contact_mail, r.nat_id_token, r.full_name);
  const run2 = (q) => fresh.prepare(q).all().map((o) => Object.values(o));
  const exec2 = (q) => ({ columns: Object.keys(fresh.prepare(q).all()[0] ?? {}), rows: run2(q) });
  for (const q of [
    "SELECT job_band, COUNT(*) AS n, AVG(CASE WHEN gender = 'F' THEN col_04 END) AS female_avg FROM hr_comp_roster GROUP BY 1 HAVING female_avg > 0",
    "WITH q AS (SELECT job_band, col_04 FROM hr_comp_roster WHERE dept_cd = 'ENG_CORE') SELECT job_band, COUNT(*) AS n, AVG(col_04) AS avg_pay FROM q GROUP BY job_band",
  ]) assert.equal(checkSmallCellFloor(q, exec2(q), 15, cats, run2).allowed, true, `${q}: ${checkSmallCellFloor(q, exec2(q), 15, cats, run2).reason}`);
});

test('review-3 bypasses: quoted names, value-copying windows, renamed categoricals, cross-aggregate cells, NULL-thinned vetted recipes', () => {
  const { rows, dataset } = generateSyntheticHrDataset(10000);
  const cats = categoricalColumns(dataset);
  const mk = () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE hr_comp_roster (emp_id INTEGER, dept_cd TEXT, col_04 INTEGER, job_band TEXT, gender TEXT, tenure_mo INTEGER, termination_type TEXT, contact_mail TEXT, nat_id_token TEXT, full_name TEXT)');
    const ins = db.prepare('INSERT INTO hr_comp_roster VALUES (?,?,?,?,?,?,?,?,?,?)');
    for (const r of rows) ins.run(r.emp_id, r.dept_cd, r.col_04, r.job_band, r.gender, r.tenure_mo, r.termination_type, r.contact_mail, r.nat_id_token, r.full_name);
    const run = (q) => db.prepare(q).all().map((o) => Object.values(o));
    return { db, run, exec: (q) => ({ columns: Object.keys(db.prepare(q).all()[0] ?? {}), rows: run(q) }) };
  };
  // A quoted table or column is read as its bare name.
  assert.equal(checkAggregateOnly('SELECT dept_cd, "full_name", COUNT(*) AS n FROM "hr_comp_roster" GROUP BY dept_cd', cats).allowed, false);
  assert.equal(validateReadOnlySql('SELECT COUNT(*) AS n FROM "payroll_private" GROUP BY 1', new Set(['hr_comp_roster'])).allowed, false);
  // FIRST_VALUE copies one person's salary onto every row; NTILE stays allowed.
  assert.equal(checkAggregateOnly('WITH q AS (SELECT job_band, FIRST_VALUE(col_04) OVER (ORDER BY emp_id) AS v FROM hr_comp_roster) SELECT job_band, COUNT(*) AS n, AVG(v) AS pay FROM q GROUP BY job_band', cats).allowed, false);
  assert.equal(checkAggregateOnly('WITH q AS (SELECT job_band, NTILE(4) OVER (ORDER BY col_04) AS qt FROM hr_comp_roster) SELECT job_band, qt, COUNT(*) AS n FROM q GROUP BY job_band, qt', cats).allowed, true);
  // col_04 AS gender would be grouped as if it were the categorical column.
  assert.equal(checkAggregateOnly('WITH q AS (SELECT job_band, col_04 AS gender FROM hr_comp_roster) SELECT job_band, gender, COUNT(*) AS n FROM q GROUP BY job_band, gender', cats).allowed, false);
  // One F left in L6: each aggregate alone covers 15+, but f + l6 - either is her salary.
  const m = mk();
  m.db.exec("UPDATE hr_comp_roster SET job_band = 'L5' WHERE job_band = 'L6' AND gender = 'F' AND emp_id <> (SELECT MIN(emp_id) FROM hr_comp_roster WHERE job_band = 'L6' AND gender = 'F')");
  for (const q of [
    "SELECT termination_type, COUNT(*) AS n, SUM(CASE WHEN gender = 'F' THEN col_04 END) AS f FROM hr_comp_roster GROUP BY termination_type",
    "SELECT termination_type, COUNT(*) AS n, SUM(CASE WHEN job_band = 'L6' THEN col_04 END) AS l6 FROM hr_comp_roster GROUP BY termination_type",
  ]) assert.equal(checkSmallCellFloor(q, m.exec(q), 15, cats, m.run).allowed, true, q);
  const pair = "SELECT termination_type, COUNT(*) AS n, SUM(CASE WHEN gender = 'F' THEN col_04 END) AS f, SUM(CASE WHEN job_band = 'L6' THEN col_04 END) AS l6, SUM(CASE WHEN gender = 'F' OR job_band = 'L6' THEN col_04 END) AS either FROM hr_comp_roster GROUP BY termination_type";
  assert.equal(checkSmallCellFloor(pair, m.exec(pair), 15, cats, m.run).allowed, false, 'cross-aggregate differencing');
  // Vetted recipes run the probes too: one non-null F salary in L4 makes the pay-gap recipe show it.
  const v = mk();
  for (const r of SQL_RECIPES) assert.equal(checkSmallCellFloor(r.sql, v.exec(r.sql), 15, cats, v.run).allowed, true, r.id);
  v.db.exec("UPDATE hr_comp_roster SET col_04 = NULL WHERE gender = 'F' AND job_band = 'L4' AND emp_id <> (SELECT MIN(emp_id) FROM hr_comp_roster WHERE gender = 'F' AND job_band = 'L4')");
  const gap = SQL_RECIPES.find((r) => r.id === 'PAY_GAP_BY_BAND');
  assert.equal(checkSmallCellFloor(gap.sql, v.exec(gap.sql), 15, cats, v.run).allowed, false, 'NULL-thinned vetted recipe');
});
