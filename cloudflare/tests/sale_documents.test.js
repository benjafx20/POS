import test from "node:test";
import assert from "node:assert/strict";
import { normalizeDocument, normalizeRut, rutVerifierDigit } from "../src/documents.js";
import { crearBaseConMigraciones } from "./helpers/sqlite_d1.js";

test("RUT módulo 11 igual que validacion.py de la referencia", () => {
  assert.equal(rutVerifierDigit("12345678"), "5");
  assert.equal(normalizeRut("12.345.678-5"), "12345678-5");
  assert.equal(normalizeRut("123456785"), "12345678-5");
  assert.equal(normalizeRut(" 12345678-5 "), "12345678-5");
  assert.equal(normalizeRut("12.345.678-4"), null);
  assert.equal(normalizeRut("1-9"), null);
  const body = "10000013";
  assert.equal(normalizeRut(`${body}-${rutVerifierDigit(body)}`), `${body}-${rutVerifierDigit(body)}`);
  const withK = Array.from({ length: 2000 }, (_, i) => String(10000000 + i)).find((b) => rutVerifierDigit(b) === "K");
  assert.equal(normalizeRut(`${withK}-k`), `${withK}-K`);
});

test("boleta por defecto y factura exige RUT válido, razón social, giro y dirección", () => {
  assert.deepEqual(normalizeDocument(undefined).document_type, "boleta");
  assert.equal(normalizeDocument({ tipo_documento: "boleta", rut_receptor: "x" }).receiver_rut, "");
  assert.throws(() => normalizeDocument({ tipo_documento: "otro" }), /Tipo de documento/);
  assert.throws(() => normalizeDocument({ tipo_documento: "factura", rut_receptor: "1-1" }), /RUT/);
  assert.throws(() => normalizeDocument({ tipo_documento: "factura", rut_receptor: "12345678-5", razon_social: "X" }), /giro, dirección/);
  assert.deepEqual(normalizeDocument({ tipo_documento: "factura", rut_receptor: "12.345.678-5", razon_social: " Colegio SpA ", giro: "Educación", direccion_receptor: "Calle 1" }), {
    document_type: "factura", receiver_rut: "12345678-5", receiver_business_name: "Colegio SpA", receiver_activity: "Educación", receiver_address: "Calle 1",
  });
});

test("la base rechaza una factura incompleta y acepta ventas antiguas como boleta", () => {
  const db = crearBaseConMigraciones();
  db.exec("INSERT INTO staff (id, username, display_name, role, password_salt, password_hash) VALUES ('s','u','U','cashier','x','x')");
  db.exec("INSERT INTO sales (cashier_id, request_key, creation_token, expected_lines) VALUES ('s','r1','c1',1)");
  assert.equal(db.prepare("SELECT document_type FROM sales WHERE request_key = 'r1'").get().document_type, "boleta");
  assert.throws(() => db.exec("INSERT INTO sales (cashier_id, request_key, creation_token, expected_lines, document_type, receiver_rut) VALUES ('s','r2','c2',1,'factura','12345678-5')"), /invalid_sale_document/);
  db.exec("INSERT INTO sales (cashier_id, request_key, creation_token, expected_lines, document_type, receiver_rut, receiver_business_name, receiver_activity, receiver_address) VALUES ('s','r3','c3',1,'factura','12345678-5','A','B','C')");
});
