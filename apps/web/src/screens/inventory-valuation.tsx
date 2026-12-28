/** Valuasi persediaan saat ini (kontrak R1a `15` §6.2). */
import {
  INVENTORY_PROCEDURES,
  type ValuationReport,
  type ValuationRow,
} from '../lib/contracts-inventory.js';
import { formatQuantity, formatRupiah } from '../lib/format.js';
import { ReportCard } from '../components/report-card.js';

export function ValuationCard(): JSX.Element {
  return (
    <ReportCard<ValuationRow, ValuationReport>
      title="Valuasi persediaan"
      intro="Nilai persediaan saat ini menurut harga rata-rata, per gudang dan barang. Totalnya sama dengan saldo persediaan di buku besar."
      path={INVENTORY_PROCEDURES.valuation}
      exportPath={INVENTORY_PROCEDURES.exportValuation}
      emptyTitle="Belum ada persediaan"
      emptyText="Barang yang punya stok atau nilai tampil di sini."
      summary={(r) =>
        r.warehouses.length > 1 && (
          <dl className="kv">
            {r.warehouses.map((w) => (
              <div key={w.warehouseId} style={{ display: 'contents' }}>
                <dt>
                  {w.code} — {w.name}
                </dt>
                <dd>{formatRupiah(w.value)}</dd>
              </div>
            ))}
          </dl>
        )
      }
      head={
        <>
          <th scope="col">Gudang</th>
          <th scope="col">Barang</th>
          <th scope="col" className="num">
            Stok
          </th>
          <th scope="col" className="num">
            Harga rata-rata
          </th>
          <th scope="col" className="num">
            Nilai
          </th>
        </>
      }
      row={(r) => (
        <tr key={`${r.warehouseId}|${r.skuId}`}>
          <td>{r.warehouseCode}</td>
          <td>
            <span className="mono">{r.skuCode}</span> {r.skuName}
          </td>
          <td className="num">{formatQuantity(r.quantity)}</td>
          <td className="num">{formatRupiah(r.averageCost)}</td>
          <td className="num">{formatRupiah(r.value)}</td>
        </tr>
      )}
    />
  );
}
