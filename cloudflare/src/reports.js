import { cashSummary, recordCashCount } from "./extras.js";
import { buildPdf, buildXlsx } from "./export-formats.js";
import { recordAudit } from "./audit.js";
import {
  nextLocalDate,
  santiagoDateKey,
  santiagoMidnightUtc,
} from "./local-time.js";

const PAGE_SIZE = 25;
const MAX_REPORT_DAYS = 366;
const MAX_EXPORT_ROWS = 5000;
const MAX_INVENTORY_ROWS = 10000;
const santiagoTimeFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: "America/Santiago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const PAYMENT_NAMES = {
  efectivo: "Efectivo",
  tarjeta: "Tarjeta",
  transferencia: "Transferencia",
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
const fail = (status, detail) => json({ detalle: detail }, status);

function isDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? "")) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

function normalizeSalesRange(url) {
  const today = santiagoDateKey();
  const defaultFrom = `${today.slice(0, 7)}-01`;
  let from = isDate(url.searchParams.get("desde")) ? url.searchParams.get("desde") : defaultFrom;
  let to = isDate(url.searchParams.get("hasta")) ? url.searchParams.get("hasta") : today;
  if (from > to) [from, to] = [to, from];
  const days = Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000,
  ) + 1;
  if (days > MAX_REPORT_DAYS) {
    throw Object.assign(new Error(`El período no puede superar ${MAX_REPORT_DAYS} días en el plan Workers Free.`), { status: 400 });
  }
  return { from, to, days };
}

function normalizePage(value) {
  const parsed = Number.parseInt(value ?? "1", 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 1_000_000) : 1;
}

async function selectedCashier(db, rawId) {
  const id = String(rawId ?? "").trim();
  if (!id) return { id: null, filter: "" };
  const user = await db.prepare(
    "SELECT id FROM staff WHERE id = ? AND active = 1",
  ).bind(id).first();
  return user ? { id: user.id, filter: id } : { id: null, filter: "" };
}

function filterForSales(from, to, cashierId, alias = "s") {
  const conditions = [`${alias}.created_at >= ?`, `${alias}.created_at < ?`];
  const values = [santiagoMidnightUtc(from), santiagoMidnightUtc(nextLocalDate(to))];
  if (cashierId) {
    conditions.push(`${alias}.cashier_id = ?`);
    values.push(cashierId);
  }
  return { sql: conditions.join(" AND "), values };
}

function dayKeys(from, count) {
  const days = [];
  let current = from;
  for (let index = 0; index < count; index += 1) {
    days.push(current);
    current = nextLocalDate(current);
  }
  return days;
}

async function activeStaff(db) {
  const { results } = await db.prepare(
    "SELECT id, username, display_name FROM staff WHERE active = 1 ORDER BY display_name COLLATE NOCASE, username COLLATE NOCASE",
  ).all();
  return (results ?? []).map((user) => ({
    id: user.id,
    name: user.display_name?.trim() || user.username,
  }));
}

async function salesListing(db, filter, requestedPage, full = false) {
  const count = await db.prepare(
    `SELECT COUNT(*) AS count FROM sales s WHERE ${filter.sql}`,
  ).bind(...filter.values).first();
  const totalRows = Number(count?.count ?? 0);
  const pageCount = Math.max(1, Math.ceil(totalRows / PAGE_SIZE));
  const page = full ? 1 : Math.min(requestedPage, pageCount);
  const limit = full ? MAX_EXPORT_ROWS + 1 : PAGE_SIZE;
  const offset = full ? 0 : (page - 1) * PAGE_SIZE;
  const { results } = await db.prepare(
    `SELECT s.id, s.cashier_id, s.ticket_code, s.subtotal_clp, s.discount_clp,
            s.iva_clp, s.total_clp, s.change_clp, s.status, s.created_at,
            st.display_name AS cashier, st.username AS cashier_username
     FROM sales s JOIN staff st ON st.id = s.cashier_id
     WHERE ${filter.sql}
     ORDER BY s.created_at DESC, s.id DESC LIMIT ? OFFSET ?`,
  ).bind(...filter.values, limit, offset).all();
  if (full && (results?.length ?? 0) > MAX_EXPORT_ROWS) {
    throw Object.assign(new Error(`La exportación supera el límite de ${MAX_EXPORT_ROWS} ventas; reduce el período.`), { status: 413 });
  }
  const sales = results ?? [];
  if (!sales.length) return { sales, totalRows, page, pageCount };
  const ids = sales.map(({ id }) => id);
  const marks = ids.map(() => "?").join(", ");
  const { results: payments } = await db.prepare(
    `SELECT sale_id, medium FROM sale_payments WHERE sale_id IN (${marks}) ORDER BY sale_id, id`,
  ).bind(...ids).all();
  const paymentMap = new Map(sales.map(({ id }) => [id, []]));
  for (const payment of payments ?? []) {
    paymentMap.get(payment.sale_id)?.push(PAYMENT_NAMES[payment.medium] ?? payment.medium);
  }
  return {
    sales: sales.map((sale) => ({
      ...sale,
      cashier: sale.cashier?.trim() || sale.cashier_username,
      state_label: sale.status === "voided" ? "Anulada" : "Completada",
      payment_names: paymentMap.get(sale.id) ?? [],
    })),
    totalRows,
    page,
    pageCount,
  };
}

