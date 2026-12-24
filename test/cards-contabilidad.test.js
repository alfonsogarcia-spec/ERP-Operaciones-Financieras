// Corte de comisiones de BSO Cards (acumulado, como el de MCEB): qué entra, qué cae en el siguiente, a quién se factura y el correo.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('fs'), path = require('path');
const C = require('../lib/cards-contabilidad');
const { armarCorteContable } = require('../lib/cards-correo');
const SQL = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema-cards.sql'), 'utf8');

test('RFC: persona moral (12) y física (13); lo demás no', () => {
  for (const r of ['ACM010101AAA', 'acm010101aaa', 'XAXX010101000', 'ÑAB010101AB1']) assert.equal(C.rfcValido(r), true, r);
  for (const r of ['', 'ABC', 'ACM01010AAA', '1234567890123', null]) assert.equal(C.rfcValido(r), false, String(r));
});
test('resumen por empresa: comisión + IVA = total a facturar, rango de depósitos y datos fiscales que faltan', () => {
  const d = [
    { empresa_id: 1, empresa: 'Acme', razon_social: 'Acme Servicios SA de CV', rfc: 'acm010101aaa', fecha_abono: '2026-10-05', fondeo: 300000, comision: 1500, iva: 240 },
    { empresa_id: 1, empresa: 'Acme', razon_social: 'Acme Servicios SA de CV', rfc: 'ACM010101AAA', fecha_abono: '2026-10-12', fondeo: 100000, comision: 500.01, iva: 80 },
    { empresa_id: 2, empresa: 'Beta', razon_social: null, rfc: 'MAL', fecha_abono: '2026-10-09', fondeo: 1000, comision: 5, iva: 0.8 },
  ];
  const r = C.resumir(d), a = r.resumen.find(e => e.empresa === 'Acme'), b = r.resumen.find(e => e.empresa === 'Beta');
  assert.deepEqual([a.fondeos, a.comision, a.iva, a.total, a.rfc, a.falta], [2, 2000.01, 320, 2320.01, 'ACM010101AAA', []]);
  assert.deepEqual(b.falta, ['RFC válido']);                          // la razón social es el nombre de la empresa: nunca falta
  assert.deepEqual([a.razon_social, b.razon_social], ['Acme', 'Beta']);
  assert.deepEqual(r.totales, { empresas: 2, fondeos: 3, fondeo: 401000, comision: 2005.01, iva: 320.8, total: 2325.81, deposito_desde: '2026-10-05', deposito_hasta: '2026-10-12' });
  assert.equal(C.resumir([]).totales.total, 0); assert.equal(C.textoDepositos(r.totales), 'depósitos del 05/10/2026 al 12/10/2026'); assert.equal(C.textoDepositos(C.resumir([]).totales), 'sin depósitos');
  assert.equal(C.tituloCorte({ fecha_corte: '2026-10-26' }), 'Corte al 26 de octubre de 2026');
});

/* Datos de prueba: una empresa con una UN y una tarjeta, y fondeos ASIGNADOS en distintas fechas de depósito. */
async function mundo() {
  const { PGlite } = await import('@electric-sql/pglite'); const db = new PGlite();
  await db.exec(SQL);
  const ent = async (nivel, nombre, clabe, parent, rfc) => { const id = (await db.query('insert into cards.entidades(nivel,nombre,clabe,referencia,parent_id) values($1,$2,$3,$4,$5) returning id', [nivel, nombre, clabe, rfc || null, parent || null])).rows[0].id; return id; };
  const acme = await ent('EMPRESA', 'Acme', '012180000000001014', null, 'ACM010101AAA'); await db.query('update cards.entidades set empresa_id=id where id=$1', [acme]);
  const un = await ent('UN', 'Ventas Norte', '012180000000002013', acme); await db.query('update cards.entidades set empresa_id=$1 where id=$2', [acme, un]);
  const tarj = await ent('TARJETA', 'Tarjeta 1234', '012180000000003012', un); await db.query('update cards.entidades set empresa_id=$1 where id=$2', [acme, tarj]);
  const beta = await ent('EMPRESA', 'Beta', '012180000000004011', null, 'MAL'); await db.query('update cards.entidades set empresa_id=id where id=$1', [beta]);
  let n = 0;
  const fondeo = async (entidad, empresa, deposito, monto, estatus = 'ASIGNADO') => {
    n++;
    const f = (await db.query(`insert into cards.fondeos(folio,entidad_id,empresa_id,fondeo,comision,iva,comision_pct,iva_pct,clabe_destino,estatus,monto_recibido,fecha,clave_rastreo)
      values($1,$2,$3,$4,$5,$6,0.5,16,'012180000000001014','POR_ASIGNAR',$7,$8,$9) returning id`, ['F' + n, entidad, empresa, monto, monto * 0.005, monto * 0.005 * 0.16, monto * 1.0058, deposito, 'R' + n])).rows[0].id;
    await db.query(`insert into cards.fondeo_ceps(fondeo_id,filename,bytes_cifrado,sha256_hash,validado,datos,formato) values($1,'c.pdf','x'::bytea,$2,true,'{}','cep_banxico')`, [f, 'h' + n]);
    if (estatus === 'ASIGNADO') await db.query(`update cards.fondeos set estatus='ASIGNADO', validado_at=now() where id=$1`, [f]);
    return f;
  };
  return { db, acme, un, tarj, beta, fondeo };
}

