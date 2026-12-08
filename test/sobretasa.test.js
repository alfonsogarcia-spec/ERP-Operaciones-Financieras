'use strict';
/* Sobre tasa por financiamiento de TPV (lib/sobretasa.js + engine.js): cobro en cada corte hasta recuperar cantidad × precio unitario, + IVA. */
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../engine.js');
const SB = require('../lib/sobretasa.js');

const IVA = 0.16, PAR = E.PARAMS_DEF();
// Grupo con 2.5 % de tasa pactada en todo, sin banca ni costo por transacción.
const CAT = { tasas: { pac_tdd: 0.025, pac_tdc: 0.025, pac_amex: 0.025, pac_int: 0.025, costo_x_trx: 0, pct_banca: 0 }, costos: { int_tdd: 0, int_tdc: 0 } };
const tx = (monto, producto = 'TDC', comercio = 'Centro') => ({ producto, monto, comercio });
const conv = (o = {}) => ({ id: 1, folio: 'STT-2026-000001', id_grupo: 7, numero_afiliacion: null, comercio: null, monto_total: 6000, sobretasa: 0.005, monto_cobrado: 0, estatus: 'Activa', fecha_inicio: null, ...o });
const FILA = { idGrupo: 7, afil: '9001' };
const asignar = (convenios, txs, bolsa, extra = {}) => SB.asignarEnFila({ convenios, txs, fila: FILA, fechaLiqIso: '2026-12-10', bolsa, IVA, ...extra });
const BOLSA_GRANDE = { dom: 1e9, amex: 1e9 };

test('normalizar: 1 terminal de $6,000 con sobre tasa de 0.5 % → recupera $6,000; acepta "0.5%" y rechaza lo inválido', () => {
  const n = SB.normalizar({ id_grupo: 7, cantidad_terminales: 1, precio_unitario: 6000, sobretasa: 0.005 });
  assert.equal(n.ok, true); assert.equal(n.valores.monto_total, 6000); assert.equal(n.valores.sobretasa, 0.005); assert.equal(n.valores.concepto, SB.CONCEPTO_DEF);
  assert.equal(SB.normalizar({ id_grupo: 7, cantidad_terminales: 3, precio_unitario: '6,000.50', sobretasa: '0.5%' }).valores.monto_total, 18001.5);
  assert.equal(SB.normalizar({ id_grupo: 7, cantidad_terminales: 3, precio_unitario: 100, sobretasa: '0.5%' }).valores.sobretasa, 0.005);
  for (const malo of [{ sobretasa: 0 }, { sobretasa: 1 }, { sobretasa: 'abc' }, { cantidad_terminales: 0 }, { cantidad_terminales: 1.5 }, { precio_unitario: -5 }, { id_grupo: 0 }, { fecha_inicio: '10/12/2026' }])
    assert.equal(SB.normalizar({ id_grupo: 7, cantidad_terminales: 1, precio_unitario: 6000, sobretasa: 0.005, ...malo }).ok, false, JSON.stringify(malo));
});

test('el corte descuenta la tasa pactada MÁS la sobre tasa, todo + IVA', () => {
  const txs = [tx(60000), tx(40000, 'TDD')];                       // $100,000 operados
  const sin = E.calcularCompensacion(txs, CAT, PAR, {});
  const a = asignar([conv()], txs, { dom: sin.disp_dom, amex: sin.disp_amex });
  assert.equal(a.dom, 500); assert.equal(a.amex, 0);               // 0.5 % de $100,000
  assert.equal(a.asignaciones[0].monto, 500); assert.equal(a.asignaciones[0].iva, 80);
  const con = E.calcularCompensacion(txs, CAT, PAR, { sobretasa_dom: a.dom, sobretasa_amex: a.amex });
  assert.equal(E.round2(sin.disp_total - con.disp_total), 580);   // 500 + 16 % de IVA
  assert.equal(con.sobretasa, 500); assert.equal(E.round2(con.iva_sobretasa), 80);
  assert.equal(E.round2(con.disp_dom), E.round2(100000 - 2500 - 400 - 500 - 80));   // monto − tasa pactada − IVA − sobre tasa − IVA
  assert.equal(con.diferencia, 0);
  assert.equal(E.round2(con.utilidad), E.round2(sin.utilidad));    // la sobre tasa no se mezcla con la utilidad de la comisión
});