async function dailySales(db, from, count, cashierId) {
  const days = dayKeys(from, count);
  const bounds = days.map((day) => [
    day,
    santiagoMidnightUtc(day),
    santiagoMidnightUtc(nextLocalDate(day)),
  ]);
  const values = bounds.flat();
  const rows = bounds.map(() => "(?, ?, ?)").join(", ");
  const sellerCondition = cashierId ? " AND s.cashier_id = ?" : "";
  if (cashierId) values.push(cashierId);
  const { results } = await db.prepare(
    `WITH day_bounds(day, start_at, end_at) AS (VALUES ${rows})
     SELECT day_bounds.day AS day,
            COALESCE(SUM(s.total_clp), 0) AS total,
            COUNT(s.id) AS count
     FROM day_bounds
     LEFT JOIN sales s ON s.created_at >= day_bounds.start_at
       AND s.created_at < day_bounds.end_at
       AND s.status = 'completed'${sellerCondition}
     GROUP BY day_bounds.day ORDER BY day_bounds.day`,
  ).bind(...values).all();
  const totals = (results ?? []).map((row) => Number(row.total ?? 0));
  const maximum = Math.max(0, ...totals);
  return (results ?? []).map((row) => {
    const total = Number(row.total ?? 0);
    const percentage = total && maximum
      ? Math.max(2, Math.floor(total / maximum * 100 + 0.5))
      : 0;
    return { date: row.day, total, count: Number(row.count ?? 0), percentage };
  });
}

function saleAggregateSql(filter) {
  return `SELECT
    SUM(CASE WHEN s.status = 'completed' THEN 1 ELSE 0 END) AS completed_count,
    COALESCE(SUM(CASE WHEN s.status = 'completed' THEN s.total_clp ELSE 0 END), 0) AS completed_total,
    COALESCE(SUM(CASE WHEN s.status = 'completed' THEN s.subtotal_clp ELSE 0 END), 0) AS completed_subtotal,
    COALESCE(SUM(CASE WHEN s.status = 'completed' THEN s.discount_clp ELSE 0 END), 0) AS completed_discount,
    COALESCE(SUM(CASE WHEN s.status = 'completed' AND s.iva_clp IS NOT NULL THEN s.iva_clp ELSE 0 END), 0) AS recorded_iva,
    SUM(CASE WHEN s.status = 'completed' AND s.iva_clp IS NULL THEN 1 ELSE 0 END) AS missing_iva_count,
    COALESCE(SUM(CASE WHEN s.status = 'voided' THEN 1 ELSE 0 END), 0) AS voided_count,
    COALESCE(SUM(CASE WHEN s.status = 'voided' THEN s.total_clp ELSE 0 END), 0) AS voided_total
    FROM sales s WHERE ${filter.sql}`;
}

