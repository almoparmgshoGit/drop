import { halalas } from '../../common/utils/payment.util';

const sar = (value: number) => Math.round(value) / 100;

/** The column a branch-limited employee may see: their branch's, or the head office's for one without a branch. */
export const visibleColumnKey = (branchId: string | null) => branchId ?? 'HQ';

/** The columns an employee held to some branches may see: those branches', or the head office's for none (null). */
export const visibleColumnKeys = (branchIds: string[] | null) => (branchIds === null ? ['HQ'] : branchIds);

type Table = { columns: { key: string; name: string; kind: string }[]; rows: { key: string; values: Record<string, number | null>; total: number; uncolumned?: boolean }[] };

/**
 * A statement by columns cut down to some columns (one key or several: a city's branches); each row's total becomes the
 * sum of what is left. A row not split by column (uncolumned) keeps its own total.
 */
export function limitColumns<T extends Table>(table: T, keys: string | string[]): T {
  const wanted = new Set(Array.isArray(keys) ? keys : [keys]);
  const shown = table.columns.filter((column) => wanted.has(column.key)).map((column) => column.key);
  return {
    ...table,
    columns: table.columns.filter((column) => wanted.has(column.key)),
    rows: table.rows.map((row) => {
      const values = Object.fromEntries(shown.map((key) => [key, row.values[key] ?? null]));
      const total = sar(shown.reduce((sum, key) => sum + halalas(values[key] ?? 0), 0));
      return { ...row, values, total: row.uncolumned ? row.total : total };
    }),
  };
}

/** The month's headline figures from a statement already cut down to some columns. */
export function kpisOfColumn<K extends { revenueNote: string }>(kpis: K, statement: Table, name?: string): K {
  const totalOf = (key: string) => statement.rows.find((row) => row.key === key)?.total ?? 0;
  const revenue = totalOf('revenue');
  const net = totalOf('net');
  const label = name ?? (statement.columns.length === 1 ? statement.columns[0].name : statement.columns.length ? 'فروعك' : 'فرعك');
  return {
    ...kpis,
    revenue,
    revenueNote: kpis.revenueNote.replace('كل الفروع', label),
    expenses: sar(halalas(revenue) - halalas(net)),
    net,
  };
}
