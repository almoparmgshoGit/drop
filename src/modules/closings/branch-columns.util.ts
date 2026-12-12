import { halalas } from '../../common/utils/payment.util';

const sar = (value: number) => Math.round(value) / 100;

/** The column a branch-limited employee may see: their branch's, or the head office's for one without a branch. */
export const visibleColumnKey = (branchId: string | null) => branchId ?? 'HQ';

type Table = { columns: { key: string; name: string; kind: string }[]; rows: { key: string; values: Record<string, number | null>; total: number }[] };

/** A statement by columns cut down to one column; each row's total becomes that column's value. */
export function limitColumns<T extends Table>(table: T, key: string): T {
  const shown = table.columns.some((column) => column.key === key);
  return {
    ...table,
    columns: table.columns.filter((column) => column.key === key),
    rows: table.rows.map((row) => {
      const value = shown ? (row.values[key] ?? null) : null;
      return { ...row, values: shown ? { [key]: value } : {}, total: value ?? 0 };
    }),
  };
}

/** The month's headline figures from a statement already cut down to one column. */
export function kpisOfColumn<K extends { revenueNote: string }>(kpis: K, statement: Table): K {
  const totalOf = (key: string) => statement.rows.find((row) => row.key === key)?.total ?? 0;
  const revenue = totalOf('revenue');
  const net = totalOf('net');
  const name = statement.columns[0]?.name ?? 'فرعك';
  return {
    ...kpis,
    revenue,
    revenueNote: kpis.revenueNote.replace('كل الفروع', name),
    expenses: sar(halalas(revenue) - halalas(net)),
    net,
  };
}