async function buildSalesReport(db, url, { fullSales = false } = {}) {
  const range = normalizeSalesRange(url);
  const selected = await selectedCashier(db, url.searchParams.get("vendedor"));
  const filter = filterForSales(range.from, range.to, selected.id);
  const requestedPage = normalizePage(url.searchParams.get("page"));
  const completedFilter = `${filter.sql} AND s.status = 'completed'`;
  const [aggregate, unitRow, daySeries, sellerRows, paymentRows, productRows, lowStock, listing, cashiers] = await Promise.all([
    db.prepare(saleAggregateSql(filter)).bind(...filter.values).first(),
    db.prepare(
      `SELECT COALESCE(SUM(i.quantity), 0) AS units
       FROM sale_items i JOIN sales s ON s.id = i.sale_id
       WHERE ${completedFilter}`,
    ).bind(...filter.values).first(),
    dailySales(db, range.from, range.days, selected.id),
    db.prepare(
      `SELECT COALESCE(NULLIF(TRIM(st.display_name), ''), st.username) AS name,
              COUNT(s.id) AS count, COALESCE(SUM(s.total_clp), 0) AS total
       FROM sales s JOIN staff st ON st.id = s.cashier_id
       WHERE ${completedFilter}
       GROUP BY st.id, st.display_name, st.username
       ORDER BY total DESC, st.username`,
    ).bind(...filter.values).all(),
    db.prepare(
      `SELECT p.medium, COUNT(p.id) AS count, COALESCE(SUM(p.amount_clp), 0) AS total
       FROM sale_payments p JOIN sales s ON s.id = p.sale_id
       WHERE ${completedFilter}
       GROUP BY p.medium ORDER BY total DESC`,
    ).bind(...filter.values).all(),
    db.prepare(
      `SELECT i.sku, i.product_name AS name, SUM(i.quantity) AS quantity,
              COALESCE(SUM(i.subtotal_clp), 0) AS total
       FROM sale_items i JOIN sales s ON s.id = i.sale_id
       WHERE ${completedFilter}
       GROUP BY i.sku, i.product_name
       ORDER BY quantity DESC, total DESC, name COLLATE NOCASE LIMIT ${MAX_INVENTORY_ROWS + 1}`,
    ).bind(...filter.values).all(),
    db.prepare(
      `SELECT p.sku, p.name, COALESCE(c.name, '') AS category,
              p.stock AS current_stock, p.minimum_stock,
              p.minimum_stock - p.stock AS shortage
       FROM products p LEFT JOIN categories c ON c.id = p.category_id
       WHERE p.active = 1 AND p.stock <= p.minimum_stock
       ORDER BY shortage DESC, p.name COLLATE NOCASE LIMIT ${MAX_INVENTORY_ROWS + 1}`,
    ).all(),
    salesListing(db, filter, requestedPage, fullSales),
    activeStaff(db),
  ]);
  if ((productRows.results?.length ?? 0) > MAX_INVENTORY_ROWS
      || (lowStock.results?.length ?? 0) > MAX_INVENTORY_ROWS) {
    throw Object.assign(new Error(`El reporte supera el límite de ${MAX_INVENTORY_ROWS} filas de productos.`), { status: 413 });
  }

  const completedCount = Number(aggregate?.completed_count ?? 0);
  const completedTotal = Number(aggregate?.completed_total ?? 0);
  // Devoluciones parciales del período (mejora 5). Se informan aparte: el total vendido no se modifica.
  let returnsRow = null;
  try {
    returnsRow = await db.prepare(
      `SELECT COUNT(r.id) AS count, COALESCE(SUM(r.total_clp), 0) AS total
       FROM sale_returns r JOIN sales s ON s.id = r.sale_id
       WHERE r.created_at >= ? AND r.created_at < ?${selected.id ? " AND s.cashier_id = ?" : ""}`,
    ).bind(santiagoMidnightUtc(range.from), santiagoMidnightUtc(nextLocalDate(range.to)), ...(selected.id ? [selected.id] : [])).first();
  } catch { /* base sin la migración 0012 todavía */ }
  return {
    desde: range.from,
    hasta: range.to,
    vendedor_id: selected.filter,
    vendedor_nombre: selected.id
      ? cashiers.find((cashier) => cashier.id === selected.id)?.name ?? ""
      : "Todos los vendedores",
    cashiers,
    page: listing.page,
    pages: listing.pageCount,
    sales_count: listing.totalRows,
    metrics: {
      completed_count: completedCount,
      completed_total: completedTotal,
      completed_subtotal: Number(aggregate?.completed_subtotal ?? 0),
      completed_discount: Number(aggregate?.completed_discount ?? 0),
      iva_total_recorded: Number(aggregate?.recorded_iva ?? 0),
      sales_missing_iva: Number(aggregate?.missing_iva_count ?? 0),
      average_ticket: completedCount ? Math.floor(completedTotal / completedCount + 0.5) : 0,
      units_sold: Number(unitRow?.units ?? 0),
      voided_count: Number(aggregate?.voided_count ?? 0),
      voided_total: Number(aggregate?.voided_total ?? 0),
      returns_count: Number(returnsRow?.count ?? 0),
      returns_total: Number(returnsRow?.total ?? 0),
      net_after_returns: completedTotal - Number(returnsRow?.total ?? 0),
    },
    per_day: daySeries,
    per_cashier: (sellerRows.results ?? []).map((row) => ({
      name: row.name,
      count: Number(row.count),
      total: Number(row.total),
    })),
    per_payment: (paymentRows.results ?? []).map((row) => ({
      medium: row.medium,
      name: PAYMENT_NAMES[row.medium] ?? row.medium,
      count: Number(row.count),
      total: Number(row.total),
    })),
    products: (productRows.results ?? []).map((row) => ({
      sku: row.sku,
      name: row.name,
      quantity: Number(row.quantity),
      subtotal: Number(row.total),
    })),
    top_products: (productRows.results ?? []).slice(0, 10).map((row) => ({
      sku: row.sku,
      name: row.name,
      quantity: Number(row.quantity),
      subtotal: Number(row.total),
    })),
    low_stock: lowStock.results ?? [],
    sales: listing.sales,
    page_size: PAGE_SIZE,
  };
}

