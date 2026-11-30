// Zero-row privacy math: subtraction-safe Schema Card, complementary bucket suppression,
// synchronous pure-TS SHA-256, and full-table local cell hash canary blocking.

import type { GenericRow, ParsedDataset } from './dataset.ts';

export const BUCKET_FLOOR = 15;

export type SchemaColumnMeta = {
  name: string;
  semantic: string;
  pii_blocked: boolean;
  type: 'INTEGER' | 'REAL' | 'TEXT';
};

export type SchemaCard = {
  table: string;
  row_scale: string;
  bucket_floor: number;
  columns: SchemaColumnMeta[];
  rounded_shares: Record<string, Record<string, string>>;
  suppressed_buckets_total: number;
};

export type LocalCellIndex = {
  hashes: Set<string>;
  count: number;
};

export type CanaryResult = {
  ok: boolean;
  leaks: string[];
};

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256HexSync(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => x.toString(16).padStart(8, '0')).join('');
}

const KNOWN_PII_RX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\bSSN-\d{6}-\d{7}\b|\bID-\d{6}-\d{4}\b/;
const PII_COL_NAME_RX = /(mail|email|ssn|nat_id|national|phone|mobile|full_name|first_name|last_name|address|passport|iban|card)/i;

export function inferDeterministicColumnMeta(dataset: ParsedDataset): Record<string, { semantic: string; pii_blocked: boolean }> {
  const out: Record<string, { semantic: string; pii_blocked: boolean }> = {};
  const sample = dataset.rows.slice(0, 25);

  for (const col of dataset.columns) {
    const sampleVals = sample.map((r) => String(r[col] ?? '')).filter(Boolean);
    const hasPiiValue = sampleVals.some((v) => KNOWN_PII_RX.test(v));
    const hasPiiName = PII_COL_NAME_RX.test(col);
    const pii_blocked = hasPiiValue || hasPiiName;

    let semantic = col.toLowerCase();
    if (col === 'emp_id') semantic = 'employee_surrogate_id';
    else if (col === 'dept_cd') semantic = 'department_cost_center_code';
    else if (col === 'col_04') semantic = 'numeric_metric_or_compensation';
    else if (col === 'job_band') semantic = 'compensation_job_band';
    else if (col === 'gender') semantic = 'employee_gender';
    else if (col === 'tenure_mo') semantic = 'tenure_months';
    else if (col === 'termination_type') semantic = 'separation_category';
    else if (/mail/i.test(col)) semantic = 'pii_email';
    else if (/nat_id|ssn/i.test(col)) semantic = 'pii_national_id';
    else if (/name/i.test(col)) semantic = 'pii_person_name';

    out[col] = { semantic, pii_blocked };
  }
  return out;
}

// Salaries are 5-6 digits; 4-digit numbers (years) stay out so a question naming a year still passes.
const LONG_NUMBER_RX = /^\d{5,}(\.\d+)?$/;

export function buildLocalCellIndex(rows: GenericRow[], columns: string[]): LocalCellIndex {
  const hashes = new Set<string>();
  const freq = new Map<string, Map<string, number>>();

  for (const col of columns) freq.set(col, new Map());
  for (const r of rows) {
    for (const col of columns) {
      const val = String(r[col] ?? '').trim();
      if (!val) continue;
      const m = freq.get(col)!;
      m.set(val, (m.get(val) ?? 0) + 1);
    }
  }

  for (const r of rows) {
    for (const col of columns) {
      const val = String(r[col] ?? '').trim();
      if (val.length < 6 && !LONG_NUMBER_RX.test(val)) continue;
      const count = freq.get(col)?.get(val) ?? 0;
      const isIdentifierCol = PII_COL_NAME_RX.test(col) || typeof r[col] === 'number';
      if (isIdentifierCol || count < BUCKET_FLOOR || KNOWN_PII_RX.test(val)) {
        hashes.add(sha256HexSync(val.toLowerCase()));
      }
    }
  }

  return { hashes, count: hashes.size };
}

