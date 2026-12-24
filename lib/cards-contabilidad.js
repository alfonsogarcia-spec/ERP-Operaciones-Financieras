/* ============================================================================
   lib/cards-contabilidad.js — Corte de comisiones de BSO Cards: qué se cobró, con IVA, y a quién facturarlo.

   La razón social a la que se factura es el nombre de la empresa; el RFC es el de la empresa (`referencia`).

   Funciona como la contabilidad de POS Settlement: semanas del mes (1-10, 11-17, 18-24, 25-fin) por FECHA DE DEPÓSITO, solo fondeos
   ASIGNADOS; cada semana se envía a contabilidad (solo al cerrar, o a mano) y el día 1 sale el resumen del mes. Los cortes acumulados
   anteriores (cards.cortes_comision) se conservan solo para consultarlos.
   ========================================================================= */
'use strict';
const { round2 } = require('./cards-fondeo.js');

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const fechaLarga = iso => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || '')); return m ? `${Number(m[3])} de ${MESES[Number(m[2]) - 1]} de ${m[1]}` : '—'; };
const fechaCorta = iso => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || '')); return m ? `${m[3]}/${m[2]}/${m[1]}` : '—'; };

/* RFC de persona moral (12) o física (13). */
const rfcValido = v => /^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/.test(String(v || '').toUpperCase().replace(/\s/g, ''));

/* Filas por fondeo → resumen por empresa (a quién se factura) + totales + rango de depósitos + datos fiscales que faltan. */
function resumir(detalle) {
  const por = new Map();
  for (const f of detalle) {
    let e = por.get(f.empresa_id);
    if (!e) { e = { empresa_id: f.empresa_id, empresa: f.empresa, razon_social: f.empresa, comercial: f.comercial || null, rfc: f.rfc ? String(f.rfc).toUpperCase().replace(/\s/g, '') : null, fondeos: 0, fondeo: 0, comision: 0, iva: 0 }; por.set(f.empresa_id, e); }
    e.fondeos += 1; e.fondeo += Number(f.fondeo) || 0; e.comision += Number(f.comision) || 0; e.iva += Number(f.iva) || 0;
  }
  const resumen = [...por.values()].map(e => ({
    ...e, fondeo: round2(e.fondeo), comision: round2(e.comision), iva: round2(e.iva), total: round2(e.comision + e.iva),
    falta: [!e.rfc ? 'RFC' : (!rfcValido(e.rfc) ? 'RFC válido' : null)].filter(Boolean),
  })).sort((a, b) => a.empresa.localeCompare(b.empresa, 'es'));
  const t = k => round2(resumen.reduce((s, e) => s + e[k], 0));
  const fechas = detalle.map(f => f.fecha_abono).filter(Boolean).sort();
  return { resumen, totales: { empresas: resumen.length, fondeos: resumen.reduce((s, e) => s + e.fondeos, 0), fondeo: t('fondeo'), comision: t('comision'), iva: t('iva'), total: t('total'), deposito_desde: fechas[0] || null, deposito_hasta: fechas[fechas.length - 1] || null } };
}

/* ---------- Contabilidad por calendario (igual que el Registro contable de POS Settlement) ---------- */
const NOMBRE_MES = m => MESES[m - 1] || '';
const pad = n => String(n).padStart(2, '0');

/* Semanas contables del mes: 1-10, 11-17, 18-24 y 25-fin (mismo corte que POS). mes: 1..12. */
function semanasDelMes(anio, mes) {
  const ult = new Date(Date.UTC(anio, mes, 0)).getUTCDate();
  const d = n => `${anio}-${pad(mes)}-${pad(n)}`;
  return [{ semana: 1, desde: d(1), hasta: d(10) }, { semana: 2, desde: d(11), hasta: d(17) }, { semana: 3, desde: d(18), hasta: d(24) }, { semana: 4, desde: d(25), hasta: d(ult) }];
}
const periodoTxt = (s, mes, anio) => `${Number(s.desde.slice(8, 10))} – ${Number(s.hasta.slice(8, 10))} ${NOMBRE_MES(mes).toUpperCase()} ${anio}`;
const diasEntre = (a, b) => Math.round((Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10)) - Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10))) / 86400000);