async function inventoryData(db, url) {
  const stateParam = url.searchParams.get("estado") ?? "todos";
  const state = ["todos", "bajo", "agotado"].includes(stateParam) ? stateParam : "todos";
  const categoryParam = String(url.searchParams.get("categoria") ?? "").trim();
  let categoryId = null;
  if (categoryParam) {
    const category = await db.prepare("SELECT id FROM categories WHERE id = ?").bind(categoryParam).first();
    if (category) categoryId = category.id;
  }
  const conditions = ["p.active = 1"];
  const values = [];
  if (categoryId) {
    conditions.push("p.category_id = ?");
    values.push(categoryId);
  }
  if (state === "bajo") conditions.push("p.stock > 0 AND p.stock <= p.minimum_stock");
  if (state === "agotado") conditions.push("p.stock = 0");
  const [kpis, products, categories] = await Promise.all([
    db.prepare(
      `SELECT COUNT(*) AS active_skus,
              COALESCE(SUM(stock), 0) AS units,
              COALESCE(SUM(CASE WHEN cost_price_clp IS NOT NULL THEN stock * cost_price_clp ELSE 0 END), 0) AS known_cost_value,
              COALESCE(SUM(stock * price_clp), 0) AS sale_value,
              SUM(CASE WHEN cost_price_clp IS NULL THEN 1 ELSE 0 END) AS missing_cost_products,
              COALESCE(SUM(CASE WHEN cost_price_clp IS NULL THEN stock ELSE 0 END), 0) AS missing_cost_units,
              SUM(CASE WHEN stock > 0 AND stock <= minimum_stock THEN 1 ELSE 0 END) AS critical,
              SUM(CASE WHEN stock = 0 THEN 1 ELSE 0 END) AS out_of_stock
       FROM products WHERE active = 1`,
    ).first(),
    db.prepare(
      `SELECT p.id, p.sku, p.name, p.stock AS current_stock, p.minimum_stock,
              p.cost_price_clp, p.price_clp AS sale_price_clp,
              CASE WHEN p.cost_price_clp IS NULL THEN NULL ELSE p.stock * p.cost_price_clp END AS cost_value,
              p.stock * p.price_clp AS sale_value,
              COALESCE(c.name, '') AS category, COALESCE(b.name, '') AS brand
       FROM products p
       LEFT JOIN categories c ON c.id = p.category_id
       LEFT JOIN brands b ON b.id = p.brand_id
       WHERE ${conditions.join(" AND ")}
       ORDER BY p.name COLLATE NOCASE LIMIT ${MAX_INVENTORY_ROWS + 1}`,
    ).bind(...values).all(),
    db.prepare("SELECT id, name FROM categories WHERE active = 1 ORDER BY name COLLATE NOCASE").all(),
  ]);
  if ((products.results?.length ?? 0) > MAX_INVENTORY_ROWS) {
    throw Object.assign(new Error(`El reporte supera el límite de ${MAX_INVENTORY_ROWS} productos.`), { status: 413 });
  }
  return {
    category_id: categoryId ?? "",
    state,
    categories: categories.results ?? [],
    metrics: {
      active_skus: Number(kpis?.active_skus ?? 0),
      units: Number(kpis?.units ?? 0),
      known_cost_value: Number(kpis?.known_cost_value ?? 0),
      sale_value: Number(kpis?.sale_value ?? 0),
      missing_cost_products: Number(kpis?.missing_cost_products ?? 0),
      missing_cost_units: Number(kpis?.missing_cost_units ?? 0),
      critical: Number(kpis?.critical ?? 0),
      out_of_stock: Number(kpis?.out_of_stock ?? 0),
    },
    products: products.results ?? [],
    filtered_count: products.results?.length ?? 0,
  };
}

