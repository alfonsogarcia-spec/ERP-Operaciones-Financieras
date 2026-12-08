/* ============================================================================
   lib/sobretasa.js — SOBRE TASA por financiamiento de TPV.

   Se le vende (financia) al cliente una o más terminales a un precio unitario y, en vez de cobrarlas de golpe, se configura una SOBRE TASA que se suma a la
   tasa pactada: en cada liquidación diaria (corte) se le descuenta la tasa pactada MÁS la sobre tasa, todo + IVA, y así hasta recuperar el monto financiado
   (cantidad de terminales × precio unitario). Al alcanzarlo deja de cobrarse sola.

   Reglas:
   · La sobre tasa se calcula sobre el monto operado del corte (de la fila grupo + afiliación; si el convenio es de un comercio, solo de ese comercio).
   · El monto a recuperar es SIN IVA: lo que cuenta es la sobre tasa cobrada; el IVA (16 %) se suma en cada cobro y no abona al financiamiento.
   · Nunca se cobra más del saldo (el último cobro es parcial) ni más de lo que la fila tiene por dispersar en cada bolsa (DOM / AMEX). Lo que no alcance
     se sigue cobrando en los siguientes cortes, igual que el ledger de retenciones.
   · Convenios Pausados o Cancelados no cobran; "fecha_inicio" es un piso (no se cobra antes).
   · Borrar o rechazar un corte devuelve lo cobrado en él (revertirCorte).

   Funciones puras (sin base de datos) salvo aplicarEnCorte / revertirCorte, que reciben `db` con .query(sql, params).
   ========================================================================= */
'use strict';
const { normComercio, prodKey } = require('../engine.js');

const EPS = 0.004;
const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const floor2 = n => Math.floor(Number(n) * 100 + 1e-7) / 100;
const BLOQUE = { tdd: 'dom', tdc: 'dom', int: 'dom', amex: 'amex' };   // a qué bolsa del corte pertenece cada producto (igual que el motor)
const ESTATUS = ['Activa', 'Pausada', 'Liquidada', 'Cancelada'];
const CONCEPTO_DEF = 'Financiamiento de terminales TPV';

const saldoDe = c => round2(Number(c.monto_total) - Number(c.monto_cobrado || 0));
const avanceDe = c => (Number(c.monto_total) > 0 ? Math.min(1, Number(c.monto_cobrado || 0) / Number(c.monto_total)) : 0);

/* ---------- alta / validación ---------- */
const fraccion = v => { const s = String(v == null ? '' : v).trim(); if (!s) return NaN; const n = Number(s.replace(/[\s,%]/g, '')); return s.endsWith('%') ? n / 100 : n; };
const isoOk = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(v));

/* Valida lo que llega del formulario. `sobretasa` en fracción (0.5 % = 0.005; también acepta "0.5%"). Devuelve { ok, valores, errores }. */
function normalizar(b) {
  b = b || {}; const errores = [], v = {};
  v.id_grupo = Number.parseInt(b.id_grupo, 10);
  if (!Number.isInteger(v.id_grupo) || v.id_grupo <= 0) errores.push('Elige el grupo de cliente.');
  v.numero_afiliacion = String(b.numero_afiliacion == null ? '' : b.numero_afiliacion).trim() || null;
  v.comercio = String(b.comercio == null ? '' : b.comercio).trim() || null;
  v.concepto = String(b.concepto == null ? '' : b.concepto).trim().slice(0, 200) || CONCEPTO_DEF;
  const cant = Number(b.cantidad_terminales);
  if (!Number.isInteger(cant) || cant < 1 || cant > 100000) errores.push('La cantidad de terminales debe ser un entero de 1 en adelante.');
  else v.cantidad_terminales = cant;
  const precio = Number(String(b.precio_unitario == null ? '' : b.precio_unitario).replace(/[\s,$]/g, ''));
  if (!Number.isFinite(precio) || precio <= 0 || precio > 100000000) errores.push('El precio unitario debe ser mayor a cero.');
  else v.precio_unitario = round2(precio);
  const st = fraccion(b.sobretasa);
  if (!Number.isFinite(st) || st <= 0 || st >= 1) errores.push('La sobre tasa debe ser una fracción mayor a 0 y menor a 1 (0.5 % = 0.005).');
  else v.sobretasa = st;
  if (b.fecha_inicio != null && String(b.fecha_inicio).trim() !== '') { if (!isoOk(b.fecha_inicio)) errores.push('La fecha de inicio debe ser AAAA-MM-DD.'); else v.fecha_inicio = String(b.fecha_inicio).slice(0, 10); }
  else v.fecha_inicio = null;
  if (v.cantidad_terminales && v.precio_unitario) v.monto_total = round2(v.cantidad_terminales * v.precio_unitario);
  if (v.comercio && !v.id_grupo) errores.push('Un comercio pertenece a un grupo de cliente.');
  return { ok: !errores.length, valores: v, errores };
}