/* Filtros del registro: empresa, unidad de negocio, tipo de operación y «datos fiscales incompletos» (lo que en POS es «No identificada»). */
const TIPOS_OP = ['DISPERSA', 'POST_FONDEO'];
function limpiarFiltros(q) {
  q = q || {}; const n = v => { const x = parseInt(v, 10); return Number.isFinite(x) && x > 0 ? x : null; };
  return { empresa: n(q.empresa), un: n(q.un), tipo: TIPOS_OP.includes(String(q.tipo || '').toUpperCase()) ? String(q.tipo).toUpperCase() : null, fiscal: q.fiscal === 'incompleto' ? 'incompleto' : null };
}
const textoFiltros = (f, nombres) => {
  const x = []; if (f.empresa) x.push('Empresa: ' + ((nombres && nombres.empresa) || f.empresa)); if (f.un) x.push('Unidad de negocio: ' + ((nombres && nombres.un) || f.un));
  if (f.tipo) x.push(f.tipo === 'POST_FONDEO' ? 'Post fondeo' : 'Dispersa'); if (f.fiscal) x.push('Datos fiscales incompletos'); return x.length ? x.join(' · ') : 'Sin filtros';
};

/* El registro de un rango de fechas de depósito: lo cobrado y ya ASIGNADO, por fondeo, por día y empresa, y por empresa (a quién se factura). */
async function tienePostFondeo(db) {   // Post fondeo (tipo de operación y fecha de cobro) puede no existir todavía en esta base
  const n = (await db.query("select count(*)::int n from information_schema.columns where table_schema = 'cards' and table_name = 'fondeos' and column_name in ('tipo_operacion', 'comision_cobrada_fecha')")).rows[0].n;
  return n === 2;
}
async function registro(db, desde, hasta, filtros) {
  const f = limpiarFiltros(filtros), vals = [desde, hasta], pf = await tienePostFondeo(db); let extra = '';
  if (f.empresa) { vals.push(f.empresa); extra += ` and f.empresa_id = $${vals.length}`; }
  if (f.un) { vals.push(f.un); extra += ` and (case when e.nivel = 'UN' then e.id when e.nivel = 'TARJETA' and p.nivel = 'UN' then p.id end) = $${vals.length}`; }
  if (f.tipo && pf) { vals.push(f.tipo); extra += ` and f.tipo_operacion = $${vals.length}`; }
  const fechaExpr = pf ? "(case when f.tipo_operacion = 'POST_FONDEO' then f.comision_cobrada_fecha else f.fecha end)" : 'f.fecha';
  const cuando = pf ? "((f.tipo_operacion = 'DISPERSA' and f.fecha between $1 and $2) or (f.tipo_operacion = 'POST_FONDEO' and f.comision_cobrada_fecha between $1 and $2))" : 'f.fecha between $1 and $2';
  const rows = (await db.query(
    `select f.id, f.folio, ${fechaExpr}::text as fecha_abono, (f.validado_at at time zone 'America/Mexico_City')::date::text as fecha_asignacion,
            f.empresa_id, emp.nombre as empresa, emp.nombre_comercial as comercial, emp.nombre as razon_social, emp.referencia as rfc, e.nombre as destino,
            (case when e.nivel = 'UN' then e.nombre when e.nivel = 'TARJETA' and p.nivel = 'UN' then p.nombre end) as unidad,
            f.fondeo, f.comision, f.iva, f.comision_pct, f.iva_pct, f.monto_recibido, ${pf ? 'f.tipo_operacion' : "'DISPERSA'::text"} as tipo_operacion
       from cards.fondeos f join cards.entidades emp on emp.id = f.empresa_id join cards.entidades e on e.id = f.entidad_id left join cards.entidades p on p.id = e.parent_id
      where f.estatus = 'ASIGNADO' and ${cuando}${extra}
      order by 3, emp.nombre, f.id`, vals)).rows;
  let detalle = rows.map(r => ({ ...r, fondeo: Number(r.fondeo), comision: Number(r.comision), iva: Number(r.iva), comision_pct: Number(r.comision_pct), iva_pct: Number(r.iva_pct), monto_recibido: r.monto_recibido == null ? null : Number(r.monto_recibido) }));
  if (f.fiscal) detalle = detalle.filter(d => !rfcValido(d.rfc));
  const r = resumir(detalle);
  const dias = new Map();
  for (const d of detalle) {
    const k = d.fecha_abono + '|' + d.empresa_id; let x = dias.get(k);
    if (!x) { x = { fecha: d.fecha_abono, empresa_id: d.empresa_id, empresa: d.empresa, rfc: d.rfc, fondeos: 0, fondeo: 0, comision: 0, iva: 0 }; dias.set(k, x); }
    x.fondeos += 1; x.fondeo += d.fondeo; x.comision += d.comision; x.iva += d.iva;
  }
  const porDia = [...dias.values()].map(x => ({ ...x, fondeo: round2(x.fondeo), comision: round2(x.comision), iva: round2(x.iva), total: round2(x.comision + x.iva) }));
  return { desde, hasta, filtros: f, detalle, porDia, resumen: r.resumen, totales: r.totales };
}