function csvCell(value) {
  let text = value == null ? "" : String(value);
  if (/^[\s]*[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

function csvResponse(rows, filename) {
  const body = `\uFEFF${rows.map((row) => row.map(csvCell).join(";")).join("\r\n")}\r\n`;
  return new Response(body, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${filename}"`,
      "cache-control": "no-store",
    },
  });
}

function fullSalesFilter(report, cashierId) {
  return filterForSales(report.desde, report.hasta, cashierId);
}

async function exportSalesRows(db, report, dataset, cashierId) {
  const filter = fullSalesFilter(report, cashierId);
  if (dataset === "sales") {
    return salesListing(db, filter, 1, true).then(({ sales }) => [
      ["ID", "Fecha", "Vendedor", "Estado", "Subtotal", "Descuento", "IVA", "Total", "Medios de pago"],
      ...sales.map((sale) => [
        sale.id, localDateTime(sale.created_at), sale.cashier, sale.state_label, sale.subtotal_clp,
        sale.discount_clp, sale.iva_clp, sale.total_clp, sale.payment_names.join(", "),
      ]),
    ]);
  }
  if (dataset === "details") {
    const { results } = await db.prepare(
      `SELECT i.sale_id, s.created_at, i.sku, i.product_name, i.quantity,
              i.unit_price_clp, i.subtotal_clp, s.status
       FROM sale_items i JOIN sales s ON s.id = i.sale_id
       WHERE ${filter.sql}
       ORDER BY s.created_at DESC, s.id DESC, i.product_name COLLATE NOCASE
       LIMIT ${MAX_EXPORT_ROWS + 1}`,
    ).bind(...filter.values).all();
    if ((results?.length ?? 0) > MAX_EXPORT_ROWS) {
      throw Object.assign(new Error(`El detalle supera el límite de ${MAX_EXPORT_ROWS} líneas; reduce el período.`), { status: 413 });
    }
    return [
      ["Venta", "Fecha", "SKU", "Producto", "Cantidad", "Precio unitario", "Subtotal", "Estado"],
      ...(results ?? []).map((row) => [
        row.sale_id, localDateTime(row.created_at), row.sku, row.product_name, row.quantity,
        row.unit_price_clp, row.subtotal_clp, row.status === "voided" ? "Anulada" : "Completada",
      ]),
    ];
  }
  if (dataset === "products") {
    const { results } = await db.prepare(
      `SELECT i.sku, i.product_name AS name, SUM(i.quantity) AS quantity,
              COALESCE(SUM(i.subtotal_clp), 0) AS subtotal
       FROM sale_items i JOIN sales s ON s.id = i.sale_id
       WHERE ${filter.sql} AND s.status = 'completed'
       GROUP BY i.sku, i.product_name
       ORDER BY quantity DESC, subtotal DESC, name COLLATE NOCASE LIMIT ${MAX_INVENTORY_ROWS + 1}`,
    ).bind(...filter.values).all();
    if ((results?.length ?? 0) > MAX_INVENTORY_ROWS) {
      throw Object.assign(new Error(`El listado supera el límite de ${MAX_INVENTORY_ROWS} productos.`), { status: 413 });
    }
    return [
      ["SKU", "Producto", "Cantidad vendida", "Subtotal"],
      ...(results ?? []).map((row) => [row.sku, row.name, row.quantity, row.subtotal]),
    ];
  }
  return null;
}

function summaryCsv(report) {
  const rows = [
    ["Indicadores"],
    ["Indicador", "Valor"],
    ["Ventas completadas", report.metrics.completed_count],
    ["Total vendido", report.metrics.completed_total],
    ["Ticket promedio", report.metrics.average_ticket],
    ["Unidades vendidas", report.metrics.units_sold],
    ["Subtotal vendido", report.metrics.completed_subtotal],
    ["Descuentos", report.metrics.completed_discount],
    ["IVA registrado", report.metrics.iva_total_recorded],
    ["Ventas completadas sin IVA registrado", report.metrics.sales_missing_iva],
    ["Ventas anuladas", report.metrics.voided_count],
    ["Monto anulado", report.metrics.voided_total],
    [],
    ["Ventas por día"],
    ["Fecha", "Ventas", "Total"],
    ...report.per_day.map((row) => [localDayLabel(row.date), row.count, row.total]),
    [],
    ["Ventas por vendedor"],
    ["Vendedor", "Ventas", "Total"],
    ...report.per_cashier.map((row) => [row.name, row.count, row.total]),
    [],
    ["Medios de pago"],
    ["Medio", "Pagos", "Total"],
    ...report.per_payment.map((row) => [row.name, row.count, row.total]),
    [],
    ["Top productos"],
    ["SKU", "Producto", "Cantidad", "Subtotal"],
    ...report.top_products.map((row) => [row.sku, row.name, row.quantity, row.subtotal]),
    [],
    ["Stock bajo"],
    ["SKU", "Producto", "Categoría", "Stock actual", "Stock mínimo", "Faltante"],
    ...report.low_stock.map((row) => [
      row.sku, row.name, row.category, row.current_stock, row.minimum_stock, row.shortage,
    ]),
  ];
  return rows;
}

function inventoryCsv(report) {
  return [
    ["SKU", "Producto", "Categoria", "Marca", "Stock actual", "Stock minimo", "Precio costo", "Precio venta", "Valor costo", "Valor venta"],
    ...report.products.map((product) => [
      product.sku,
      product.name,
      product.category,
      product.brand,
      product.current_stock,
      product.minimum_stock,
      product.cost_price_clp,
      product.sale_price_clp,
      product.cost_value,
      product.sale_value,
    ]),
    [],
    ["TOTAL", "", "", "", report.metrics.units, "", "", "", report.metrics.known_cost_value, report.metrics.sale_value],
    ["Productos con costo sin verificar", report.metrics.missing_cost_products],
    ["Unidades sin costo verificado", report.metrics.missing_cost_units],
  ];
}

function htmlEscape(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

function clp(value) {
  return new Intl.NumberFormat("es-CL", { maximumFractionDigits: 0 }).format(Number(value ?? 0));
}

function localDateTime(value) {
  const parts = Object.fromEntries(
    santiagoTimeFormatter.formatToParts(new Date(value)).map(({ type, value: part }) => [type, part]),
  );
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}`;
}

function localDayLabel(value) {
  const [year, month, day] = value.split("-");
  return `${day}/${month}/${year}`;
}

function printTable(title, headers, rows) {
  const head = headers.map((cell) => `<th>${htmlEscape(cell)}</th>`).join("");
  const body = rows.length
    ? rows.map((row) => `<tr>${row.map((cell) => `<td>${htmlEscape(cell)}</td>`).join("")}</tr>`).join("")
    : `<tr><td colspan="${headers.length}">Sin registros</td></tr>`;
  return `<section><h2>${htmlEscape(title)}</h2><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></section>`;
}

function salesPrintHtml(report, allSales, details) {
  const m = report.metrics;
  const generatedAt = localDateTime(new Date().toISOString());
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Reporte de ventas</title>
    <style>
      @page{size:landscape;margin:12mm}body{font:12px Arial,sans-serif;color:#20302b}
      h1{color:#183c35}h2{font-size:15px;margin:18px 0 7px;color:#183c35}
      p{margin:4px 0}table{border-collapse:collapse;width:100%;margin-bottom:12px}
      th,td{border:1px solid #dce5df;padding:4px;text-align:left;vertical-align:top}
      th{background:#e6f0eb}section{break-inside:avoid}
      @media print{button{display:none}}
    </style></head><body>
    <h1>Reporte de ventas · Librería Punto Aparte</h1>
    <p>Período: ${htmlEscape(localDayLabel(report.desde))} al ${htmlEscape(localDayLabel(report.hasta))} · Vendedor: ${htmlEscape(report.vendedor_nombre)} · Generado: ${htmlEscape(generatedAt)}</p>
    ${printTable("Indicadores", ["Indicador", "Valor"], [
      ["Ventas completadas", m.completed_count], ["Total vendido", `$${clp(m.completed_total)}`],
      ["Ticket promedio", `$${clp(m.average_ticket)}`], ["Unidades vendidas", m.units_sold],
      ["Subtotal vendido", `$${clp(m.completed_subtotal)}`], ["Descuentos", `$${clp(m.completed_discount)}`],
      ["IVA registrado", `$${clp(m.iva_total_recorded)}`],
      ["Ventas sin IVA registrado", m.sales_missing_iva],
      ["Ventas anuladas", m.voided_count], ["Monto anulado", `$${clp(m.voided_total)}`],
    ])}
    ${printTable("Ventas por día", ["Fecha", "Ventas", "Total"], report.per_day.map((row) => [localDayLabel(row.date), row.count, `$${clp(row.total)}`]))}
    ${printTable("Ventas por vendedor", ["Vendedor", "Ventas", "Total"], report.per_cashier.map((row) => [row.name, row.count, `$${clp(row.total)}`]))}
    ${printTable("Medios de pago", ["Medio", "Pagos", "Total"], report.per_payment.map((row) => [row.name, row.count, `$${clp(row.total)}`]))}
    ${printTable("Top productos", ["SKU", "Producto", "Cantidad", "Subtotal"], report.top_products.map((row) => [row.sku, row.name, row.quantity, `$${clp(row.subtotal)}`]))}
    ${printTable("Productos con stock bajo", ["SKU", "Producto", "Categoría", "Actual", "Mínimo", "Faltante"], report.low_stock.map((row) => [row.sku, row.name, row.category, row.current_stock, row.minimum_stock, row.shortage]))}
    ${printTable("Ventas del período", ["ID", "Fecha", "Vendedor", "Estado", "Subtotal", "Descuento", "IVA", "Total"], allSales.map((sale) => [
      sale.id, localDateTime(sale.created_at), sale.cashier, sale.state_label,
      `$${clp(sale.subtotal_clp)}`, `$${clp(sale.discount_clp)}`,
      sale.iva_clp == null ? "No registrado" : `$${clp(sale.iva_clp)}`, `$${clp(sale.total_clp)}`,
    ]))}
    ${printTable("Detalle de líneas", ["Venta", "Fecha", "SKU", "Producto", "Cantidad", "Precio", "Subtotal", "Estado"], details.map((row) => [
      row.sale_id, localDateTime(row.created_at), row.sku, row.product_name, row.quantity,
      `$${clp(row.unit_price_clp)}`, `$${clp(row.subtotal_clp)}`,
      row.status === "voided" ? "Anulada" : "Completada",
    ]))}
    <script>addEventListener("load",()=>setTimeout(()=>print(),200))</script>
    </body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'",
      "x-content-type-options": "nosniff",
    },
  });
}

async function salesDetailsForExport(db, report, cashierId) {
  const filter = fullSalesFilter(report, cashierId);
  const { results } = await db.prepare(
    `SELECT i.sale_id, s.created_at, i.sku, i.product_name, i.quantity,
            i.unit_price_clp, i.subtotal_clp, s.status
     FROM sale_items i JOIN sales s ON s.id = i.sale_id
     WHERE ${filter.sql}
     ORDER BY s.created_at DESC, s.id DESC, i.product_name COLLATE NOCASE
     LIMIT ${MAX_EXPORT_ROWS + 1}`,
  ).bind(...filter.values).all();
  if ((results?.length ?? 0) > MAX_EXPORT_ROWS) {
    throw Object.assign(new Error(`El detalle supera el límite de ${MAX_EXPORT_ROWS} líneas; reduce el período.`), { status: 413 });
  }
  return results ?? [];
}

async function closeCash(request, env, actor) {
  let body;
  try { body = await request.json(); } catch { return fail(400, "El cuerpo JSON no es válido."); }
  const today = santiagoDateKey();
  const day = isDate(body?.dia) ? body.dia : today;
  const start = santiagoMidnightUtc(day);
  const end = santiagoMidnightUtc(nextLocalDate(day));
  const filter = { sql: "s.created_at >= ? AND s.created_at < ?", values: [start, end] };
  const completedFilter = `${filter.sql} AND s.status = 'completed'`;
  const [aggregate, unitRow, payments, cashiers] = await Promise.all([
    env.DB.prepare(saleAggregateSql(filter)).bind(...filter.values).first(),
    env.DB.prepare(
      `SELECT COALESCE(SUM(i.quantity), 0) AS units
       FROM sale_items i JOIN sales s ON s.id = i.sale_id WHERE ${completedFilter}`,
    ).bind(...filter.values).first(),
    env.DB.prepare(
      `SELECT p.medium, COUNT(p.id) AS count, COALESCE(SUM(p.amount_clp), 0) AS total
       FROM sale_payments p JOIN sales s ON s.id = p.sale_id
       WHERE ${completedFilter}
       GROUP BY p.medium ORDER BY total DESC`,
    ).bind(...filter.values).all(),
    env.DB.prepare(
      `SELECT COALESCE(NULLIF(TRIM(st.display_name), ''), st.username) AS name,
              COUNT(s.id) AS count, COALESCE(SUM(s.total_clp), 0) AS total
       FROM sales s JOIN staff st ON st.id = s.cashier_id
       WHERE ${completedFilter}
       GROUP BY st.id, st.display_name, st.username
       ORDER BY total DESC, st.username`,
    ).bind(...filter.values).all(),
  ]);
  const completedCount = Number(aggregate?.completed_count ?? 0);
  const completedTotal = Number(aggregate?.completed_total ?? 0);
  const closure = {
    dia: day,
    cantidad_ventas: completedCount,
    total_vendido: completedTotal,
    ticket_promedio: completedCount ? Math.floor(completedTotal / completedCount + 0.5) : 0,
    unidades_vendidas: Number(unitRow?.units ?? 0),
    cantidad_anuladas: Number(aggregate?.voided_count ?? 0),
    total_anulado: Number(aggregate?.voided_total ?? 0),
    iva_total_registrado: Number(aggregate?.recorded_iva ?? 0),
    ventas_sin_iva_registrado: Number(aggregate?.missing_iva_count ?? 0),
    por_medio: (payments.results ?? []).map((row) => ({
      nombre: PAYMENT_NAMES[row.medium] ?? row.medium,
      cantidad: Number(row.count),
      total: Number(row.total),
    })),
    por_vendedor: (cashiers.results ?? []).map((row) => ({
      nombre: row.name,
      cantidad: Number(row.count),
      total: Number(row.total),
    })),
  };
  // Apertura, devoluciones y arqueo (mejora 3): el cierre muestra el efectivo esperado y, si se ingresó, el contado.
  let cash;
  try {
    cash = body?.efectivo_contado != null && body.efectivo_contado !== ""
      ? await recordCashCount(env.DB, request, actor, day, body.efectivo_contado)
      : await cashSummary(env.DB, day);
  } catch (error) {
    return fail(error.status || 400, error.message);
  }
  closure.caja = cash;
  const auditRecorded = await recordAudit(env.DB, request, actor, "cierre_caja", day, {
    dia: day,
    cantidad_ventas: closure.cantidad_ventas,
    total_vendido: closure.total_vendido,
    cantidad_anuladas: closure.cantidad_anuladas,
    total_anulado: closure.total_anulado,
    por_medio: closure.por_medio.map((row) => ({
      medio: row.nombre, cantidad: row.cantidad, total: row.total,
    })),
    por_vendedor: closure.por_vendedor.map((row) => ({
      vendedor: row.nombre, cantidad: row.cantidad, total: row.total,
    })),
    fondo_inicial: cash.fondo_inicial,
    devoluciones: cash.total_devoluciones,
    efectivo_esperado: cash.efectivo_esperado,
    efectivo_contado: cash.efectivo_contado ?? null,
    diferencia: cash.diferencia ?? null,
  });
  return json({ ...closure, auditoria_registrada: auditRecorded });
}

async function exportInventory(db, url) {
  const report = await inventoryData(db, url);
  const suffix = report.category_id ? `_${report.category_id.replace(/[^A-Za-z0-9_-]/g, "")}` : "";
  return csvResponse(inventoryCsv(report), `reporte_inventario${suffix}.csv`);
}

async function exportSales(db, url, dataset) {
  if (!["summary", "sales", "details", "products"].includes(dataset)) {
    return fail(400, "Selecciona un conjunto válido para exportar.");
  }
  const report = await buildSalesReport(db, url);
  const filenameBase = `reporte_ventas_${report.desde.replaceAll("-", "")}_${report.hasta.replaceAll("-", "")}`;
  if (dataset === "summary") return csvResponse(summaryCsv(report), `${filenameBase}_resumen.csv`);
  const rows = await exportSalesRows(db, report, dataset, report.vendedor_id);
  return csvResponse(rows, `${filenameBase}_${dataset}.csv`);
}

function binaryResponse(bytes, filename, contentType) {
  return new Response(bytes, {
    headers: {
      "content-type": contentType,
      "content-disposition": `attachment; filename="${filename}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

// Igual que construir_excel / construir_pdf de la referencia: resumen + ventas + detalle + productos.
async function exportSalesFile(db, url, format) {
  const report = await buildSalesReport(db, url, { fullSales: true });
  const filenameBase = `reporte_ventas_${report.desde.replaceAll("-", "")}_${report.hasta.replaceAll("-", "")}`;
  const [salesRows, detailRows, productRows] = await Promise.all([
    exportSalesRows(db, report, "sales", report.vendedor_id),
    exportSalesRows(db, report, "details", report.vendedor_id),
    exportSalesRows(db, report, "products", report.vendedor_id),
  ]);
  const subtitle = `Período: ${localDayLabel(report.desde)} al ${localDayLabel(report.hasta)} · Vendedor: ${report.vendedor_nombre} · Generado: ${localDateTime(new Date().toISOString())}`;
  if (format === "xlsx") {
    const summary = [["Reporte de ventas - Librería Punto Aparte"], [subtitle], [], ...summaryCsv(report)];
    const headerRows = [0];
    summary.forEach((row, index) => { if (index > 2 && row.length === 1) headerRows.push(index); });
    return binaryResponse(buildXlsx([
      { name: "Resumen", rows: summary, headerRows },
      { name: "Ventas", rows: salesRows },
      { name: "Detalle", rows: detailRows },
      { name: "Productos", rows: productRows },
    ]), `${filenameBase}.xlsx`, XLSX_TYPE);
  }
  const m = report.metrics;
  const money = (value) => `$${clp(value)}`;
  return binaryResponse(buildPdf({
    title: "Reporte de ventas · Librería Punto Aparte",
    subtitle,
    sections: [
      { title: "Indicadores", headers: ["Indicador", "Valor"], numeric: [1], rows: [
        ["Ventas completadas", m.completed_count], ["Total vendido", money(m.completed_total)],
        ["Ticket promedio", money(m.average_ticket)], ["Unidades vendidas", m.units_sold],
        ["Subtotal vendido", money(m.completed_subtotal)], ["Descuentos", money(m.completed_discount)],
        ["IVA registrado", money(m.iva_total_recorded)], ["Ventas sin IVA registrado", m.sales_missing_iva],
        ["Ventas anuladas", m.voided_count], ["Monto anulado", money(m.voided_total)],
      ] },
      { title: "Ventas por día", headers: ["Fecha", "Ventas", "Total"], numeric: [1, 2], rows: report.per_day.map((row) => [localDayLabel(row.date), row.count, money(row.total)]) },
      { title: "Ventas por vendedor", headers: ["Vendedor", "Ventas", "Total"], numeric: [1, 2], rows: report.per_cashier.map((row) => [row.name, row.count, money(row.total)]) },
      { title: "Medios de pago", headers: ["Medio", "Pagos", "Total"], numeric: [1, 2], rows: report.per_payment.map((row) => [row.name, row.count, money(row.total)]) },
      { title: "Top productos", headers: ["SKU", "Producto", "Cantidad", "Subtotal"], numeric: [2, 3], rows: report.top_products.map((row) => [row.sku, row.name, row.quantity, money(row.subtotal)]) },
      { title: "Productos con stock bajo", headers: ["SKU", "Producto", "Categoría", "Actual", "Mínimo", "Faltante"], numeric: [3, 4, 5], rows: report.low_stock.map((row) => [row.sku, row.name, row.category, row.current_stock, row.minimum_stock, row.shortage]) },
      { title: "Ventas del período", headers: salesRows[0], numeric: [4, 5, 6, 7], rows: salesRows.slice(1).map((row) => row.map((value, i) => (i >= 4 && i <= 7 ? money(value) : value))) },
    ],
  }), `${filenameBase}.pdf`, "application/pdf");
}

async function exportInventoryFile(db, url, format) {
  const report = await inventoryData(db, url);
  const suffix = report.category_id ? `_${report.category_id.replace(/[^A-Za-z0-9_-]/g, "")}` : "";
  const rows = inventoryCsv(report);
  if (format === "xlsx") {
    return binaryResponse(buildXlsx([{ name: "Inventario", rows, headerRows: [0, rows.length - 3] }]), `reporte_inventario${suffix}.xlsx`, XLSX_TYPE);
  }
  const money = (value) => (value == null || value === "" ? "" : `$${clp(value)}`);
  return binaryResponse(buildPdf({
    title: "Reporte de inventario · Librería Punto Aparte",
    subtitle: `Generado: ${localDateTime(new Date().toISOString())} · ${report.filtered_count} producto(s) · Estado: ${report.state}`,
    sections: [
      { title: "Indicadores", headers: ["Indicador", "Valor"], numeric: [1], rows: [
        ["Productos activos", report.metrics.active_skus], ["Unidades", report.metrics.units],
        ["Valor a costo (conocido)", money(report.metrics.known_cost_value)], ["Valor a precio de venta", money(report.metrics.sale_value)],
        ["Bajo el mínimo", report.metrics.critical], ["Agotados", report.metrics.out_of_stock],
        ["Productos sin costo verificado", report.metrics.missing_cost_products],
      ] },
      { title: "Productos", headers: ["SKU", "Producto", "Categoría", "Marca", "Stock", "Mínimo", "Costo", "Precio", "Valor costo", "Valor venta"], numeric: [4, 5, 6, 7, 8, 9],
        rows: report.products.map((p) => [p.sku, p.name, p.category, p.brand, p.current_stock, p.minimum_stock, money(p.cost_price_clp), money(p.sale_price_clp), money(p.cost_value), money(p.sale_value)]) },
    ],
  }), `reporte_inventario${suffix}.pdf`, "application/pdf");
}

async function printSales(db, url) {
  const report = await buildSalesReport(db, url, { fullSales: true });
  const allSales = report.sales;
  const details = await salesDetailsForExport(db, report, report.vendedor_id);
  return salesPrintHtml(report, allSales, details);
}

export async function handleReportsRoute(request, env, actor) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const route = path.startsWith("/api/reports/");
  if (!route) return null;
  if (actor.role !== "admin") return fail(403, "Solo administración puede consultar reportes y cierres de caja.");
  try {
    if (path === "/api/reports/sales" && method === "GET") {
      return json(await buildSalesReport(env.DB, url));
    }
    if (path === "/api/reports/sales/export.csv" && method === "GET") {
      return exportSales(env.DB, url, url.searchParams.get("conjunto") ?? "summary");
    }
    const salesFile = path.match(/^\/api\/reports\/sales\/export\.(xlsx|pdf)$/);
    if (salesFile && method === "GET") return await exportSalesFile(env.DB, url, salesFile[1]);
    const inventoryFile = path.match(/^\/api\/reports\/inventory\/export\.(xlsx|pdf)$/);
    if (inventoryFile && method === "GET") return await exportInventoryFile(env.DB, url, inventoryFile[1]);
    if (path === "/api/reports/sales/print" && method === "GET") {
      return printSales(env.DB, url);
    }
    if (path === "/api/reports/inventory" && method === "GET") {
      return json(await inventoryData(env.DB, url));
    }
    if (path === "/api/reports/inventory/export.csv" && method === "GET") {
      return exportInventory(env.DB, url);
    }
    if (path === "/api/reports/close" && method === "POST") {
      return closeCash(request, env, actor);
    }
    return fail(405, "Método o ruta de reportes no implementada.");
  } catch (error) {
    return fail(error.status || 500, error.status ? error.message : "No se pudo generar el reporte.");
  }
}

export const __reportsTest = {
  isDate,
  normalizeSalesRange,
  csvCell,
  summaryCsv,
  inventoryCsv,
};