test('semanas contables: 1-10, 11-17, 18-24 y 25-fin (también febrero y bisiesto), igual que POS', () => {
  assert.deepEqual(C.semanasDelMes(2026, 10).map(s => [s.semana, s.desde, s.hasta]), [[1, '2026-10-01', '2026-10-10'], [2, '2026-10-11', '2026-10-17'], [3, '2026-10-18', '2026-10-24'], [4, '2026-10-25', '2026-10-31']]);
  assert.equal(C.semanasDelMes(2026, 2)[3].hasta, '2026-02-28'); assert.equal(C.semanasDelMes(2028, 2)[3].hasta, '2028-02-29');
  assert.equal(C.periodoTxt(C.semanasDelMes(2026, 10)[1], 10, 2026), '11 – 17 OCTUBRE 2026'); assert.equal(C.diasEntre('2026-10-10', '2026-10-13'), 3);
  assert.deepEqual(C.limpiarFiltros({ empresa: '5', un: 'x', tipo: 'post_fondeo', fiscal: 'incompleto' }), { empresa: 5, un: null, tipo: 'POST_FONDEO', fiscal: 'incompleto' });
  assert.equal(C.textoFiltros({}), 'Sin filtros');
});

test('registro por rango de fecha de depósito: solo ASIGNADOS, por empresa, por día y por fondeo; filtros de empresa, UN, operación y datos fiscales', async () => {
  const { db, acme, un, tarj, beta, fondeo } = await mundo();
  try {
    const f1 = await fondeo(acme, acme, '2026-10-05', 100000), f2 = await fondeo(tarj, acme, '2026-10-12', 200000), f3 = await fondeo(un, acme, '2026-10-20', 400000), fb = await fondeo(beta, beta, '2026-10-06', 1000);
    await fondeo(acme, acme, '2026-10-08', 50000, 'POR_ASIGNAR');                       // sin asignar: no entra
    let r = await C.registro(db, '2026-10-01', '2026-10-31', {});
    assert.deepEqual(r.detalle.map(d => d.id), [f1, fb, f2, f3]);                       // ordenado por fecha de depósito
    assert.deepEqual([r.totales.fondeos, r.totales.empresas, r.totales.comision, r.totales.iva, r.totales.total], [4, 2, 3505, 560.8, 4065.8]);
    assert.deepEqual(r.totales.deposito_desde, '2026-10-05'); assert.equal(r.porDia.length, 4);
    r = await C.registro(db, '2026-10-01', '2026-10-10', {}); assert.deepEqual(r.detalle.map(d => d.id), [f1, fb]);   // el rango recorta por fecha de depósito
    assert.deepEqual((await C.registro(db, '2026-10-01', '2026-10-31', { empresa: acme })).detalle.map(d => d.id), [f1, f2, f3]);
    // unidad de negocio: el fondeo a la UN y el de su tarjeta (no el de la empresa)
    const u = await C.registro(db, '2026-10-01', '2026-10-31', { un }); assert.deepEqual(u.detalle.map(d => d.id), [f2, f3]); assert.equal(u.detalle[0].unidad, 'Ventas Norte');
    // datos fiscales incompletos (como «No identificada» en POS): solo Beta, con RFC inválido
    const fi = await C.registro(db, '2026-10-01', '2026-10-31', { fiscal: 'incompleto' }); assert.deepEqual(fi.detalle.map(d => d.id), [fb]); assert.deepEqual(fi.resumen[0].falta, ['RFC válido']);
    // post fondeo (si esta base ya lo tiene): cuenta por la fecha del cobro, no por la del gasto
    if (await C.tienePostFondeo(db)) {
      const pf = await fondeo(acme, acme, '2026-10-03', 10000); await db.query("update cards.fondeos set tipo_operacion='POST_FONDEO', comision_cobrada_fecha='2026-11-02' where id=$1", [pf]);
      assert.equal((await C.registro(db, '2026-10-01', '2026-10-31', {})).detalle.some(d => d.id === pf), false);
      const nov = await C.registro(db, '2026-11-01', '2026-11-30', { tipo: 'post_fondeo' }); assert.deepEqual(nov.detalle.map(d => [d.id, d.fecha_abono]), [[pf, '2026-11-02']]);
      assert.equal((await C.registro(db, '2026-11-01', '2026-11-30', { tipo: 'DISPERSA' })).detalle.length, 0);
    }
    // Excel: tres hojas con los mismos totales, con la plantilla de marca de POS
    const libro = C.libroRegistro(r, 'Registro contable', 'Sin filtros'); assert.deepEqual(libro.sheets.map(x => x.name), ['Facturación', 'Por día', 'Detalle']);
    assert.match(libro.meta, /1 de octubre de 2026\s+→\s+10 de octubre de 2026/); assert.match(libro.footer, /Polipay Cards Settlement/);
    for (const h of libro.sheets) { for (const fila of [...h.rows, h.total]) assert.equal(fila.length, h.columns.length, h.name); }
    const [fact, , det] = libro.sheets;
    assert.ok(fact.rows.some(x => x[0] === 'Acme' && x[1] === 'ACM010101AAA')); assert.equal(det.rows.length, r.detalle.length);
    assert.equal(det.total[det.columns.findIndex(c => c.header === 'Comisión')], r.totales.comision); assert.equal(det.total.at(-1), r.totales.total);
    const X = require('../lib/excel.js'), XLSX = require('xlsx');
    const wb = XLSX.read(await X.buildPolipayXLSX(libro), { type: 'buffer' }); assert.deepEqual(wb.SheetNames, ['Facturación', 'Por día', 'Detalle']);
    assert.equal(wb.Sheets['Facturación'].A1.v, 'POLIPAY'); assert.equal(wb.Sheets['Facturación'].A5.v, 'Razón social a facturar');
    const corte = C.libroCorte({ fecha_corte: '2026-10-10', totales: r.totales, resumen: r.resumen, detalle: r.detalle });
    for (const h of corte.sheets) for (const fila of [...h.rows, h.total]) assert.equal(fila.length, h.columns.length, h.name);
  } finally { try { await db.close(); } catch (_e) { /* nada */ } }
});