/* Cifras de una semana (o de cualquier rango) sin filtros: lo que se factura. */
async function cifrasRango(db, desde, hasta) {
  const r = await registro(db, desde, hasta, {});
  const t = r.totales; return { fondeos: t.fondeos, empresas: t.empresas, fondeo: t.fondeo, comision: t.comision, iva: t.iva, total_facturar: t.total, resumen: r.resumen, sin_rfc: r.resumen.filter(e => e.falta.length).length };
}

/* Estado de una semana. `guardada` = fila de cards.cortes_contables (si ya se envió). */
function estadoSemana(s, hoy, guardada, cifras) {
  if (guardada && guardada.estado === 'Enviado') return 'Enviado';
  if (s.desde > hoy) return 'Aún no cierra';
  if (s.hasta >= hoy) return 'En curso';
  return cifras && cifras.fondeos === 0 ? 'Sin movimientos' : 'Pendiente';
}

/* El mes con sus cuatro semanas: lo ya enviado muestra lo enviado; si después cambió (p. ej. se asignó un fondeo tarde), se avisa. */
async function mes(db, anio, m, hoy) {
  const guardadas = (await db.query('select anio, mes, semana, fondeos, empresas, fondeo::float8 fondeo_n, comision::float8 comision_n, iva::float8 iva_n, total_facturar::float8 total_n, estado, enviado_at, enviado_por, enviado_a from cards.cortes_contables where anio = $1 and mes = $2', [anio, m])).rows;
  const mensual = guardadas.find(g => g.semana === 0) || null;
  const out = [];
  for (const s of semanasDelMes(anio, m)) {
    const g = guardadas.find(x => x.semana === s.semana) || null;
    const vivas = s.desde <= hoy ? await cifrasRango(db, s.desde, s.hasta) : null;
    const enviada = g && g.estado === 'Enviado';
    const totales = enviada ? { fondeos: g.fondeos, empresas: g.empresas, fondeo: g.fondeo_n, comision: g.comision_n, iva: g.iva_n, total_facturar: g.total_n } : vivas && { fondeos: vivas.fondeos, empresas: vivas.empresas, fondeo: vivas.fondeo, comision: vivas.comision, iva: vivas.iva, total_facturar: vivas.total_facturar };
    const cambio = enviada && vivas ? round2(vivas.total_facturar - g.total_n) : 0;
    out.push({ ...s, periodo: periodoTxt(s, m, anio), totales, estado: estadoSemana(s, hoy, g, vivas), enviado_at: g ? g.enviado_at : null, enviado_por: g ? g.enviado_por : null, enviado_a: g ? g.enviado_a : null, cambio_despues: cambio, sin_rfc: vivas ? vivas.sin_rfc : 0 });
  }
  const sum = k => round2(out.reduce((a, x) => a + ((x.totales && x.totales[k]) || 0), 0));
  return { anio, mes: m, semanas: out, total_mes: { fondeos: sum('fondeos'), fondeo: sum('fondeo'), comision: sum('comision'), iva: sum('iva'), total_facturar: sum('total_facturar') },
    mensual: mensual ? { enviado_at: mensual.enviado_at, enviado_por: mensual.enviado_por, enviado_a: mensual.enviado_a } : null };
}