/* ---------- cálculo por fila del corte ---------- */
/* Monto operado de las transacciones (de un comercio, si se indica) repartido en las dos bolsas del corte. Una devolución (monto negativo) resta. */
function baseDeTxs(txs, comercio) {
  const k = comercio ? normComercio(comercio) : '';
  let dom = 0, amex = 0, n = 0;
  for (const t of txs || []) {
    if (k && normComercio(t.comercio) !== k) continue;
    const p = prodKey(t.producto); if (!p) continue;
    const m = Number(t.monto) || 0; n++;
    if (BLOQUE[p] === 'amex') amex += m; else dom += m;
  }
  return { dom, amex, n };
}

/* ¿El convenio cobra en la fila (grupo + afiliación) de un corte de esa fecha? */
function aplicaEnFila(c, { idGrupo, afil }, fechaLiqIso) {
  if (!c || c.estatus !== 'Activa') return false;
  if (idGrupo == null || String(c.id_grupo) !== String(idGrupo)) return false;
  if (c.numero_afiliacion && String(c.numero_afiliacion) !== String(afil)) return false;
  if (c.fecha_inicio && fechaLiqIso && String(c.fecha_inicio).slice(0, 10) > fechaLiqIso) return false;
  return saldoDe(c) > EPS;
}

/* Lo que cada convenio cobra en una fila del corte.
   · convenios: los de la base (Activa o no; aquí se filtran) — FIFO por id
   · txs: transacciones aprobadas de la fila [{ producto, monto, comercio }]
   · bolsa: { dom, amex } disponible por dispersar de la fila ANTES de la sobre tasa (el IVA también sale de ahí)
   · consumido: Map convenio.id → lo ya cobrado en ESTE corte en otras filas (así no se pasa del saldo cuando abarca varias afiliaciones)
   Devuelve { asignaciones: [{ id, folio, tasa, comercio, base_dom, base_amex, dom, amex, monto, iva, saldo_antes, saldo_despues, liquida }], dom, amex }
   con dom/amex = total SIN IVA por bolsa. */
