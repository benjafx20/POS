// Boleta / factura: traducción de apps/ventas/validacion.py del POS de referencia.
// Solo valida y normaliza datos para REGISTRARLOS; no emite documentos tributarios ante el SII.
export const MAX_RUT = 12;
export const MAX_BUSINESS_NAME = 200;
export const MAX_ACTIVITY = 150;
export const MAX_ADDRESS = 250;

// Módulo 11: serie 2-3-4-5-6-7 de derecha a izquierda; 11 → "0", 10 → "K".
export function rutVerifierDigit(body) {
  let sum = 0;
  let factor = 2;
  for (const digit of [...String(body)].reverse()) {
    sum += Number(digit) * factor;
    factor = factor === 7 ? 2 : factor + 1;
  }
  const rest = 11 - (sum % 11);
  if (rest === 11) return "0";
  if (rest === 10) return "K";
  return String(rest);
}

// Acepta 12345678-5, 12.345.678-5 o 123456785. Devuelve "12345678-5" o null si no es válido.
export function normalizeRut(rut) {
  const clean = String(rut ?? "").trim().toUpperCase().replaceAll(".", "").replaceAll(" ", "");
  let body;
  let dv;
  if (clean.includes("-")) {
    const index = clean.lastIndexOf("-");
    body = clean.slice(0, index);
    dv = clean.slice(index + 1);
  } else {
    if (clean.length < 2) return null;
    body = clean.slice(0, -1);
    dv = clean.slice(-1);
  }
  body = body.trim().replace(/^0+/, "");
  dv = dv.trim();
  if (!/^\d{7,8}$/.test(body)) return null;
  if (!/^[0-9K]$/.test(dv)) return null;
  if (rutVerifierDigit(body) !== dv) return null;
  return `${body}-${dv}`;
}

export function normalizeDocument(data) {
  const input = data && typeof data === "object" && !Array.isArray(data) ? data : {};
  const type = input.tipo_documento || "boleta";
  if (!["boleta", "factura"].includes(type)) throw Object.assign(new Error("Tipo de documento inválido."), { status: 400 });
  if (type === "boleta") {
    return { document_type: "boleta", receiver_rut: "", receiver_business_name: "", receiver_activity: "", receiver_address: "" };
  }
  const rut = normalizeRut(input.rut_receptor);
  if (!rut) throw Object.assign(new Error("El RUT del receptor es inválido."), { status: 400 });
  const businessName = String(input.razon_social ?? "").trim();
  const activity = String(input.giro ?? "").trim();
  const address = String(input.direccion_receptor ?? "").trim();
  const missing = [["razón social", businessName], ["giro", activity], ["dirección", address]].filter(([, value]) => !value).map(([name]) => name);
  if (missing.length) throw Object.assign(new Error(`Para facturar debes indicar ${missing.join(", ")}.`), { status: 400 });
  return {
    document_type: "factura",
    receiver_rut: rut.slice(0, MAX_RUT),
    receiver_business_name: businessName.slice(0, MAX_BUSINESS_NAME),
    receiver_activity: activity.slice(0, MAX_ACTIVITY),
    receiver_address: address.slice(0, MAX_ADDRESS),
  };
}
