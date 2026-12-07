// Exportación a Excel (.xlsx) y PDF sin servicios externos ni dependencias nuevas.
// XLSX: OOXML mínimo comprimido con fflate (ya era dependencia del POS). PDF: texto en Helvetica (fuente estándar de PDF).
import { zipSync, strToU8 } from "fflate";

const XML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
const xml = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => XML_ESCAPES[c]).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");

function columnName(index) {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

function sheetXml(rows, headerRows) {
  const widths = [];
  for (const row of rows) row.forEach((cell, i) => { widths[i] = Math.min(60, Math.max(widths[i] ?? 8, String(cell ?? "").length + 2)); });
  const cols = widths.length ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("")}</cols>` : "";
  const body = rows.map((row, r) => {
    const style = headerRows.has(r) ? ' s="1"' : "";
    const cells = row.map((cell, c) => {
      const ref = `${columnName(c)}${r + 1}`;
      if (typeof cell === "number" && Number.isFinite(cell)) return `<c r="${ref}"${style}><v>${cell}</v></c>`;
      if (cell == null || cell === "") return "";
      return `<c r="${ref}" t="inlineStr"${style}><is><t xml:space="preserve">${xml(cell)}</t></is></c>`;
    }).join("");
    return `<row r="${r + 1}">${cells}</row>`;
  }).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${cols}<sheetData>${body}</sheetData></worksheet>`;
}

// sheets: [{ name, rows: [[...]], headerRows: [índices de filas en negrita] }]
export function buildXlsx(sheets) {
  const names = sheets.map((sheet, i) => (String(sheet.name).replace(/[\\/?*[\]:]/g, " ").slice(0, 31) || `Hoja${i + 1}`));
  const files = {
    "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${names.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`),
    "_rels/.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    "xl/workbook.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((name, i) => `<sheet name="${xml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${names.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`),
    "xl/styles.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FF0B3A75"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf fontId="0"/><xf fontId="1" applyFont="1"/></cellXfs></styleSheet>`),
  };
  sheets.forEach((sheet, i) => { files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(sheetXml(sheet.rows, new Set(sheet.headerRows ?? [0]))); });
  return zipSync(files, { level: 1 });
}

// ---------------- PDF ----------------
const PAGE_W = 842; // A4 horizontal
const PAGE_H = 595;
const MARGIN = 34;
const FONT_SIZE = 8;
const ROW_H = 13;

function latin1(text) {
  // Fuente estándar con WinAnsiEncoding: cubre español (á, é, ñ, ¿, ¡). Lo que no cabe se reemplaza por «?».
  return [...String(text ?? "")].map((ch) => { const code = ch.charCodeAt(0); return code < 256 ? ch : "?"; }).join("");
}
const pdfString = (text) => `(${latin1(text).replace(/[\\()]/g, (c) => `\\${c}`).replace(/[\r\n\t]+/g, " ")})`;
const approxWidth = (text, size) => latin1(text).length * size * 0.5;

function fit(text, width, size) {
  const value = latin1(text);
  if (approxWidth(value, size) <= width) return value;
  const max = Math.max(1, Math.floor(width / (size * 0.5)) - 1);
  return `${value.slice(0, max)}…`.replace("…", "...").slice(0, max + 1);
}

// doc: { title, subtitle, sections: [{ title, headers, rows, numeric: [índices alineados a la derecha] }] }
export function buildPdf(doc) {
  const pages = [];
  let ops = [];
  let y = 0;
  const newPage = () => { ops = []; pages.push(ops); y = PAGE_H - MARGIN; };
  const text = (x, yy, value, { bold = false, size = FONT_SIZE, color = "0 0 0" } = {}) => {
    ops.push(`BT /${bold ? "F2" : "F1"} ${size} Tf ${color} rg ${x.toFixed(1)} ${yy.toFixed(1)} Td ${pdfString(value)} Tj ET`);
  };
  newPage();
  text(MARGIN, y - 14, doc.title, { bold: true, size: 16, color: "0.043 0.227 0.459" });
  y -= 30;
  if (doc.subtitle) { text(MARGIN, y, doc.subtitle, { size: 9, color: "0.39 0.45 0.55" }); y -= 18; }
  const usable = PAGE_W - MARGIN * 2;
  for (const section of doc.sections) {
    const headers = section.headers;
    const lengths = headers.map((h, i) => Math.min(40, Math.max(String(h).length, ...section.rows.slice(0, 300).map((r) => String(r[i] ?? "").length), 4)));
    const total = lengths.reduce((a, b) => a + b, 0);
    const widths = lengths.map((l) => (usable * l) / total);
    const numeric = new Set(section.numeric ?? []);
    const drawHeader = () => {
      ops.push(`0.906 0.933 0.973 rg ${MARGIN} ${(y - 4).toFixed(1)} ${usable} ${ROW_H} re f`);
      let x = MARGIN;
      headers.forEach((h, i) => {
        const label = fit(h, widths[i] - 6, FONT_SIZE);
        const tx = numeric.has(i) ? x + widths[i] - 3 - approxWidth(label, FONT_SIZE) : x + 3;
        text(tx, y, label, { bold: true, color: "0.043 0.227 0.459" });
        x += widths[i];
      });
      y -= ROW_H;
    };
    if (y < MARGIN + ROW_H * 4) newPage();
    text(MARGIN, y, section.title, { bold: true, size: 11, color: "0.118 0.161 0.231" });
    y -= 16;
    drawHeader();
    const rows = section.rows.length ? section.rows : [["Sin registros"]];
    for (const row of rows) {
      if (y < MARGIN + ROW_H) { newPage(); drawHeader(); }
      let x = MARGIN;
      headers.forEach((_, i) => {
        const value = fit(row[i] ?? "", widths[i] - 6, FONT_SIZE);
        const tx = numeric.has(i) ? x + widths[i] - 3 - approxWidth(value, FONT_SIZE) : x + 3;
        text(tx, y, value);
        x += widths[i];
      });
      ops.push(`0.886 0.910 0.941 RG 0.4 w ${MARGIN} ${(y - 4).toFixed(1)} m ${MARGIN + usable} ${(y - 4).toFixed(1)} l S`);
      y -= ROW_H;
    }
    y -= 12;
  }
  pages.forEach((pageOps, i) => {
    pageOps.push(`BT /F1 7 Tf 0.39 0.45 0.55 rg ${MARGIN} 18 Td ${pdfString(`Librería Punto Aparte · Página ${i + 1} de ${pages.length}`)} Tj ET`);
  });

  // Ensamblado: 1 catálogo, 2 páginas, 3-4 fuentes, luego (página, contenido) por cada hoja.
  const objects = [];
  const pageIds = pages.map((_, i) => 5 + i * 2);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objects[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
  pages.forEach((pageOps, i) => {
    const content = pageOps.join("\n");
    objects[5 + i * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + i * 2} 0 R >>`;
    objects[6 + i * 2] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
  });
  let out = "%PDF-1.4\n%âãÏÓ\n";
  const offsets = [];
  for (let id = 1; id < objects.length; id += 1) {
    offsets[id] = out.length;
    out += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.slice(1).map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  // Cada carácter ya es Latin-1: se escribe 1 byte por carácter para que los offsets coincidan.
  const bytes = new Uint8Array(out.length);
  for (let i = 0; i < out.length; i += 1) bytes[i] = out.charCodeAt(i) & 0xff;
  return bytes;
}