function asignarEnFila({ convenios, txs, fila, fechaLiqIso, bolsa, consumido, IVA }) {
  const iva = Number.isFinite(IVA) ? IVA : 0.16, f = 1 + iva;
  const usado = consumido || new Map();
  let restDom = Math.max(Number(bolsa && bolsa.dom) || 0, 0), restAmex = Math.max(Number(bolsa && bolsa.amex) || 0, 0);
  const out = []; let totDom = 0, totAmex = 0;
  const lista = (convenios || []).filter(c => aplicaEnFila(c, fila, fechaLiqIso)).sort((a, b) => Number(a.id) - Number(b.id));
  for (const c of lista) {
    const ya = usado.get(c.id) || 0, saldo = round2(saldoDe(c) - ya);
    if (saldo <= EPS) continue;
    const b = baseDeTxs(txs, c.comercio), tasa = Number(c.sobretasa);
    let dom = Math.min(round2(Math.max(b.dom, 0) * tasa), floor2(restDom / f));
    let amex = Math.min(round2(Math.max(b.amex, 0) * tasa), floor2(restAmex / f));
    if (dom + amex > saldo) { dom = Math.min(dom, saldo); amex = Math.min(amex, round2(saldo - dom)); }   // el último cobro es parcial: DOM primero, luego AMEX
    dom = Math.max(round2(dom), 0); amex = Math.max(round2(amex), 0);
    const monto = round2(dom + amex);
    if (monto <= EPS) continue;
    restDom -= dom * f; restAmex -= amex * f; usado.set(c.id, ya + monto); totDom += dom; totAmex += amex;
    out.push({ id: c.id, folio: c.folio || null, tasa, comercio: c.comercio || null, base_dom: round2(b.dom), base_amex: round2(b.amex), dom, amex, monto,
      iva: round2(monto * iva), saldo_antes: saldo, saldo_despues: round2(saldo - monto), liquida: saldo - monto <= EPS });
  }
  return { asignaciones: out, dom: round2(totDom), amex: round2(totAmex) };
}

/* Parte de la sobre tasa de la fila que corresponde a un subconjunto de sus transacciones (p. ej. un comercio con CLABE propia en el reparto):
   cada convenio se reparte en proporción al monto operado de esas transacciones dentro de su alcance. Devuelve { dom, amex } SIN IVA. */
function parteDeTxs(asignaciones, txs) {
  let dom = 0, amex = 0;
  for (const a of asignaciones || []) {
    const b = baseDeTxs(txs, a.comercio);
    if (a.base_dom > 0 && a.dom > 0) dom += a.dom * Math.max(b.dom, 0) / a.base_dom;
    if (a.base_amex > 0 && a.amex > 0) amex += a.amex * Math.max(b.amex, 0) / a.base_amex;
  }
  return { dom, amex };
}

/* Sobre tasa (SIN IVA, sin redondear) de UNA transacción, según lo que el corte ya cobró a su fila: sirve para el detalle transaccional.
   Es el monto de la transacción por la tasa efectiva de cada convenio (cobrado ÷ monto operado de su bolsa), que ya incluye el tope por saldo. */
function deTransaccion(asignaciones, t) {
  const p = prodKey(t.producto); if (!p) return 0;
  const m = Number(t.monto) || 0, k = normComercio(t.comercio); let s = 0;
  for (const a of asignaciones || []) {
    if (a.comercio && normComercio(a.comercio) !== k) continue;
    const base = BLOQUE[p] === 'amex' ? a.base_amex : a.base_dom, cobrado = BLOQUE[p] === 'amex' ? a.amex : a.dom;
    if (base > 0 && cobrado > 0) s += m * cobrado / base;
  }
  return s;
}

/* Por convenio, lo cobrado en una fila a partir de lo guardado en `ajustes.sobretasas` (suma de todas las asignaciones). */
const totalDeAsignaciones = as => (as || []).reduce((s, a) => s + (Number(a.monto) || 0), 0);

/* ---------- base de datos ---------- */
/* Registra lo que el corte cobró: una fila por (convenio, afiliación) y el acumulado en el convenio. Un convenio queda 'Liquidada' al alcanzar el monto.
   filas = [{ afil, id_grupo, asignaciones }]. Devuelve { aplicadas, monto, iva, liquidadas: [{id, folio}] }. */