test('sin convenios el resultado del motor es idéntico al de siempre', () => {
  const txs = [tx(1234.56), tx(999.99, 'AMEX')];
  const a = E.calcularCompensacion(txs, CAT, PAR, {}), b = E.calcularCompensacion(txs, CAT, PAR, { sobretasa_dom: 0, sobretasa_amex: 0 });
  assert.deepEqual(a, b); assert.equal(a.sobretasa, 0); assert.equal(a.iva_sobretasa, 0);
  assert.deepEqual(asignar([], txs, BOLSA_GRANDE).asignaciones, []);
});

test('el ejemplo completo: se cobra a diario hasta juntar $6,000 y luego deja de cobrarse; el último cobro es parcial', () => {
  const c = conv();
  const dias = []; let guardia = 0;
  while (c.estatus === 'Activa' && guardia++ < 100) {
    const txs = [tx(100000 + dias.length * 1000)];                 // el volumen cambia cada día
    const a = asignar([c], txs, BOLSA_GRANDE);
    if (!a.asignaciones.length) break;
    const x = a.asignaciones[0]; c.monto_cobrado = E.round2(c.monto_cobrado + x.monto);
    if (x.liquida) c.estatus = 'Liquidada';
    dias.push(x);
  }
  assert.equal(c.estatus, 'Liquidada'); assert.equal(c.monto_cobrado, 6000);          // recuperó exactamente el monto, ni un peso de más
  const ultimo = dias[dias.length - 1], previos = dias.slice(0, -1);
  assert.ok(previos.every(x => !x.liquida) && ultimo.liquida);
  assert.ok(ultimo.monto < ultimo.base_dom * 0.005 + 0.005, 'el último cobro es lo que faltaba, menor al 0.5 % del día');
  assert.equal(E.round2(dias.reduce((s, x) => s + x.monto, 0)), 6000);
  assert.equal(E.round2(dias.reduce((s, x) => s + x.iva, 0)), E.round2(6000 * IVA));  // el IVA se suma aparte en cada cobro
  assert.deepEqual(asignar([c], [tx(100000)], BOLSA_GRANDE).asignaciones, []);        // ya liquidada: no cobra más
});

test('nunca cobra más de lo que la fila tiene por dispersar: lo que no alcance queda para el siguiente corte', () => {
  const a = asignar([conv()], [tx(100000)], { dom: 116, amex: 0 });                // alcanza para 100 + IVA 16
  assert.equal(a.dom, 100); assert.equal(a.asignaciones[0].iva, 16); assert.equal(a.asignaciones[0].liquida, false);
  assert.deepEqual(asignar([conv()], [tx(100000)], { dom: 0, amex: 0 }).asignaciones, []);
  const e = E.calcularCompensacion([tx(100000)], CAT, PAR, { sobretasa_dom: 500 });
  assert.ok(e.disp_dom >= 0);
});

test('DOM y AMEX: la sobre tasa se calcula y se descuenta por bolsa, y se topa por saldo (DOM primero)', () => {
  const txs = [tx(50000, 'TDC'), tx(50000, 'AMEX')];
  const a = asignar([conv()], txs, BOLSA_GRANDE);
  assert.equal(a.dom, 250); assert.equal(a.amex, 250); assert.equal(a.asignaciones[0].base_dom, 50000); assert.equal(a.asignaciones[0].base_amex, 50000);
  const r = E.calcularCompensacion(txs, CAT, PAR, { sobretasa_dom: a.dom, sobretasa_amex: a.amex });
  const s = E.calcularCompensacion(txs, CAT, PAR, {});
  assert.equal(E.round2(s.disp_dom - r.disp_dom), 290); assert.equal(E.round2(s.disp_amex - r.disp_amex), 290);   // 250 + IVA en cada bolsa
  const tope = asignar([conv({ monto_cobrado: 5800 })], txs, BOLSA_GRANDE);   // quedan $200: salen de DOM (hasta 250), AMEX ya no
  assert.equal(tope.dom, 200); assert.equal(tope.amex, 0); assert.equal(tope.asignaciones[0].liquida, true);
  const parcial = asignar([conv({ monto_cobrado: 5700 })], txs, BOLSA_GRANDE);  // quedan $300: 250 de DOM + 50 de AMEX
  assert.equal(parcial.dom, 250); assert.equal(parcial.amex, 50); assert.equal(parcial.asignaciones[0].monto, 300);
});