test('el mes y sus semanas: estados, lo enviado queda guardado y avisa si algo se asigna después', async () => {
  const { db, acme, fondeo } = await mundo();
  try {
    await fondeo(acme, acme, '2026-10-05', 100000); await fondeo(acme, acme, '2026-10-12', 200000);
    let d = await C.mes(db, 2026, 10, '2026-10-14');
    assert.deepEqual(d.semanas.map(s => s.estado), ['Pendiente', 'En curso', 'Aún no cierra', 'Aún no cierra']);   // la 1 ya cerró; la 2 cierra el 17
    assert.deepEqual([d.semanas[0].totales.fondeos, d.semanas[0].totales.comision, d.semanas[0].totales.total_facturar], [1, 500, 580]); assert.equal(d.semanas[2].totales, null);
    assert.equal(d.total_mes.total_facturar, 1740);
    assert.equal((await C.mes(db, 2026, 10, '2026-10-18')).semanas[1].estado, 'Pendiente');
    assert.equal((await C.mes(db, 2026, 10, '2026-10-30')).semanas[2].estado, 'Sin movimientos');                   // cerró sin fondeos
    // se envía la semana 1: queda guardado
    const cifras = await C.cifrasRango(db, '2026-10-01', '2026-10-10');
    await C.guardarEnvio(db, { anio: 2026, mes: 10, semana: 1, desde: '2026-10-01', hasta: '2026-10-10', cifras, quien: 'ana', a: 'conta@x.test', messageId: 'm1' });
    d = await C.mes(db, 2026, 10, '2026-10-14'); assert.equal(d.semanas[0].estado, 'Enviado'); assert.equal(d.semanas[0].enviado_por, 'ana'); assert.equal(d.semanas[0].cambio_despues, 0);
    // después se asigna un fondeo que se había depositado el día 7: la semana enviada muestra lo enviado y avisa del cambio
    await fondeo(acme, acme, '2026-10-07', 100000);
    d = await C.mes(db, 2026, 10, '2026-10-14'); assert.equal(d.semanas[0].totales.total_facturar, 580); assert.equal(d.semanas[0].cambio_despues, 580);
    // reenviar actualiza lo guardado
    await C.guardarEnvio(db, { anio: 2026, mes: 10, semana: 1, desde: '2026-10-01', hasta: '2026-10-10', cifras: await C.cifrasRango(db, '2026-10-01', '2026-10-10'), quien: 'ana', a: 'x', messageId: 'm2' });
    d = await C.mes(db, 2026, 10, '2026-10-14'); assert.deepEqual([d.semanas[0].totales.total_facturar, d.semanas[0].cambio_despues], [1160, 0]);
  } finally { try { await db.close(); } catch (_e) { /* nada */ } }
});

