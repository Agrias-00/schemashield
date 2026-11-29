// Deterministic 10,000-row HR compensation & voluntary attrition dataset generator
// plus RFC-4180 CSV parser for user-dropped local CSV files.

export type HrRosterRow = {
  emp_id: number;
  dept_cd: string;
  col_04: number;
  job_band: string;
  gender: 'F' | 'M';
  tenure_mo: number;
  termination_type: 'NONE' | 'VOLUNTARY' | 'INVOLUNTARY';
  contact_mail: string;
  nat_id_token: string;
  full_name: string;
};

export type GenericRow = Record<string, string | number>;

export type ParsedDataset = {
  tableName: string;
  columns: string[];
  rows: GenericRow[];
  rawBytes: number;
  isBuiltInHrFixture: boolean;
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateSyntheticHrDataset(count = 10000): {
  rows: HrRosterRow[];
  csv: string;
  dataset: ParsedDataset;
} {
  const rng = mulberry32(20261128);
  const depts = ['ENG_CORE', 'PRODUCT_OPS', 'SALES_EMEA', 'SUPPORT_APAC', 'DATA_LAB'];
  const bands = ['L3', 'L4', 'L5', 'L6'];
  const firstNames = ['Alex', 'Jimin', 'Minho', 'Elena', 'Marcus', 'Sora', 'Devon', 'Hana'];
  const lastNames = ['Park', 'Kim', 'Patel', 'Garcia', 'Sato', 'Nguyen', 'Meyer', 'Cho'];

  const rows: HrRosterRow[] = [];
  const columns = [
    'emp_id',
    'dept_cd',
    'col_04',
    'job_band',
    'gender',
    'tenure_mo',
    'termination_type',
    'contact_mail',
    'nat_id_token',
    'full_name',
  ];
  const lines = [columns.join(',')];

  for (let i = 1; i <= count; i++) {
    const isRare = i <= 3; // k=3 < 15 rare department to exercise complementary suppression
    const dept_cd = isRare ? 'RARE_EXEC' : depts[Math.floor(rng() * depts.length)];
    const bandIdx = isRare ? 3 : Math.floor(rng() * bands.length);
    const job_band = bands[bandIdx];
    const gender: 'F' | 'M' = rng() < 0.48 ? 'F' : 'M';

    // Planted within-band pay gap (~8.5% lower for F in ENG_CORE & SALES_EMEA at L4/L5)
    const gapCell =
      (dept_cd === 'ENG_CORE' || dept_cd === 'SALES_EMEA') &&
      (job_band === 'L4' || job_band === 'L5');
    const baseMean =
      4200000 +
      bandIdx * 1800000 +
      (dept_cd === 'ENG_CORE' ? 450000 : dept_cd === 'DATA_LAB' ? 300000 : 0);
    const jitter = Math.floor((rng() - 0.5) * 800000);
    const col_04 = isRare
      ? 19450123 + i
      : Math.round((gapCell && gender === 'F' ? baseMean * 0.915 : baseMean) + jitter);

    const tenure_mo = 1 + Math.floor(rng() * 72);
    const volProb =
      (job_band === 'L3' ? 0.17 : job_band === 'L4' ? 0.12 : job_band === 'L5' ? 0.08 : 0.03) +
      (gapCell && gender === 'F' ? 0.11 : 0);
    const rTerm = rng();
    const termination_type: 'NONE' | 'VOLUNTARY' | 'INVOLUNTARY' =
      rTerm < volProb ? 'VOLUNTARY' : rTerm < volProb + 0.035 ? 'INVOLUNTARY' : 'NONE';

    const fn = firstNames[Math.floor(rng() * firstNames.length)];
    const ln = lastNames[Math.floor(rng() * lastNames.length)];
    const full_name = isRare && i === 1 ? 'Kim Seo-yeon' : `${fn} ${ln}`;
    const contact_mail =
      isRare && i === 1
        ? 'alice.kim@example.org'
        : `${fn.toLowerCase()}.${ln.toLowerCase()}.${i}@example.com`;
    const nat_id_token =
      isRare && i === 1
        ? 'SSN-880102-1940212'
        : `ID-${String(100000 + i)}-${String(1000 + (i % 9000))}`;

    const row: HrRosterRow = {
      emp_id: i,
      dept_cd,
      col_04,
      job_band,
      gender,
      tenure_mo,
      termination_type,
      contact_mail,
      nat_id_token,
      full_name,
    };
    rows.push(row);
    lines.push(
      `${i},${dept_cd},${col_04},${job_band},${gender},${tenure_mo},${termination_type},${contact_mail},${nat_id_token},"${full_name}"`,
    );
  }

  const csv = lines.join('\n');
  const rawBytes = new TextEncoder().encode(csv).length;
  return {
    rows,
    csv,
    dataset: {
      tableName: 'hr_comp_roster',
      columns,
      rows,
      rawBytes,
      isBuiltInHrFixture: true,
    },
  };
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

export function sanitizeIdentifier(name: string, fallback: string): string {
  const clean = name
    .replace(/[^a-zA-Z0-9_]/g, '_')
    .replace(/^[0-9]+/, '_$&')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
  return clean || fallback;
}

export function parseCsvText(text: string, rawFileName = 'uploaded_table'): ParsedDataset {
  const lines = text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    throw new Error('CSV must include a header row and at least one data row.');
  }

  const rawHeaders = splitCsvLine(lines[0]);
  const seen = new Set<string>();
  const columns = rawHeaders.map((h, idx) => {
    let base = sanitizeIdentifier(h, `col_${idx + 1}`);
    while (seen.has(base)) base = `${base}_${idx + 1}`;
    seen.add(base);
    return base;
  });

  const rows: GenericRow[] = [];
  for (let r = 1; r < lines.length; r++) {
    const vals = splitCsvLine(lines[r]);
    const row: GenericRow = {};
    for (let c = 0; c < columns.length; c++) {
      const raw = vals[c] ?? '';
      if (raw !== '' && /^-?\d+(\.\d+)?$/.test(raw)) {
        const num = Number(raw);
        row[columns[c]] = Number.isSafeInteger(num) ? num : Number(num.toFixed(4));
      } else {
        row[columns[c]] = raw;
      }
    }
    rows.push(row);
  }

  const tableBase = rawFileName.replace(/\.[^.]+$/, '');
  const tableName = sanitizeIdentifier(tableBase, 'uploaded_table').toLowerCase();
  const rawBytes = new TextEncoder().encode(text).length;

  return {
    tableName,
    columns,
    rows,
    rawBytes,
    isBuiltInHrFixture: false,
  };
}
