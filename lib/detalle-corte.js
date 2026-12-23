/* ============================================================================
   lib/detalle-corte.js — Detalle transaccional A PARTIR DE LO QUE GUARDÓ EL CORTE.

   El detalle NO vuelve a calcular con las tasas de hoy: toma la comisión, la cuota, la banca, el IVA, las retenciones y lo dispersado que quedaron
   guardados en la fila del corte (calculos.calc) y los REPARTE entre sus ventas. Las tasas actuales solo se usan como PESO para repartir cuando un
   grupo tiene comercios con tasas distintas; el total siempre es el guardado. Funciones puras, sin base de datos.
   ========================================================================= */
'use strict';

const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const num = v => Number(v) || 0;
const PRODUCTOS = ['tdd', 'tdc', 'amex', 'int'];

/* Totales de una fila TAL COMO SE GUARDARON. `dispersion` es lo mismo que paga el layout (DOM y AMEX redondeados por separado).
   Identidad: monto − comision − cuota − sobretasa − banca − iva − retenciones = dispersion. El centavo de redondeo queda en el IVA. */
function totalesGuardados(calc) {
  const c = calc || {};
  const monto = round2(PRODUCTOS.reduce((s, k) => s + num(c['m_' + k]), 0));
  const comision = round2(PRODUCTOS.reduce((s, k) => s + num(c['com_' + k]), 0));
  const cuota = round2(c.com_trx), sobretasa = round2(c.sobretasa), banca = round2(c.banca);
  const retenciones = round2(num(c.financiamientos) + num(c.contracargos_dom) + num(c.contracargos_amex));
  const dispersion = round2(round2(c.disp_dom) + round2(c.disp_amex));
  const neto = round2(dispersion + retenciones);
  const iva = round2(monto - comision - cuota - sobretasa - banca - neto);
  return { n: num(c.num_trx), monto, comision, cuota, sobretasa, banca, iva, neto, retenciones, dispersion };
}

/* ¿Estas ventas son las que entraron al corte? Mismo número y mismo monto por producto. */
function coincide(calc, txs, prodKey) {
  const c = calc || {}, m = { tdd: 0, tdc: 0, amex: 0, int: 0 };
  if (txs.length !== num(c.num_trx)) return false;
  for (const t of txs) { const k = prodKey(t.producto); if (k) m[k] += num(t.monto); }
  return PRODUCTOS.every(k => Math.abs(m[k] - num(c['m_' + k])) < 0.01);
}

/* Separa las ventas cargadas HOY para esa fila en las del corte (`enCorte`) y las que llegaron después (`fuera`): todas son del corte si cuadran;
   si no, las que ya estaban cargadas cuando se generó. Si ni así cuadran (p. ej. se borró y volvió a cargar un lote) no se puede saber cuáles
   son: van todas en `enCorte` y `ok` queda en false para avisarlo (así nunca se cuentan dos veces). */
function separarVentas(calc, txs, corteCreado, prodKey) {
  if (coincide(calc, txs, prodKey)) return { enCorte: txs, fuera: [], ok: true };
  if (corteCreado) {
    const despues = t => !!t.creado_at && new Date(t.creado_at) > new Date(corteCreado);
    const antes = txs.filter(t => !despues(t));
    if (coincide(calc, antes, prodKey)) return { enCorte: antes, fuera: txs.filter(despues), ok: true };
  }
  return { enCorte: txs, fuera: [], ok: false };
}
function ventasDelCorte(calc, txs, corteCreado, prodKey) {
  const s = separarVentas(calc, txs, corteCreado, prodKey);
  return { txs: s.enCorte, ok: s.ok };
}

/* Reparte valores ideales en centavos con redondeo acumulado: la suma da exactamente round2(suma de los ideales). */
function enCentavos(ideales) {
  let acum = 0, dado = 0;
  return ideales.map(x => { acum += x; const v = round2(round2(acum) - dado); dado = round2(dado + v); return v; });
}
/* `total` repartido según `pesos`; si los pesos suman 0 se usa `respaldo` (y si también, partes iguales). */
function proporcional(total, pesos, respaldo) {
  const suma = a => a.reduce((s, x) => s + x, 0);
  let p = pesos, S = suma(p);
  if (Math.abs(S) < 1e-9 && respaldo) { p = respaldo; S = suma(p); }
  if (Math.abs(S) < 1e-9) return pesos.map(() => (pesos.length ? total / pesos.length : 0));
  return p.map(x => total * x / S);
}

/* Las ventas de una fila con su parte de lo guardado.
   opts: { prodKey, tasa(t), cuota(t) (solo pesos), sob(t) (sobre tasa TPV de cada venta, en orden; opcional), ok (ventasDelCorte) }
   → [{ t, monto, comision, cuota, sobretasa, banca, iva, neto }]. Con ok=true las columnas suman exactamente totalesGuardados(calc);
   con ok=false cada venta lleva la tasa efectiva que usó el corte y el resumen (guardado) es el que manda. */
function lineasDeFila(calc, txs, opts) {
  const { prodKey, tasa, cuota, sob, ok = true } = opts;
  const c = calc || {}, T = totalesGuardados(c);
  const rec = txs.filter(t => prodKey(t.producto));           // un producto no reconocido no entró al corte: se lista sin importes
  const montos = rec.map(t => num(t.monto));

  const idealCom = new Array(rec.length).fill(0);
  for (const k of PRODUCTOS) {
    const idx = rec.map((t, i) => (prodKey(t.producto) === k ? i : -1)).filter(i => i >= 0);
    if (!idx.length) continue;
    const vivo = idx.reduce((s, i) => s + montos[i], 0), guardado = num(c['m_' + k]);
    const total = ok ? num(c['com_' + k]) : (guardado ? num(c['com_' + k]) * vivo / guardado : 0);
    proporcional(total, idx.map(i => montos[i] * num(tasa(rec[i]))), idx.map(i => montos[i])).forEach((v, j) => { idealCom[idx[j]] = v; });
  }
  const comision = enCentavos(idealCom);
  const totalCuota = ok || !T.n ? num(c.com_trx) : num(c.com_trx) * rec.length / T.n;
  const cuotas = enCentavos(proporcional(totalCuota, rec.map(t => num(cuota(t)))));
  const sobretasas = rec.map(t => (sob ? sob(t) : 0));
  const escala = ok || !T.monto ? 1 : montos.reduce((s, x) => s + x, 0) / T.monto;
  const bancas = enCentavos(proporcional(num(c.banca) * escala, montos.map((m, i) => m - comision[i] - cuotas[i])));
  const base = rec.map((_, i) => comision[i] + cuotas[i] + sobretasas[i] + bancas[i]);
  const baseGuardada = T.comision + T.cuota + T.sobretasa + T.banca;
  const totalIva = ok ? T.iva : (baseGuardada ? T.iva * base.reduce((s, x) => s + x, 0) / baseGuardada : 0);
  const ivas = enCentavos(proporcional(totalIva, base));

  let i = 0;
  return txs.map(t => {
    const monto = num(t.monto);
    if (!prodKey(t.producto)) return { t, monto, comision: 0, cuota: 0, sobretasa: 0, banca: 0, iva: 0, neto: 0 };
    const l = { t, monto, comision: comision[i], cuota: cuotas[i], sobretasa: sobretasas[i], banca: bancas[i], iva: ivas[i] };
    l.neto = round2(monto - l.comision - l.cuota - l.sobretasa - l.banca - l.iva);
    i++;
    return l;
  });
}

module.exports = { totalesGuardados, coincide, separarVentas, ventasDelCorte, lineasDeFila, round2 };
