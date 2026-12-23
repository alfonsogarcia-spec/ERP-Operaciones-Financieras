/* ============================================================================
   lib/contable-corte.js — Registro contable y Panel A PARTIR DE LO QUE GUARDARON LOS CORTES.

   Lo que ya tiene corte sale tal como se guardó (calculos.calc), aunque después cambien las tasas. Solo las ventas que TODAVÍA no están en un
   corte (fecha sin cortar, o cargadas después) se calculan con las tasas de hoy y se marcan como estimadas. Funciones puras, sin base de datos.
   ========================================================================= */
'use strict';
const DC = require('./detalle-corte.js');

const RANGO = { Cerrado: 3, Dispersado: 3, Validado: 2 };

/* El corte que manda por fecha de liquidación: se ignoran los rechazados y los obsoletos (se borraron ventas que los alimentaban). Si hay
   varios, el más avanzado (dispersado > validado > borrador) y, a igualdad, el más nuevo. cortes: [{ id_corte, fli, estado, obsoleto }] */
function cortesVigentes(cortes) {
  const porFecha = new Map();
  for (const c of cortes || []) {
    if (c.estado === 'Rechazado' || c.obsoleto) continue;
    const otro = porFecha.get(c.fli), r = RANGO[c.estado] || 1, ro = otro ? RANGO[otro.estado] || 1 : 0;
    if (!otro || r > ro || (r === ro && c.id_corte > otro.id_corte)) porFecha.set(c.fli, c);
  }
  return porFecha;
}

/* Une las filas guardadas con las ventas cargadas. guardadas: Map llave → { calc, creado_at } · vivas: Map llave → [venta].
   → [{ llave, calc, txs, ok }] donde calc = null significa «estas ventas no están en un corte: calcúlalas». */
function unirFilas(guardadas, vivas, prodKey) {
  const out = [];
  for (const [llave, g] of guardadas) {
    const s = DC.separarVentas(g.calc, vivas.get(llave) || [], g.creado_at, prodKey);
    out.push({ llave, calc: g.calc, txs: s.enCorte, ok: s.ok });
    if (s.fuera.length) out.push({ llave, calc: null, txs: s.fuera, ok: true });
  }
  for (const [llave, txs] of vivas) if (!guardadas.has(llave)) out.push({ llave, calc: null, txs, ok: true });
  return out;
}

/* Cuánto del periodo es estimado y cuántas filas guardadas ya no cuadran con las ventas cargadas. */
function avisos(rows) {
  const est = (rows || []).filter(r => r.estimado);
  return {
    sin_corte_n: est.reduce((s, r) => s + (r.n_trx || 0), 0),
    sin_corte_monto: DC.round2(est.reduce((s, r) => s + (r.monto || 0), 0)),
    no_cuadran: (rows || []).filter(r => r.noCuadra).length,
  };
}
function textoAvisos(a) {
  const mxn = v => '$' + Number(v).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const out = [];
  if (a.sin_corte_n) out.push(`Incluye ${a.sin_corte_n} venta(s) por ${mxn(a.sin_corte_monto)} que todavía no están en un corte: se calculan con las tasas de hoy`);
  if (a.no_cuadran) out.push(`${a.no_cuadran} fila(s) de corte ya no cuadran con las ventas cargadas: se muestra lo guardado en el corte`);
  return out.join('   ·   ');
}

/* Columnas del registro contable, en el orden del Excel. Ingresos (con su IVA): comisión por producto, cuota por transacción y sobre tasa TPV. */
const CLAVES = ['com_tdd', 'iva_tdd', 'com_tdc', 'iva_tdc', 'com_amex', 'iva_amex', 'com_int', 'iva_int',
  'com_trx', 'iva_com_trx', 'sobretasa', 'iva_sobretasa', 'disp', 'banca', 'iva_banca'];

/* Totales de un periodo. A facturar = comisión + cuota por transacción + sobre tasa + banca, con su IVA. */
function totalesContables(rows) {
  const S = k => DC.round2((rows || []).reduce((a, r) => a + (r[k] || 0), 0));
  const com_mceb = DC.round2(S('com_tdd') + S('com_tdc') + S('com_amex') + S('com_int'));
  const iva_com_mceb = DC.round2(S('iva_tdd') + S('iva_tdc') + S('iva_amex') + S('iva_int'));
  const t = { com_mceb, iva_com_mceb, com_trx: S('com_trx'), iva_com_trx: S('iva_com_trx'), sobretasa: S('sobretasa'), iva_sobretasa: S('iva_sobretasa'),
    banca_telematic: S('banca'), iva_banca: S('iva_banca'), disp_total: S('disp') };
  t.total_facturar = DC.round2(facturacionMceb(t) + t.banca_telematic + t.iva_banca);
  return t;
}
/* Facturación de MCEB (sin la banca, que es ingreso de Telematic). Las semanas enviadas antes no traen cuota ni sobre tasa: cuentan 0. */
function facturacionMceb(t) {
  return DC.round2(['com_mceb', 'iva_com_mceb', 'com_trx', 'iva_com_trx', 'sobretasa', 'iva_sobretasa'].reduce((a, k) => a + ((t && t[k]) || 0), 0));
}

module.exports = { cortesVigentes, unirFilas, avisos, textoAvisos, CLAVES, totalesContables, facturacionMceb };
