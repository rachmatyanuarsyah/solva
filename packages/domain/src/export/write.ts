/**
 * Menulis isi ekspor — kontrak R1a `16` §4, §5.2. Semua berkas dibaca lewat kursor dari satu
 * transaksi snapshot dan mengalir ke ZIP di disk, sehingga memori tidak bergantung pada jumlah baris.
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { PoolClient } from 'pg';
import { ZipFile } from 'yazl';
import { raw, text } from '../accounting/csv.js';
import type { CompanyRef } from '../jobs/scheduled.js';
import { EXPORT_FORMAT_VERSION, SKIP_REASONS, plannedFiles } from './registry.js';
import type { ExportDataset, PlannedFile } from './registry.js';

/** Baris per pengambilan menyesuaikan lebar baris, supaya satu potongan ±512 KB. */
const MAX_ROWS = 1_000;
const MIN_ROWS = 20;
const CHUNK_CHARS = 512 * 1024;

/** Kegagalan yang tidak akan berubah bila diulang. */
export class ExportStopped extends Error {
  constructor(readonly code: 'TIMEOUT' | 'TOO_LARGE' | 'PERMISSION_REVOKED') {
    super(`Ekspor dihentikan: ${code}`);
  }
}

export interface ExportFileResult {
  readonly sizeBytes: number;
  readonly md5: string;
  readonly rowCount: number;
}

interface Column {
  readonly name: string;
  readonly sql: string;
  /** Teks: diberi pelindung formula. */
  readonly text: boolean;
}

const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`;
const literal = (v: string): string => `'${v.replace(/'/g, "''")}'`;

function scalar(name: string, type: string | undefined): Column {
  const col = quote(name);
  switch (type) {
    case undefined:
      throw new Error(`Ekspor: kolom ${name} tidak ada di schema`);
    case 'timestamptz':
      return {
        name,
        sql: `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
        text: false,
      };
    case 'date':
      return { name, sql: `to_char(${col}, 'YYYY-MM-DD')`, text: false };
    case '_uuid':
      return { name, sql: `array_to_string(${col}, ' ')`, text: false };
    case 'uuid':
    case 'numeric':
    case 'bool':
    case 'int2':
    case 'int4':
    case 'int8':
      return { name, sql: `${col}::text`, text: false };
    case 'text':
    case 'bpchar':
      return { name, sql: `${col}::text`, text: true };
    default:
      throw new Error(`Ekspor: tipe ${type} pada kolom ${name} belum ditangani`);
  }
}

function columnsOf(file: PlannedFile, types: ReadonlyMap<string, string>): Column[] {
  return [
    ...file.columns.split(' ').map((c) => scalar(c, types.get(`${file.table}.${c}`))),
    ...Object.entries(file.last4 ?? {}).map(([name, c]) => ({
      name,
      sql: `right(regexp_replace(${quote(c)}, '\\D', '', 'g'), 4)`,
      text: true,
    })),
    ...Object.entries(file.json ?? {}).map(([name, [c, ...path]]) => ({
      name,
      sql: `${quote(c)} #>> ARRAY[${path.map(literal).join(', ')}]`,
      text: true,
    })),
  ];
}

async function columnTypes(
  tx: PoolClient,
  tables: readonly string[],
): Promise<Map<string, string>> {
  const { rows } = await tx.query<{ key: string; type: string }>(
    `SELECT c.relname || '.' || a.attname AS key, t.typname AS type
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_type t ON t.oid = a.atttypid
      WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1)
        AND a.attnum > 0 AND NOT a.attisdropped`,
    [tables],
  );
  return new Map(rows.map((r) => [r.key, r.type]));
}

interface ManifestFile {
  readonly name: string;
  readonly table: string;
  readonly dataset: ExportDataset;
  readonly rows: number;
  readonly columns: readonly string[];
  readonly sha256: string;
}

/** Isi satu CSV; baris manifest-nya ditambahkan sesudah baris terakhir. */
async function* csvChunks(
  tx: PoolClient,
  c: CompanyRef,
  file: PlannedFile,
  columns: readonly Column[],
  step: () => Promise<void>,
  done: (entry: ManifestFile) => void,
): AsyncGenerator<Buffer> {
  const hash = createHash('sha256');
  const emit = (s: string): Buffer => {
    const bytes = Buffer.from(s, 'utf8');
    hash.update(bytes);
    return bytes;
  };
  yield emit(`\uFEFF${columns.map((x) => x.name).join(',')}\r\n`);
  await step();
  await tx.query(
    `DECLARE export_rows NO SCROLL CURSOR FOR
       SELECT ${columns.map((x) => x.sql).join(', ')} FROM ${quote(file.table)}
        WHERE tenant_id = ${literal(c.tenantId)}::uuid AND company_id = ${literal(c.companyId)}::uuid
          ${file.where === undefined ? '' : `AND ${file.where}`}`,
  );
  let count = 0;
  let limit = 100;
  for (;;) {
    await step();
    const { rows } = await tx.query<(string | null)[]>({
      text: `FETCH ${String(limit)} FROM export_rows`,
      rowMode: 'array',
    });
    if (rows.length === 0) break;
    count += rows.length;
    let chunk = '';
    for (const row of rows) {
      chunk += `${row.map((v, i) => ((columns[i] as Column).text ? text(v) : raw(v))).join(',')}\r\n`;
    }
    yield emit(chunk);
    if (rows.length < limit) break;
    limit = Math.max(
      MIN_ROWS,
      Math.min(MAX_ROWS, Math.floor((rows.length * CHUNK_CHARS) / chunk.length)),
    );
  }
  await step();
  await tx.query('CLOSE export_rows');
  done({
    name: file.path,
    table: file.table,
    dataset: file.dataset,
    rows: count,
    columns: columns.map((x) => x.name),
    sha256: hash.digest('hex'),
  });
}