export function buildSchemaCard(
  dataset: ParsedDataset,
  metaMap: Record<string, { semantic: string; pii_blocked: boolean }>,
  bucketFloor = BUCKET_FLOOR,
): SchemaCard {
  const { rows, columns, tableName } = dataset;

  const colMeta: SchemaColumnMeta[] = columns.map((name) => {
    let type: 'INTEGER' | 'REAL' | 'TEXT' = 'TEXT';
    const firstNonEmpty = rows.find((r) => r[name] !== '' && r[name] !== undefined)?.[name];
    if (typeof firstNonEmpty === 'number') {
      type = Number.isInteger(firstNonEmpty) ? 'INTEGER' : 'REAL';
    }
    const meta = metaMap[name] ?? { semantic: name, pii_blocked: false };
    return {
      name,
      semantic: meta.semantic,
      pii_blocked: meta.pii_blocked,
      type,
    };
  });

  const rounded_shares: Record<string, Record<string, string>> = {};
  let suppressedTotal = 0;

  for (const cm of colMeta) {
    if (cm.pii_blocked || cm.type !== 'TEXT') continue;
    const counts = new Map<string, number>();
    for (const r of rows) {
      const v = String(r[cm.name] ?? '');
      counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    if (counts.size > 20 || counts.size === 0) continue;

    const kept: Array<[string, number]> = [];
    let primarySuppressed = 0;
    for (const [k, v] of counts.entries()) {
      if (v >= bucketFloor) kept.push([k, v]);
      else primarySuppressed++;
    }
    let complementarySuppressed = 0;
    if (primarySuppressed === 1 && kept.length > 1) {
      kept.sort((a, b) => a[1] - b[1]);
      kept.shift();
      complementarySuppressed = 1;
    }
    suppressedTotal += primarySuppressed + complementarySuppressed;

    const dist: Record<string, string> = {};
    for (const [k, v] of kept) {
      dist[k] = `${Math.round((v / rows.length) * 100)}%`;
    }
    rounded_shares[cm.name] = dist;
  }

  const row_scale =
    rows.length >= 1000
      ? `~${Math.round(rows.length / 1000)}k`
      : `~${Math.max(100, Math.round(rows.length / 100) * 100)}`;

  return {
    table: tableName,
    row_scale,
    bucket_floor: bucketFloor,
    columns: colMeta,
    rounded_shares,
    suppressed_buckets_total: suppressedTotal,
  };
}

export function checkOutboundPayload(text: string, cellIndex: LocalCellIndex): CanaryResult {
  const leaks: string[] = [];
  const piiRegexes = [
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    /\bSSN-\d{6}-\d{7}\b/g,
    /\bID-\d{6}-\d{4}\b/g,
  ];
  for (const rx of piiRegexes) {
    const m = text.match(rx);
    if (m) leaks.push(...m);
  }

  const words = text
    .split(/\s+/)
    .map((t) => t.replace(/^[('"[\s]+|[.,;:!?)'"\]]+$/g, ''))
    .filter(Boolean);

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    // "$95,000" and "$95,000.00" are checked as 95000.
    const num = w.replace(/^\$/, '').replace(/,(?=\d{3}(\D|$))/g, '').replace(/\.0+$/, '');
    // A cell kept as text ("88000.00") matches as written; a number cell matches its normalised form.
    for (const key of new Set([w, num])) {
      if ((key.length >= 6 || LONG_NUMBER_RX.test(key)) && cellIndex.hashes.has(sha256HexSync(key.toLowerCase()))) {
        leaks.push(w);
        break;
      }
    }
    if (i + 1 < words.length) {
      const pair = `${w} ${words[i + 1]}`;
      if (cellIndex.hashes.has(sha256HexSync(pair.toLowerCase()))) {
        leaks.push(pair);
      }
    }
  }

  return { ok: leaks.length === 0, leaks: [...new Set(leaks)] };
}