test('envío automático: la semana al día siguiente de cerrar (la 4 el último día), el resumen el día 1, solo lo reciente y sin semanas vacías', async () => {
  const { db, acme, fondeo } = await mundo();
  try {
    await fondeo(acme, acme, '2026-10-05', 100000); await fondeo(acme, acme, '2026-10-28', 300000);
    const quien = async hoy => { const p = await C.pendientesDeEnvio(db, hoy); return { semanas: p.semanas.map(s => `${s.mes}-${s.semana}`), mensual: p.mensual ? `${p.mensual.anio}-${p.mensual.mes}` : null }; };
    assert.deepEqual(await quien('2026-10-10'), { semanas: [], mensual: null });                 // el día que cierra la 1 todavía no
    assert.deepEqual(await quien('2026-10-11'), { semanas: ['10-1'], mensual: null });            // al día siguiente
    assert.deepEqual(await quien('2026-10-13'), { semanas: ['10-1'], mensual: null });            // dentro de la ventana de 3 días
    assert.deepEqual(await quien('2026-10-14'), { semanas: [], mensual: null });                  // ya pasó la ventana: no manda el pasado
    assert.deepEqual(await quien('2026-10-18'), { semanas: [], mensual: null });                  // la 2 y la 3 no tuvieron movimientos: no se mandan
    assert.deepEqual(await quien('2026-10-31'), { semanas: ['10-4'], mensual: null });            // la 4, el mismo último día del mes
    assert.deepEqual(await quien('2026-11-01'), { semanas: ['10-4'], mensual: '2026-10' });       // el día 1: la 4 (si no salió) y el resumen del mes
    await C.guardarEnvio(db, { anio: 2026, mes: 10, semana: 4, desde: '2026-10-25', hasta: '2026-10-31', cifras: await C.cifrasRango(db, '2026-10-25', '2026-10-31'), quien: 'sistema' });
    await C.guardarEnvio(db, { anio: 2026, mes: 10, semana: 0, desde: '2026-10-01', hasta: '2026-10-31', cifras: { fondeos: 2, empresas: 1, fondeo: 400000, comision: 2000, iva: 320, total_facturar: 2320 }, quien: 'sistema' });
    assert.deepEqual(await quien('2026-11-02'), { semanas: [], mensual: null });                  // ya enviados: no se repite
    assert.equal((await C.mes(db, 2026, 10, '2026-11-02')).mensual.enviado_por, 'sistema');
  } finally { try { await db.close(); } catch (_e) { /* nada */ } }
});

test('correo del registro contable: semana (por empresa, RFC, total, datos fiscales) y resumen del mes (por semana)', () => {
  const { armarInformeContable: arma } = require('../lib/cards-correo');
  const cifras = { fondeos: 3, empresas: 2, fondeo: 401000, comision: 2005.01, iva: 320.8, total_facturar: 2325.81, resumen: [
    { empresa: 'Acme <SA>', razon_social: 'Acme <SA>', comercial: 'Acme', rfc: 'ACM010101AAA', fondeos: 2, comision: 2000.01, iva: 320, total: 2320.01, falta: [] },
    { empresa: 'Beta', razon_social: 'Beta', rfc: null, fondeos: 1, comision: 5, iva: 0.8, total: 5.8, falta: ['RFC'] }] };
  const sem = { semana: 2, desde: '2026-10-11', hasta: '2026-10-17', periodo: '11 – 17 OCTUBRE 2026', cifras };
  const w = arma({ anio: 2026, mes: 10, semanas: [sem], esMensual: false, appUrl: 'https://x.test/' });
  assert.equal(w.subject, '[BSO Cards] Registro contable · Semana 2 · octubre 2026 · $2,325.81 a facturar');
  assert.match(w.html, /registro contable semanal/); assert.match(w.html, /11 – 17 OCTUBRE 2026/); assert.match(w.html, /ACM010101AAA/); assert.match(w.html, /Acme &lt;SA&gt;/); assert.ok(!w.html.includes('Acme <SA>'));
  assert.match(w.html, /Nombre comercial: Acme/); assert.match(w.html, /Beta: falta RFC/); assert.match(w.html, /fecha de depósito/); assert.match(w.html, /\$2,325\.81/); assert.match(w.text, /Total a facturar: \$2,325\.81/);
  const m = arma({ anio: 2026, mes: 10, semanas: [1, 2, 3, 4].map(n => ({ ...sem, semana: n, cifras: n === 3 ? { fondeos: 0, comision: 0, iva: 0, total_facturar: 0, resumen: [] } : cifras })), esMensual: true });
  assert.equal(m.subject, '[BSO Cards] Resumen contable · octubre 2026 · $6,977.43 a facturar'); assert.match(m.html, /TOTAL DEL MES/); assert.match(m.html, /SEMANA 4/); assert.match(m.html, /resumen contable de octubre de 2026/);
  const vacio = arma({ anio: 2026, mes: 10, semanas: [{ ...sem, cifras: { fondeos: 0, resumen: [] } }], esMensual: false }); assert.match(vacio.html, /No hubo comisiones por facturar en esta semana/);
});

