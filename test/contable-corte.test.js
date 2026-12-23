'use strict';
const test = require('node:test');
const assert = require('node:assert');
const E = require('../engine.js');
const CC = require('../lib/contable-corte.js');

const tx = (producto, monto, creado_at) => ({ producto, monto, creado_at });
const calcDe = txs => E.calcularCompensacion(txs, { tasas: { pac_tdd: 0.0135 } }, E.PARAMS_DEF(), {});
const antes = '2026-11-03T10:00:00Z', corte = '2026-11-04T09:00:00Z', despues = '2026-11-05T10:00:00Z';

test('manda el corte más avanzado; rechazados y obsoletos no cuentan', () => {
  const v = CC.cortesVigentes([
    { id_corte: 1, fli: 'a', estado: 'Dispersado' }, { id_corte: 2, fli: 'a', estado: 'Borrador' },
    { id_corte: 3, fli: 'b', estado: 'Borrador' }, { id_corte: 4, fli: 'b', estado: 'Borrador' },
    { id_corte: 5, fli: 'c', estado: 'Rechazado' }, { id_corte: 6, fli: 'd', estado: 'Borrador', obsoleto: true },
  ]);
  assert.deepStrictEqual([...v.values()].map(c => c.id_corte).sort(), [1, 4]);
});

test('lo cortado sale guardado; la carga posterior y lo sin corte se calculan aparte', () => {
  const v1 = tx('Débito', 500, antes), tarde = tx('Débito', 80, despues), otro = tx('Débito', 40, antes);
  const guardadas = new Map([['f||A||1', { calc: calcDe([v1]), creado_at: corte }]]);
  const filas = CC.unirFilas(guardadas, new Map([['f||A||1', [v1, tarde]], ['g||A||1', [otro]]]), E.prodKey);
  assert.deepStrictEqual(filas.map(f => [f.llave, !!f.calc, f.txs.length]), [['f||A||1', true, 1], ['f||A||1', false, 1], ['g||A||1', false, 1]]);
});

test('lote borrado y vuelto a cargar: no se cuenta dos veces', () => {
  const guardadas = new Map([['k', { calc: calcDe([tx('Débito', 500), tx('Débito', 20)]), creado_at: corte }]]);
  const filas = CC.unirFilas(guardadas, new Map([['k', [tx('Débito', 500, despues)]]]), E.prodKey);
  assert.strictEqual(filas.length, 1);
  assert.strictEqual(filas[0].ok, false);
  assert.strictEqual(CC.unirFilas(guardadas, new Map(), E.prodKey)[0].calc.num_trx, 2);
});

test('cuota por transacción y sobre tasa cuentan como ingreso; la banca no es facturación de MCEB', () => {
  const t = CC.totalesContables([
    { com_tdd: 100, iva_tdd: 16, com_trx: 10, iva_com_trx: 1.6, sobretasa: 50, iva_sobretasa: 8, banca: 20, iva_banca: 3.2, disp: 900 },
    { com_tdc: 1, iva_tdc: 0.16, disp: 5 },
  ]);
  assert.deepStrictEqual([t.com_mceb, t.iva_com_mceb, t.com_trx, t.sobretasa, t.disp_total], [101, 16.16, 10, 50, 905]);
  assert.strictEqual(CC.facturacionMceb(t), 186.76);
  assert.strictEqual(t.total_facturar, 209.96);
  assert.strictEqual(CC.facturacionMceb({ com_mceb: 100, iva_com_mceb: 16, com_trx: null }), 116);
});

test('avisos: solo cuando hay algo estimado o que no cuadra', () => {
  assert.strictEqual(CC.textoAvisos(CC.avisos([{ monto: 10, n_trx: 1 }])), '');
  const a = CC.avisos([{ estimado: true, monto: 80, n_trx: 2 }, { noCuadra: true, monto: 1, n_trx: 1 }]);
  assert.deepStrictEqual(a, { sin_corte_n: 2, sin_corte_monto: 80, no_cuadran: 1 });
  assert.match(CC.textoAvisos(a), /2 venta\(s\) por \$80\.00/);
});