export interface WriteExportInput {
  readonly company: CompanyRef;
  readonly requestedBy: string;
  readonly datasets: readonly ExportDataset[];
  readonly path: string;
  readonly maxBytes: number;
  /** Dipanggil sebelum setiap kueri: batas waktu dan penghentian proses. */
  readonly step: () => Promise<void>;
}

/** `tx` wajib transaksi snapshot berkonteks company. */
export async function writeExport(
  tx: PoolClient,
  input: WriteExportInput,
): Promise<ExportFileResult> {
  const { company: c } = input;
  // Sesudah pipeline gagal, generator yang tersisa tidak boleh memakai koneksi yang sudah dilepas.
  let stopped = false;
  const step = async (): Promise<void> => {
    if (!stopped) await input.step();
    if (stopped) throw new Error('Ekspor sudah dihentikan');
  };
  const files = plannedFiles(input.datasets);
  await step();
  // Seluruh tabel dibaca sampai habis, bukan hanya baris pertamanya.
  await tx.query('SET LOCAL cursor_tuple_fraction = 1');
  await tx.query('SET LOCAL jit = off');
  const types = await columnTypes(
    tx,
    files.map((f) => f.table),
  );
  const { rows: info } = await tx.query<{ name: string; at: Date }>(
    `SELECT display_name AS name, now() AS at FROM companies WHERE tenant_id = $1 AND id = $2`,
    [c.tenantId, c.companyId],
  );
  const company = info[0];
  if (company === undefined) throw new Error('Ekspor: company tidak ditemukan');

  const entries: ManifestFile[] = [];
  const zip = new ZipFile();
  // Galat di satu berkas menghentikan seluruh ZIP; tanpa ini pipeline menunggu selamanya.
  zip.on('error', (error) => (zip.outputStream as Readable).destroy(error as Error));
  const add = (path: string, make: () => AsyncIterable<Buffer>): void =>
    zip.addReadStreamLazy(path, { mtime: company.at }, (cb) => {
      const stream = Readable.from(make());
      stream.on('error', (error) => zip.emit('error', error));
      cb(null, stream);
    });
  for (const file of files) {
    const columns = columnsOf(file, types);
    add(file.path, () => csvChunks(tx, c, file, columns, step, (e) => entries.push(e)));
  }
  // Terakhir: baru lengkap sesudah semua CSV ditulis.
  add('manifest.json', async function* () {
    yield await Promise.resolve(
      Buffer.from(
        `${JSON.stringify(
          {
            formatVersion: EXPORT_FORMAT_VERSION,
            company: { id: c.companyId, tenantId: c.tenantId, name: company.name },
            snapshotAt: company.at.toISOString(),
            requestedBy: input.requestedBy,
            datasets: input.datasets,
            notes: [
              'CSV: UTF-8 dengan BOM, koma, RFC 4180, desimal titik, waktu ISO 8601 UTC.',
              "Teks yang diawali =, +, -, @, tab, atau CR diberi apostrof (') di depannya.",
              'Sel kosong berarti tidak ada nilai atau teks kosong.',
              `Tidak ikut: ${SKIP_REASONS.FREE_TEXT}; ${SKIP_REASONS.SECRET}; ${SKIP_REASONS.PROOF}.`,
            ],
            files: entries,
          },
          null,
          2,
        )}\n`,
      ),
    );
  });
  zip.end();

  let sizeBytes = 0;
  const md5 = createHash('md5');
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, cb) {
      sizeBytes += chunk.length;
      if (sizeBytes > input.maxBytes) {
        cb(new ExportStopped('TOO_LARGE'));
        return;
      }
      md5.update(chunk);
      cb(null, chunk);
    },
  });
  try {
    await pipeline(zip.outputStream, meter, createWriteStream(input.path, { mode: 0o600 }));
  } finally {
    stopped = true;
  }
  return {
    sizeBytes,
    md5: md5.digest('base64'),
    rowCount: entries.reduce((n, e) => n + e.rows, 0),
  };
}