test('alcance: otro grupo, otra afiliación, pausado, cancelado o con fecha de inicio futura no cobran', () => {
  const txs = [tx(100000)];
  const cobra = c => asignar([c], txs, BOLSA_GRANDE).asignaciones.length === 1;
  assert.equal(cobra(conv()), true);
  assert.equal(cobra(conv({ id_grupo: 8 })), false);
  assert.equal(cobra(conv({ numero_afiliacion: '1234' })), false);
  assert.equal(cobra(conv({ numero_afiliacion: '9001' })), true);
  for (const estatus of ['Pausada', 'Cancelada', 'Liquidada']) assert.equal(cobra(conv({ estatus })), false, estatus);
  assert.equal(cobra(conv({ fecha_inicio: '2026-12-11' })), false);                // no se cobra antes de la fecha de inicio
  assert.equal(cobra(conv({ fecha_inicio: '2026-12-10' })), true);
});

test('un convenio de COMERCIO cobra solo sobre las transacciones de ese comercio', () => {
  const txs = [tx(100000, 'TDC', 'Centro'), tx(300000, 'TDC', 'Norte')];
  const a = asignar([conv({ comercio: 'centro' })], txs, BOLSA_GRANDE);            // sin importar mayúsculas
  assert.equal(a.dom, 500); assert.equal(a.asignaciones[0].base_dom, 100000);
  assert.equal(asignar([conv({ comercio: 'Sur' })], txs, BOLSA_GRANDE).asignaciones.length, 0);
  // reparto por comercio: la parte de Centro lleva toda la sobre tasa y Norte nada
  assert.equal(SB.parteDeTxs(a.asignaciones, [tx(100000, 'TDC', 'Centro')]).dom, 500);
  assert.equal(SB.parteDeTxs(a.asignaciones, [tx(300000, 'TDC', 'Norte')]).dom, 0);
  assert.equal(E.round2(SB.deTransaccion(a.asignaciones, txs[1])), 0);
});

test('un convenio de grupo con varias afiliaciones no se pasa del saldo entre filas del mismo corte', () => {
  const c = conv({ monto_total: 700 });
  const consumido = new Map();
  const f1 = asignar([c], [tx(100000)], BOLSA_GRANDE, { consumido });               // 500
  const f2 = SB.asignarEnFila({ convenios: [c], txs: [tx(100000)], fila: { idGrupo: 7, afil: '9002' }, fechaLiqIso: '2026-12-10', bolsa: BOLSA_GRANDE, consumido, IVA });
  assert.equal(f1.asignaciones[0].monto, 500); assert.equal(f2.asignaciones[0].monto, 200); assert.equal(f2.asignaciones[0].liquida, true);
  assert.equal(E.round2(f1.dom + f2.dom), 700);
});

test('varios convenios del mismo grupo cobran en orden y comparten la bolsa', () => {
  const a = asignar([conv({ id: 2, folio: 'B', sobretasa: 0.01 }), conv({ id: 1, folio: 'A' })], [tx(100000)], { dom: 1160, amex: 0 });
  assert.deepEqual(a.asignaciones.map(x => x.folio), ['A', 'B']);                   // el más antiguo primero
  assert.equal(a.asignaciones[0].monto, 500); assert.equal(a.asignaciones[1].monto, 500);   // al segundo solo le alcanza lo que quedó de la bolsa (580 de 1160 → 500 + IVA)
});

test('detalle transaccional: la sobre tasa de cada transacción suma exactamente lo cobrado', () => {
  const txs = [tx(333.33), tx(1234.56, 'TDD'), tx(99.99, 'AMEX'), tx(5000.01), tx(7.77, 'AMEX')];
  const a = asignar([conv({ monto_total: 20 })], txs, BOLSA_GRANDE);               // topado por saldo: 20
  assert.equal(a.asignaciones[0].monto, 20);
  const raw = txs.reduce((s, t) => s + SB.deTransaccion(a.asignaciones, t), 0);
  assert.ok(Math.abs(raw - 20) < 1e-6, `suma sin redondear ${raw}`);
  assert.equal(E.round2(a.asignaciones[0].dom + a.asignaciones[0].amex), 20);
});