/* Guarda lo que se envió (semana 1..4) o el resumen mensual (semana 0). */
async function guardarEnvio(db, { anio, mes: m, semana, desde, hasta, cifras, quien, a, messageId }) {
  await db.query(`insert into cards.cortes_contables(anio, mes, semana, periodo_desde, periodo_hasta, fondeos, empresas, fondeo, comision, iva, total_facturar, estado, enviado_at, enviado_por, enviado_a, message_id)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'Enviado',now(),$12,$13,$14)
    on conflict (anio, mes, semana) do update set periodo_desde=excluded.periodo_desde, periodo_hasta=excluded.periodo_hasta, fondeos=excluded.fondeos, empresas=excluded.empresas, fondeo=excluded.fondeo, comision=excluded.comision, iva=excluded.iva,
      total_facturar=excluded.total_facturar, estado='Enviado', enviado_at=now(), enviado_por=excluded.enviado_por, enviado_a=excluded.enviado_a, message_id=excluded.message_id`,
    [anio, m, semana, desde, hasta, cifras.fondeos, cifras.empresas, cifras.fondeo, cifras.comision, cifras.iva, cifras.total_facturar, quien || 'sistema', a || null, messageId || null]);
}

/* Qué le toca enviar solo al sistema (como el de POS): cada semana al día hábil siguiente de cerrar (la 4 el mismo último día del mes) y el resumen del mes el día 1.
   Solo mira lo que cerró hace pocos días, para no mandar de golpe todo el pasado el primer día que se prende; y no manda semanas sin movimientos. */
const VENTANA_DIAS = 3;
async function pendientesDeEnvio(db, hoy) {
  const [y, m, d] = hoy.split('-').map(Number); const mesAnt = m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 };
  const out = { semanas: [], mensual: null };
  for (const c of [mesAnt, { y, m }]) {
    const enviadas = (await db.query("select semana from cards.cortes_contables where anio = $1 and mes = $2 and estado = 'Enviado'", [c.y, c.m])).rows.map(r => r.semana);
    for (const s of semanasDelMes(c.y, c.m)) {
      const cierra = s.semana === 4 ? s.hasta <= hoy : s.hasta < hoy;
      if (!cierra || diasEntre(s.hasta, hoy) > VENTANA_DIAS || enviadas.includes(s.semana)) continue;
      const cifras = await cifrasRango(db, s.desde, s.hasta);
      if (cifras.fondeos > 0) out.semanas.push({ anio: c.y, mes: c.m, ...s, cifras });
    }
    if (c === mesAnt && d <= VENTANA_DIAS && !enviadas.includes(0)) {
      const sem = []; for (const s of semanasDelMes(c.y, c.m)) sem.push({ ...s, cifras: await cifrasRango(db, s.desde, s.hasta) });
      if (sem.some(s => s.cifras.fondeos > 0)) out.mensual = { anio: c.y, mes: c.m, semanas: sem };
    }
  }
  return out;
}

/* Excel de Cards con la misma plantilla de marca que los de POS (buildPolipayXLSX): banda POLIPAY, título, rango, encabezados azules,
   montos en pesos, renglón TOTAL y pie. */
