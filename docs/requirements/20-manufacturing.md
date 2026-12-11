# Kebutuhan 3.1.20 Manufacturing [R5]
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: FR dan aturan normatif Manufacturing [R5]

#### 3.1.20 Manufacturing [R5]

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-141 | BOM, production order, konsumsi material, output, WIP, scrap/yield, traceability, costing | Could | R5 |

Workflow `DRAFT → PLANNED → MATERIALS_RESERVED → RELEASED → IN_PROGRESS → COMPLETED → CLOSED`. Biaya produksi = material (issue WAC) + tenaga kerja langsung + overhead; unit cost = total / qty output baik. Jurnal: konsumsi Dr WIP / Cr Inventory bahan baku; penyelesaian Dr Inventory barang jadi / Cr WIP. Detail disusun sebagai DoR R5.
