/* El Panel procesa el histórico por tramos de días completos: sin tope de periodo y con el mismo resultado que de golpe. */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tramosDeDias } = require('../lib/tramos-dias.js');

test('tramosDeDias: junta días hasta el tope y nunca parte un día', () => {
  const dias = [['2026-01-01', 30], ['2026-01-02', 30], ['2026-01-03', 30], ['2026-01-05', 50], ['2026-01-06', 10]].map(([fl, n]) => ({ fl, n }));
  assert.deepEqual(tramosDeDias(dias, 100), [{ desde: '2026-01-01', hasta: '2026-01-03' }, { desde: '2026-01-05', hasta: '2026-01-06' }]);
  assert.deepEqual(tramosDeDias(dias, 30), dias.map(d => ({ desde: d.fl, hasta: d.fl })), 'tope chico: un día por tramo');
  assert.deepEqual(tramosDeDias([{ fl: '2026-02-01', n: 500000 }], 40000), [{ desde: '2026-02-01', hasta: '2026-02-01' }], 'un día que rebasa el tope queda entero en su tramo');
  assert.deepEqual(tramosDeDias([], 100), []);
  assert.deepEqual(tramosDeDias(null, 100), []);
});

test('tramosDeDias: cubre todos los días una sola vez, en orden, aunque haya 381 mil transacciones', () => {
  // ~13 meses con ~960 transacciones diarias ≈ 381 mil, el caso del histórico completo
  const dias = []; const d0 = Date.UTC(2025, 10, 1);
  for (let i = 0; i < 400; i++) dias.push({ fl: new Date(d0 + i * 864e5).toISOString().slice(0, 10), n: 950 + (i % 7) * 5 });
  const total = dias.reduce((a, d) => a + d.n, 0); assert.ok(total > 380000 && total < 400000, 'total ' + total);
  const tramos = tramosDeDias(dias, 40000);
  assert.ok(tramos.length >= 9 && tramos.length <= 11, 'tramos ' + tramos.length);
  const cubiertos = tramos.flatMap(t => dias.filter(d => d.fl >= t.desde && d.fl <= t.hasta));
  assert.deepEqual(cubiertos, dias, 'cada día en exactamente un tramo, en orden');
  for (const t of tramos) assert.ok(dias.filter(d => d.fl >= t.desde && d.fl <= t.hasta).reduce((a, d) => a + d.n, 0) <= 40000, 'ningún tramo rebasa el tope');
});