const mxn = (header, width) => ({ header, width, numFmt: 'mxn' });
const col = (header, width, align) => ({ header, width, align });
const PIE = 'Polipay Cards Settlement · BSO · Todas las cifras en MXN   ·   Solo fondeos asignados, por fecha de depósito (post fondeo: la del cobro)';
const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;
const generado = () => 'Generado ' + new Intl.DateTimeFormat('es-MX', { timeZone: 'America/Mexico_City', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date());

function hojaFacturacion(resumen, t) {
  return { name: 'Facturación',
    columns: [col('Razón social a facturar', 40), col('RFC', 18), col('Empresa', 30), col('Fondeos', 10, 'center'), mxn('Fondeo neto', 18), mxn('Comisión', 15), mxn('IVA', 14), mxn('Total a facturar', 18), col('Datos por completar', 24)],
    rows: resumen.map(e => [e.razon_social || e.empresa, e.rfc || '', e.empresa, e.fondeos, e.fondeo, e.comision, e.iva, e.total, (e.falta || []).join(', ')]),
    total: ['TOTAL', '', '', t.fondeos || 0, t.fondeo || 0, t.comision || 0, t.iva || 0, t.total || 0, ''] };
}
/* Detalle por fondeo; `conUnidad` agrega la unidad de negocio (los cortes anteriores no la guardaban). */
function hojaDetalle(detalle, conUnidad) {
  const u = x => (conUnidad ? [x] : []);
  const suma = f => round2(detalle.reduce((a, d) => a + (Number(f(d)) || 0), 0));
  return { name: 'Detalle',
    columns: [col('Fecha de depósito', 18, 'center'), col('Operación', 14), col('Empresa', 30), col('Razón social', 40), col('RFC', 18), ...u(col('Unidad de negocio', 26)), col('Folio', 18), col('Destino', 32), col('Fecha de asignación', 19, 'center'), mxn('Fondeo neto', 18), { header: '% comisión', width: 12, numFmt: '0.00##', align: 'center' }, mxn('Comisión', 15), { header: '% IVA', width: 9, numFmt: '0.##', align: 'center' }, mxn('IVA', 14), mxn('Total comisión + IVA', 21)],
    rows: detalle.map(d => [d.fecha_abono || '', d.tipo_operacion === 'POST_FONDEO' ? 'Post fondeo' : 'Dispersa', d.empresa, d.razon_social || d.empresa, d.rfc || '', ...u(d.unidad || ''), d.folio, d.destino, d.fecha_asignacion || '', d.fondeo, d.comision_pct, d.comision, d.iva_pct, d.iva, round2(d.comision + d.iva)]),
    total: ['TOTAL', '', '', '', '', ...u(''), '', '', '', suma(d => d.fondeo), '', suma(d => d.comision), '', suma(d => d.iva), suma(d => d.comision + d.iva)] };
}

/* Libro del registro contable de un rango: lo que se factura por empresa, el movimiento por día y el detalle por fondeo. */
function libroRegistro(r, titulo, filtroTxt) {
  const t = r.totales || {};
  return {
    title: `${titulo || 'Registro contable'} · Cards · Comisiones cobradas e IVA`,
    meta: `Rango: ${fechaLarga(r.desde)}   →   ${fechaLarga(r.hasta)}   ·   ${plural(t.empresas || 0, 'empresa', 'empresas')} · ${plural(t.fondeos || 0, 'fondeo', 'fondeos')}${filtroTxt ? '   ·   ' + filtroTxt : ''}   ·   ${generado()}`,
    footer: PIE,
    sheets: [
      hojaFacturacion(r.resumen, t),
      { name: 'Por día',
        columns: [col('Fecha de depósito', 18, 'center'), col('Empresa', 34), col('RFC', 18), col('Fondeos', 10, 'center'), mxn('Fondeo neto', 18), mxn('Comisión', 15), mxn('IVA', 14), mxn('Total comisión + IVA', 21)],
        rows: r.porDia.map(d => [d.fecha, d.empresa, d.rfc || '', d.fondeos, d.fondeo, d.comision, d.iva, d.total]),
        total: ['TOTAL', '', '', t.fondeos || 0, t.fondeo || 0, t.comision || 0, t.iva || 0, t.total || 0] },
      hojaDetalle(r.detalle, true),
    ],
  };
}

const tituloCorte = c => `Corte al ${fechaLarga(String(c.fecha_corte).slice(0, 10))}`;
const textoDepositos = t => !t || !t.deposito_desde ? 'sin depósitos' : t.deposito_desde === t.deposito_hasta ? `depósitos del ${fechaCorta(t.deposito_desde)}` : `depósitos del ${fechaCorta(t.deposito_desde)} al ${fechaCorta(t.deposito_hasta)}`;

/* Libro de un corte acumulado anterior: lo que se factura por empresa y el detalle por fondeo (con su fecha de depósito). */
function libroCorte(corte) {
  const t = corte.totales || {};
  return {
    title: `Corte de comisiones · Cards · ${tituloCorte(corte)}`,
    meta: `${textoDepositos(t).replace(/^d/, 'D').replace(/^s/, 'S')}   ·   ${plural(t.empresas || 0, 'empresa', 'empresas')} · ${plural(t.fondeos || 0, 'fondeo', 'fondeos')}   ·   ${generado()}`,
    footer: PIE,
    sheets: [hojaFacturacion(corte.resumen || [], t), hojaDetalle(corte.detalle || [], false)],
  };
}

module.exports = { MESES, fechaLarga, fechaCorta, rfcValido, resumir, tituloCorte, textoDepositos, libroCorte,   // libroCorte y tituloCorte: solo para ver los cortes acumulados anteriores
  semanasDelMes, periodoTxt, nombreMes: NOMBRE_MES, diasEntre, limpiarFiltros, textoFiltros, registro, cifrasRango, estadoSemana, mes, guardarEnvio, tienePostFondeo, pendientesDeEnvio, libroRegistro, VENTANA_DIAS };