async function aplicarEnCorte(db, corteId, fechaLiqIso, filas) {
  let aplicadas = 0, monto = 0, iva = 0; const tocados = new Set();
  for (const f of filas || []) for (const a of f.asignaciones || []) {
    if (!(a.monto > EPS)) continue;
    const ins = await db.query(
      `insert into sobretasa_aplicaciones(corte_id, sobretasa_id, numero_afiliacion, id_grupo, tasa, base_dom, base_amex, monto_dom, monto_amex, monto, iva)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict (corte_id, sobretasa_id, numero_afiliacion) do nothing returning id`,
      [corteId, a.id, String(f.afil), f.id_grupo == null ? null : f.id_grupo, a.tasa, a.base_dom, a.base_amex, a.dom, a.amex, round2(a.monto), a.iva]);
    if (!ins.rows.length) continue;     // ya estaba (mismo corte procesado dos veces): no se suma otra vez
    await db.query('update sobretasas set monto_cobrado = monto_cobrado + $1, iva_cobrado = iva_cobrado + $2, actualizado_at = now() where id = $3', [round2(a.monto), a.iva, a.id]);
    tocados.add(a.id); aplicadas++; monto += a.monto; iva += a.iva;
  }
  const liquidadas = [];
  for (const id of tocados) {
    const r = (await db.query('select id, folio, monto_total, monto_cobrado, estatus from sobretasas where id=$1', [id])).rows[0];
    if (r && r.estatus === 'Activa' && Number(r.monto_cobrado) >= Number(r.monto_total) - EPS) {
      await db.query("update sobretasas set estatus='Liquidada', fecha_liquidada=$1, liquidada_en_corte_id=$2, actualizado_at=now() where id=$3", [fechaLiqIso, corteId, id]);
      liquidadas.push({ id: r.id, folio: r.folio });
    }
  }
  return { aplicadas, monto: round2(monto), iva: round2(iva), liquidadas };
}

/* Devuelve lo cobrado en un corte (al borrarlo o rechazarlo). Un convenio Liquidada por ese corte vuelve a Activa. Respeta Pausada y Cancelada. */
async function revertirCorte(db, corteId) {
  const ap = (await db.query('select sobretasa_id, sum(monto) as monto, sum(iva) as iva from sobretasa_aplicaciones where corte_id=$1 group by sobretasa_id', [corteId])).rows;
  for (const a of ap) {
    const r = (await db.query(
      'update sobretasas set monto_cobrado = greatest(monto_cobrado - $1, 0), iva_cobrado = greatest(iva_cobrado - $2, 0), actualizado_at = now() where id = $3 returning monto_total, monto_cobrado, estatus',
      [round2(a.monto), round2(a.iva), a.sobretasa_id])).rows[0];
    if (r && r.estatus === 'Liquidada' && Number(r.monto_cobrado) < Number(r.monto_total) - EPS)
      await db.query("update sobretasas set estatus='Activa', fecha_liquidada=null, liquidada_en_corte_id=null, aviso_liquidada_at=null where id=$1", [a.sobretasa_id]);
  }
  await db.query('delete from sobretasa_aplicaciones where corte_id=$1', [corteId]);
  return { revertidos: ap.length };
}

/* Convenios que cobran por el nombre del estatus (lista para el cálculo del corte). */
async function activos(db) {
  return (await db.query(
    `select id, folio, id_grupo, numero_afiliacion, comercio, concepto, cantidad_terminales, precio_unitario, monto_total, sobretasa, monto_cobrado, iva_cobrado, estatus, fecha_inicio::text as fecha_inicio
       from sobretasas where estatus = 'Activa' order by id`)).rows
    .map(r => ({ ...r, id_grupo: Number(r.id_grupo), monto_total: Number(r.monto_total), sobretasa: Number(r.sobretasa), monto_cobrado: Number(r.monto_cobrado), iva_cobrado: Number(r.iva_cobrado), precio_unitario: Number(r.precio_unitario) }));
}

/* Folio STT-AAAA-NNNNNN (consecutivo por año). */
async function folioNuevo(db) {
  const y = new Date().getFullYear();
  const n = (await db.query("select count(*)::int as n from sobretasas where folio like $1", [`STT-${y}-%`])).rows[0].n + 1;
  return `STT-${y}-${String(n).padStart(6, '0')}`;
}

module.exports = { EPS, ESTATUS, CONCEPTO_DEF, round2, saldoDe, avanceDe, normalizar, baseDeTxs, aplicaEnFila, asignarEnFila, parteDeTxs, deTransaccion, totalDeAsignaciones,
  aplicarEnCorte, revertirCorte, activos, folioNuevo };
