'use strict';
const test = require('node:test');
const assert = require('node:assert');
const E = require('../engine.js');
const D = require('../lib/detalle-corte.js');

const params = E.PARAMS_DEF();
const tasas = { pac_tdd: 0.0135, pac_tdc: 0.0104, pac_amex: 0.03, pac_int: 0.035, costo_x_trx: 10 };
const tx = (producto, monto, extra) => ({ producto, monto, ...extra });
const suma = (l, k) => D.round2(l.reduce((s, x) => s + x[k], 0));
const opts = (ok, t) => ({ prodKey: E.prodKey, ok, tasa: x => (t || tasas)['pac_' + E.prodKey(x.producto)], cuota: () => (t || tasas).costo_x_trx });

test('usa la tasa del corte aunque el catálogo haya cambiado', () => {
  const ventas = [tx('Crédito', 21.6), tx('Crédito', 21.6)];
  const calc = E.calcularCompensacion(ventas, { tasas }, params, {});
  const hoy = { ...tasas, pac_tdc: 0.019 };
  const l = D.lineasDeFila(calc, ventas, opts(true, hoy));
  assert.strictEqual(suma(l, 'comision'), 0.45);
  assert.strictEqual(suma(l, 'neto'), 19.48);
  assert.strictEqual(D.totalesGuardados(calc).dispersion, 19.48);
});

test('las columnas suman exactamente lo guardado, al centavo, con banca y retenciones', () => {
  const ventas = [];
  for (let i = 0; i < 97; i++) ventas.push(tx(['Débito', 'Crédito', 'American Express', 'Internacional'][i % 4], 13.37 + i * 7.77));
  const calc = E.calcularCompensacion(ventas, { tasas: { ...tasas, pct_banca: 0.012 } }, params, { contracargos_dom: 150.25, contracargos_amex: 10 });
  const T = D.totalesGuardados(calc);
  const l = D.lineasDeFila(calc, ventas, opts(true));
  for (const k of ['monto', 'comision', 'cuota', 'banca', 'iva', 'neto']) assert.strictEqual(suma(l, k), T[k], k);
  assert.strictEqual(T.retenciones, 160.25);
  assert.strictEqual(T.dispersion, D.round2(D.round2(calc.disp_dom) + D.round2(calc.disp_amex)));
  assert.strictEqual(D.round2(T.neto - T.retenciones), T.dispersion);
});

test('comercios con tasa propia conservan su proporción', () => {
  const ventas = [tx('Débito', 1000, { comercio: 'A' }), tx('Débito', 1000, { comercio: 'B' })];
  const cat = { tasas, comercios: [{ comercio: 'B', tasas: { pac_tdd: 0.027 } }] };
  const calc = E.calcularCompensacion(ventas, cat, params, {});
  const l = D.lineasDeFila(calc, ventas, { ...opts(true), tasa: t => (t.comercio === 'B' ? 0.027 : 0.0135) });
  assert.deepStrictEqual(l.map(x => x.comision), [13.5, 27]);
});

test('una carga posterior al corte no entra al detalle', () => {
  const deAntes = tx('Débito', 500, { creado_at: '2026-11-03T10:00:00Z' });
  const tarde = tx('Débito', 80, { creado_at: '2026-11-05T10:00:00Z' });
  const calc = E.calcularCompensacion([deAntes], { tasas }, params, {});
  const r = D.ventasDelCorte(calc, [deAntes, tarde], '2026-11-04T09:00:00Z', E.prodKey);
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.txs, [deAntes]);
});

test('si las ventas ya no cuadran se avisa y cada venta usa la tasa del corte', () => {
  const calc = E.calcularCompensacion([tx('Débito', 500), tx('Débito', 500)], { tasas }, params, {});
  const r = D.ventasDelCorte(calc, [tx('Débito', 500)], null, E.prodKey);
  assert.strictEqual(r.ok, false);
  const l = D.lineasDeFila(calc, r.txs, opts(false, { ...tasas, pac_tdd: 0.05 }));
  assert.strictEqual(l[0].comision, 6.75);
  assert.strictEqual(l[0].cuota, 10);
});

test('producto no reconocido: se lista sin importes', () => {
  const ventas = [tx('Débito', 100), tx('Vales', 50)];
  const calc = E.calcularCompensacion(ventas, { tasas }, params, {});
  const l = D.lineasDeFila(calc, ventas, opts(true));
  assert.strictEqual(l[1].neto, 0);
  assert.strictEqual(suma(l, 'neto'), D.totalesGuardados(calc).neto);
});
