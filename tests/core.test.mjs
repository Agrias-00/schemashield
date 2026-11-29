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
import { SQL_RECIPES, validateReadOnlySql } from '../src/lib/sqlEngine.ts';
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