test('correo del corte (BSO Cards): corte al día, depósitos, razón social y RFC, comisión + IVA, totales y datos fiscales por completar', () => {
  const corte = { fecha_corte: '2026-10-26', totales: { empresas: 2, fondeos: 3, comision: 2005.01, iva: 320.8, total: 2325.81, deposito_desde: '2026-10-05', deposito_hasta: '2026-10-12' },
    resumen: [{ empresa: 'Acme <SA>', razon_social: 'Acme <SA>', rfc: 'ACM010101AAA', fondeos: 2, comision: 2000.01, iva: 320, total: 2320.01, falta: [] },
      { empresa: 'Beta', razon_social: 'Beta', rfc: null, fondeos: 1, comision: 5, iva: 0.8, total: 5.8, falta: ['RFC'] },
      { empresa: 'Vieja', razon_social: null, rfc: null, fondeos: 1, comision: 1, iva: 0.16, total: 1.16, falta: ['razón social', 'RFC'] }] };
  const m = armarCorteContable({ corte, appUrl: 'https://x.test/', adjunto: true });
  assert.equal(m.subject, '[BSO Cards] Corte de comisiones · al 26 de octubre de 2026 · $2,325.81 a facturar');
  assert.match(m.html, /BSO Cards · Corte de comisiones/); assert.match(m.html, /corte de comisiones de BSO Cards/); assert.match(m.html, /26 de octubre de 2026/); assert.match(m.html, /depósitos del 05\/10\/2026 al 12\/10\/2026/);
  assert.match(m.html, /ACM010101AAA/); assert.match(m.html, /Acme &lt;SA&gt;/); assert.ok(!m.html.includes('Acme <SA>'));
  assert.match(m.html, /\$2,325\.81/); assert.match(m.html, /Datos fiscales por completar/); assert.match(m.html, /Beta: falta RFC/); assert.match(m.html, /Vieja: falta RFC/); assert.doesNotMatch(m.html, /falta razón social/);   // un corte guardado antes también deja de pedirla
  assert.match(m.html, /Lo que se guarde después de este corte se incluye en el siguiente/); assert.match(m.html, /fecha de depósito/);
  assert.match(m.html, /Polipay Cards Settlement · BSO · ops\.emisor@polipay\.io/); assert.match(m.text, /Total a facturar: \$2,325\.81/);
  const vacio = armarCorteContable({ corte: { fecha_corte: '2026-10-26', totales: {}, resumen: [] } });
  assert.match(vacio.html, /No hay comisiones por facturar en este corte/); assert.match(vacio.subject, /\$0\.00 a facturar/);
});

test('correo del corte: muestra el nombre comercial junto a la razón social a facturar', () => {
  const { armarCorteContable } = require('../lib/cards-correo.js');
  const corte = { fecha_corte: '2026-10-26', totales: { comision: 100, iva: 16, total: 116 }, resumen: [
    { empresa: 'ACME DEMO SA DE CV', razon_social: 'ACME DEMO SA DE CV', comercial: 'Acme', rfc: 'ADE010101AB1', fondeos: 2, comision: 100, iva: 16, total: 116, falta: [] },
    { empresa: 'OTRA SA', razon_social: 'OTRA SA', rfc: 'OTR010101AB1', fondeos: 1, comision: 0, iva: 0, total: 0, falta: [] }] };
  const m = armarCorteContable({ corte });
  assert.match(m.html, /ACME DEMO SA DE CV/); assert.match(m.html, /Nombre comercial: Acme/); assert.match(m.text, /ACME DEMO SA DE CV \(Acme\)/);
  assert.equal((m.html.match(/Nombre comercial:/g) || []).length, 1);   // solo la que lo tiene
});
