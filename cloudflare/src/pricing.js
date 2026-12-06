const CLP_MAX_PAYMENT = 999_999_999;

function roundHalfUp(numerator, denominator) {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  return quotient + (remainder * 2n >= denominator ? 1n : 0n);
}

function roundHalfEven(numerator, denominator) {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder * 2n > denominator) return quotient + 1n;
  if (remainder * 2n < denominator) return quotient;
  return quotient % 2n === 0n ? quotient : quotient + 1n;
}

function decimalRatio(value, label, max, maxDecimals = 2) {
  if (typeof value === "boolean" || value == null) throw new Error(`${label} no válido.`);
  const source = String(value).trim().replace(",", ".");
  const match = source.match(/^(\d*)(?:\.(\d*))?$/);
  if (!match || (!match[1] && !match[2]) || (match[2]?.length ?? 0) > maxDecimals) {
    throw new Error(`${label} no válido.`);
  }
  const fraction = match[2] ?? "";
  const denominator = 10n ** BigInt(fraction.length);
  const numerator = BigInt(`${match[1] || "0"}${fraction}` || "0");
  if (numerator > BigInt(max) * denominator) throw new Error(`${label} fuera de rango.`);
  return { numerator, denominator };
}

function clpAmount(value, label = "El descuento") {
  const { numerator, denominator } = decimalRatio(value, label, Number.MAX_SAFE_INTEGER, 12);
  return Number(roundHalfUp(numerator, denominator));
}

function percentage(value, label = "El porcentaje") {
  return decimalRatio(value, label, 100, 12);
}

function rateFromBasisPoints(basisPoints) {
  return { numerator: BigInt(basisPoints), denominator: 100n };
}