test('con tasas propias por comercio la sobre tasa se resta una sola vez al grupo', () => {
  const cat = { ...CAT, comercios: [{ comercio: 'Norte', tasas: { pac_tdc: 0.01 } }] };
  const txs = [tx(100000, 'TDC', 'Centro'), tx(100000, 'TDC', 'Norte')];
  const sin = E.calcularCompensacion(txs, cat, PAR, {}), con = E.calcularCompensacion(txs, cat, PAR, { sobretasa_dom: 1000 });
  assert.equal(E.round2(sin.disp_dom - con.disp_dom), 1160); assert.equal(con.sobretasa, 1000);
  assert.equal(con.diferencia, 0);
});

/* ---------- base de datos (pglite): cobrar en el corte, liquidar y revertir ---------- */
test('aplicarEnCorte / revertirCorte: acumula, liquida el convenio, no duplica y deshace al borrar el corte', async () => {
  const { PGlite } = require('@electric-sql/pglite');
  const pg = new PGlite();
  await pg.exec('create table cortes (id_corte serial primary key, fecha_liq_iso date);');
  await pg.exec(require('fs').readFileSync(require('path').join(__dirname, '..', 'db', 'schema-sobretasa.sql'), 'utf8'));
  await pg.exec('insert into cortes(fecha_liq_iso) values (\'2026-12-09\'), (\'2026-12-10\'), (\'2026-12-11\');');
  const db = { query: (t, p) => pg.query(t, p || []) };
  const folio = await SB.folioNuevo(db); assert.match(folio, /^STT-\d{4}-000001$/);
  await db.query('insert into sobretasas(folio,id_grupo,grupo_cliente,cantidad_terminales,precio_unitario,monto_total,sobretasa) values ($1,7,\'GRUPO\',1,6000,6000,0.005)', [folio]);
  assert.equal(await SB.folioNuevo(db), folio.replace('000001', '000002'));
  const filas = (monto, iva) => [{ afil: '9001', id_grupo: 7, asignaciones: [{ id: 1, tasa: 0.005, base_dom: monto * 200, base_amex: 0, dom: monto, amex: 0, monto, iva }] }];
  const r1 = await SB.aplicarEnCorte(db, 1, '2026-12-09', filas(500, 80));
  assert.equal(r1.aplicadas, 1); assert.equal(r1.monto, 500); assert.deepEqual(r1.liquidadas, []);
  assert.equal((await SB.aplicarEnCorte(db, 1, '2026-12-09', filas(500, 80))).aplicadas, 0);                // el mismo corte dos veces: no se suma otra vez
  assert.equal(Number((await db.query('select monto_cobrado from sobretasas where id=1')).rows[0].monto_cobrado), 500);
  assert.equal((await SB.activos(db)).length, 1);
  const r2 = await SB.aplicarEnCorte(db, 2, '2026-12-10', filas(5500, 880));                                // cubre el saldo
  assert.deepEqual(r2.liquidadas.map(x => x.id), [1]);
  let s = (await db.query('select estatus, fecha_liquidada::text as f, liquidada_en_corte_id as c, iva_cobrado from sobretasas where id=1')).rows[0];
  assert.equal(s.estatus, 'Liquidada'); assert.equal(s.f, '2026-12-10'); assert.equal(s.c, 2); assert.equal(Number(s.iva_cobrado), 960);
  assert.equal((await SB.activos(db)).length, 0);                                                           // liquidada: ya no se cobra
  await SB.revertirCorte(db, 2);                                                                            // se borra el corte que la liquidó → vuelve a cobrar
  s = (await db.query('select estatus, monto_cobrado, fecha_liquidada from sobretasas where id=1')).rows[0];
  assert.equal(s.estatus, 'Activa'); assert.equal(Number(s.monto_cobrado), 500); assert.equal(s.fecha_liquidada, null);
  assert.equal((await SB.activos(db)).length, 1);
  await SB.revertirCorte(db, 1);
  assert.equal(Number((await db.query('select monto_cobrado from sobretasas where id=1')).rows[0].monto_cobrado), 0);
  assert.equal(Number((await db.query('select count(*) as n from sobretasa_aplicaciones')).rows[0].n), 0);
  await db.query("update sobretasas set estatus='Cancelada'");                                              // un convenio cancelado no revive al revertir
  await SB.aplicarEnCorte(db, 3, '2026-12-11', filas(100, 16));
  await SB.revertirCorte(db, 3);
  assert.equal((await db.query('select estatus from sobretasas where id=1')).rows[0].estatus, 'Cancelada');
  await pg.close();
});