function checkedSafeNumber(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} supera el límite permitido.`);
  return value;
}

function allocateProportionally(amount, lines, baseTotal) {
  if (!amount || !baseTotal) return lines.map(() => 0);
  const total = BigInt(baseTotal);
  const allocations = lines.map((line, index) => {
    const product = BigInt(line.subtotal_clp) * BigInt(amount);
    return {
      index,
      floor: product / total,
      remainder: product % total,
      productId: String(line.product_id),
    };
  });
  let remainder = BigInt(amount) - allocations.reduce((sum, item) => sum + item.floor, 0n);
  const order = [...allocations].sort((left, right) =>
    left.remainder === right.remainder
      ? left.productId < right.productId ? -1 : left.productId > right.productId ? 1 : 0
      : left.remainder > right.remainder ? -1 : 1,
  );
  for (let index = 0; remainder > 0n; index += 1, remainder -= 1n) order[index].floor += 1n;
  return allocations.map(({ floor }) => Number(floor));
}

function percentageOf(amount, ratio) {
  return Number(roundHalfUp(
    BigInt(amount) * ratio.numerator,
    ratio.denominator * 100n,
  ));
}

function linePercentageBasisPoints(discount, subtotal) {
  if (!subtotal || !discount) return 0;
  return Number(roundHalfEven(BigInt(discount) * 10000n, BigInt(subtotal)));
}

export function calculateSaleQuote({ cart, products, discountRules = [], discounts = {}, isAdmin = false }) {
  if (!Array.isArray(cart) || !Array.isArray(products) || cart.length !== products.length) {
    throw new Error("No se pudo validar el carrito con el catálogo actual.");
  }
  let manualPercentage = { numerator: 0n, denominator: 1n };
  if (discounts.percentage != null && discounts.percentage !== "") {
    manualPercentage = percentage(discounts.percentage);
  }
  const manualAmount = discounts.amount == null || discounts.amount === "" ? 0 : clpAmount(discounts.amount);
  if (manualPercentage.numerator && manualAmount) throw new Error("No se puede combinar descuento porcentual y monto fijo.");
  if ((manualPercentage.numerator || manualAmount) && !isAdmin) {
    throw Object.assign(new Error("Solo administración puede aplicar descuentos manuales."), { status: 403 });
  }

  const selectedValue = discounts.general_rule_id;
  const selectedId = selectedValue == null || selectedValue === "" ? null : selectedValue;
  if (selectedId != null && (
    typeof selectedId !== "number" || !Number.isSafeInteger(selectedId) || selectedId < 1
  )) {
    throw new Error("La regla general seleccionada no es válida.");
  }
  if (selectedId != null && (manualPercentage.numerator || manualAmount)) {
    throw new Error("No se puede combinar una regla general y un descuento manual.");
  }
  const rules = discountRules.filter((rule) => rule.active === 1 || rule.active === true);
  const generalRule = selectedId == null ? null : rules.find((rule) =>
    Number(rule.id) === selectedId && rule.scope === "GENERAL",
  );
  if (selectedId != null && !generalRule) throw new Error("La regla general no existe o está inactiva.");

  const ruleOrder = [...rules].sort((left, right) =>
    Number(right.percentage_bp) - Number(left.percentage_bp) || Number(left.id) - Number(right.id),
  );
  const lines = cart.map((item, index) => {
    const product = products[index];
    if (!product || String(product.id) !== String(item.product_id)) {
      throw new Error("El catálogo cambió durante la cotización.");
    }
    const subtotal = checkedSafeNumber(Number(product.price_clp) * item.quantity, "El subtotal");
    const line = {
      product_id: String(product.id),
      quantity: item.quantity,
      unit_price_clp: Number(product.price_clp),
      stock: product.stock,
      version: product.version,
      product,
      subtotal_clp: subtotal,
      automatic_discount_clp: 0,
      automatic_percentage_bp: 0,
      automatic_discount_name: "",
      discount_omitted: false,
    };
    const automatic = ruleOrder.find((rule) =>
      (rule.scope === "CATEGORY" && rule.category_id === product.category_id)
      || (rule.scope === "BRAND" && rule.brand_id === product.brand_id),
    );
    if (automatic) {
      line.automatic_discount_clp = percentageOf(subtotal, rateFromBasisPoints(Number(automatic.percentage_bp)));
      line.automatic_percentage_bp = Number(automatic.percentage_bp);
      line.automatic_discount_name = line.automatic_discount_clp ? automatic.name : "";
    }
    return line;
  });
  const subtotal = checkedSafeNumber(lines.reduce((sum, line) => sum + line.subtotal_clp, 0), "El subtotal");
  const excludedIds = discounts.excluded_product_ids ?? [];
  if (!Array.isArray(excludedIds) || excludedIds.some((id) =>
    typeof id !== "string" || !id.trim() || id.length > 100 || /[\u0000-\u001f]/.test(id),
  )) {
    throw new Error("La lista de productos excluidos no es válida.");
  }
  const excluded = new Set(excludedIds);
  for (const line of lines) {
    if (excluded.has(line.product_id)) {
      line.automatic_discount_clp = 0;
      line.automatic_percentage_bp = 0;
      line.automatic_discount_name = "";
      line.discount_omitted = true;
    }
  }
  const eligible = lines.filter((line) => !line.discount_omitted);
  const eligibleAfterAutomatic = eligible.reduce((sum, line) => sum + line.subtotal_clp - line.automatic_discount_clp, 0);
  let generalRate = generalRule
    ? rateFromBasisPoints(Number(generalRule.percentage_bp))
    : manualPercentage;
  const amountRequest = manualAmount;
  let requestedGeneralDiscount = generalRate.numerator
    ? percentageOf(eligibleAfterAutomatic, generalRate)
    : amountRequest;
  if (manualAmount) requestedGeneralDiscount = manualAmount;
  if (requestedGeneralDiscount > eligibleAfterAutomatic) {
    throw new Error("El descuento supera el subtotal disponible.");
  }
  const additions = allocateProportionally(
    requestedGeneralDiscount,
    eligible.map((line) => ({
      ...line,
      subtotal_clp: line.subtotal_clp - line.automatic_discount_clp,
    })),
    eligibleAfterAutomatic,
  );
  let totalDiscount = 0;
  for (let index = 0; index < eligible.length; index += 1) {
    eligible[index].general_discount_clp = additions[index];
    eligible[index].discount_clp = eligible[index].automatic_discount_clp + additions[index];
    totalDiscount += eligible[index].discount_clp;
  }
  for (const line of lines) {
    if (line.discount_omitted) {
      line.general_discount_clp = 0;
      line.discount_clp = 0;
    }
    line.line_total_clp = line.subtotal_clp - line.discount_clp;
    if (line.discount_omitted || !line.subtotal_clp) {
      line.discount_percentage_bp = 0;
    } else if (manualAmount) {
      line.discount_percentage_bp = linePercentageBasisPoints(line.discount_clp, line.subtotal_clp);
    } else {
      const rate = generalRate;
      const numerator = BigInt(line.automatic_percentage_bp) * rate.denominator * 100n
        + BigInt(10000 - line.automatic_percentage_bp) * rate.numerator;
      line.discount_percentage_bp = Math.min(10000, Number(roundHalfEven(
        numerator,
        rate.denominator * 100n,
      )));
    }
    line.discount_name = [
      line.automatic_discount_name,
      line.general_discount_clp ? generalRule?.name || "Descuento manual" : "",
    ].filter(Boolean).join(" + ");
    delete line.product;
    delete line.automatic_discount_clp;
    delete line.automatic_percentage_bp;
    delete line.automatic_discount_name;
    delete line.general_discount_clp;
  }
  const total = subtotal - totalDiscount;
  const vat = Number(roundHalfUp(BigInt(total) * 19n, 119n));
  return {
    items: lines,
    subtotal_clp: subtotal,
    discount_clp: totalDiscount,
    iva_clp: vat,
    total_clp: total,
    general_discount_rule_id: generalRule?.id ?? null,
    general_discount_name: generalRule?.name ?? (manualPercentage.numerator || manualAmount ? "Descuento manual" : ""),
  };
}

export function resolvePayments(total, payments) {
  if (!Array.isArray(payments)) throw new Error("Los pagos deben ser una lista.");
  if (total === 0 && payments.length === 0) return { payments: [], change_clp: 0 };
  if (total > 0 && payments.length === 0) throw new Error("Debes registrar al menos un pago.");
  if (payments.length > 100) throw new Error("Se permiten como máximo 100 formas de pago.");
  let nonCash = 0;
  let cashReceived = 0;
  const normalized = [];
  const acceptedMediums = new Set(["efectivo", "tarjeta", "transferencia"]);
  const cardTypes = new Set(["debito", "credito", "prepago"]);
  for (const payment of payments) {
    const medium = payment?.medio ?? payment?.medium;
    if (!payment || typeof payment !== "object" || Array.isArray(payment) || !acceptedMediums.has(medium)) {
      throw new Error("La forma de pago no es válida.");
    }
    const amountValue = payment.monto ?? payment.amount;
    if (typeof amountValue === "boolean" || amountValue == null || String(amountValue).trim() === "") {
      throw new Error("El monto del pago debe ser un entero positivo.");
    }
    const amount = Number(amountValue);
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > CLP_MAX_PAYMENT) {
      throw new Error("El monto del pago debe ser un entero positivo de hasta $999.999.999.");
    }
    const cardType = (payment.tipo_tarjeta ?? payment.card_type ?? "") || "";
    if (cardType && (!cardTypes.has(cardType) || medium !== "tarjeta")) {
      throw new Error("El tipo de tarjeta solo aplica a pagos con tarjeta.");
    }
    const authorizationValue = payment.codigo_autorizacion ?? payment.authorization_code;
    const authorization = authorizationValue ? String(authorizationValue).trim() : "";
    if (authorization.length > 30) throw new Error("El código de autorización no puede superar 30 caracteres.");
    if (medium === "efectivo") {
      if (authorization) throw new Error("El efectivo no admite código de autorización.");
      cashReceived = checkedSafeNumber(cashReceived + amount, "El efectivo recibido");
    } else {
      nonCash = checkedSafeNumber(nonCash + amount, "El monto del pago");
      normalized.push({
        medium,
        amount_clp: amount,
        amount_received_clp: null,
        card_type: medium === "tarjeta" ? cardType : "",
        authorization_code: authorization,
      });
    }
  }
  if (nonCash > total) throw new Error("Los pagos no pueden superar el total de la venta.");
  const remaining = total - nonCash;
  if (cashReceived && remaining === 0) throw new Error("No corresponde agregar efectivo si los otros pagos cubren el total.");
  if (cashReceived && cashReceived < remaining) throw new Error("El efectivo no alcanza para cubrir el saldo.");
  if (!cashReceived && remaining > 0) throw new Error("Los pagos deben cubrir el total de la venta.");
  if (cashReceived) {
    normalized.push({
      medium: "efectivo",
      amount_clp: remaining,
      amount_received_clp: cashReceived,
      card_type: "",
      authorization_code: "",
    });
  }
  return { payments: normalized, change_clp: cashReceived - remaining };
}

export const __pricingTest = { roundHalfUp, roundHalfEven, linePercentageBasisPoints };
