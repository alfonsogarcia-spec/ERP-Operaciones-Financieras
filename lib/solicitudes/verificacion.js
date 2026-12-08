/* lib/solicitudes/verificacion.js — Portal de solicitudes: la comprobación automática que se le pone enfrente a quien valida.
   Compara lo que PIDIÓ el cliente con lo que Operación DIJO que ejecutó y revisa lo que se puede revisar sin abrir nada más (datos completos, confirmaciones, documentos, alertas de POS).
   No decide por nadie: solo le ahorra la lectura. Quien valida sigue siendo una persona (Coordinación, y Dirección si aplica) y la firma sigue siendo suya.
   Cada renglón: { estado: 'ok' | 'revisar' | 'falla' | 'info', texto }.
     · falla    → algo que impide validar bien (datos de Operación incompletos, una confirmación en «No», documentos que faltan);
     · revisar  → algo que conviene mirar (lo ejecutado no coincide con lo pedido, hay alertas de POS);
     · ok / info → todo en orden / dato de contexto. */
'use strict';
const V = require('./validar.js');
const F = require('./flujo.js');

const norm = s => String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const lista = v => (Array.isArray(v) ? v : V.vacio(v) ? [] : String(v).split(/[\n,;]+/)).map(x => String(x).trim()).filter(Boolean);
const txt = v => lista(v).join(', ') || '—';

// Lo pedido contra lo ejecutado, por tipo de solicitud. `modo`: 'conjunto' (mismas opciones), 'contiene' (lo ejecutado menciona lo pedido).
const COMPARAR = {
  alta_afiliacion: [{ etiqueta: 'Modalidad de activación', pedido: 'modalidad', ejecutado: 'modalidad_confirmada', modo: 'conjunto' }],
  usuario_suite: [
    { etiqueta: 'Perfil', pedido: 'perfil', ejecutado: 'perfil_asignado', modo: 'contiene', cuando: d => d.tipo_solicitud !== 'Baja de usuario' },
    { etiqueta: 'Usuario', pedido: 'usuario_email', ejecutado: 'usuario_creado', modo: 'contiene' },
  ],
};
// Confirmaciones de Operación que deben traer el valor indicado: si dicen otra cosa, no se puede validar.
const CONFIRMA = {
  alta_afiliacion: [{ key: 'prueba', ok: 'Exitosa', etiqueta: 'Transacción de prueba' }],
  usuario_suite: [{ key: 'credencial_entregada', ok: 'Sí', etiqueta: 'Credencial entregada por un canal seguro' }],
  cambio_datos_sub: [{ key: 'cambio_ejecutado', ok: 'Sí', etiqueta: 'Cambio ejecutado' }, { key: 'afil_no_afectada', ok: 'Sí', etiqueta: 'La afiliación principal no se afectó' }],
  cambio_condiciones: [{ key: 'cambio_ejecutado', ok: 'Sí', etiqueta: 'Cambio ejecutado en la afiliación principal' }, { key: 'herencia', ok: 'Sí', etiqueta: 'Herencia verificada en los sub afiliados' }],
  cambio_clabe: [{ key: 'catalogo_actualizado', ok: 'Sí', etiqueta: 'CLABE actualizada en el catálogo de cuentas de liquidación' }],
};

/* `s` = solicitud (ejecutada_por, validada_por, direccion_por, requiere_direccion, alertas); `todo` = datos de todas las etapas juntos;
   `docs` = { cliente:[…], comercial:[…] } nombres de los documentos requeridos que faltan. Devuelve { items, falla, revisar, limpia }. */
function verificar(t, s, todo, docs) {
  const items = [];
  const falta = F.faltantes(t, 'operacion', todo); const fmt = F.erroresFormato(t, 'operacion', todo);
  if (falta.length) items.push({ estado: 'falla', texto: `Faltan ${falta.length} dato(s) de Operación: ${falta.map(x => x.label).join('; ')}.` });
  for (const m of Object.values(fmt)) items.push({ estado: 'falla', texto: m });
  if (!falta.length && !Object.keys(fmt).length) items.push({ estado: 'ok', texto: 'Los datos de Operación están completos.' });

  for (const c of CONFIRMA[t.id] || []) {
    const v = todo[c.key]; if (V.vacio(v)) continue;           // si falta, ya salió arriba
    items.push(v === c.ok ? { estado: 'ok', texto: `${c.etiqueta}: ${v}.` } : { estado: 'falla', texto: `${c.etiqueta}: «${v}» (debería ser «${c.ok}»).` });
  }

  for (const c of COMPARAR[t.id] || []) {
    if (c.cuando && !c.cuando(todo)) continue;
    const p = lista(todo[c.pedido]), e = lista(todo[c.ejecutado]); if (!p.length || !e.length) continue;
    const np = p.map(norm), ne = e.map(norm);
    const coincide = c.modo === 'conjunto' ? np.length === ne.length && np.every(x => ne.includes(x)) : np.every(x => ne.some(y => y.includes(x) || x.includes(y)));
    items.push(coincide ? { estado: 'ok', texto: `${c.etiqueta}: lo ejecutado coincide con lo pedido (${txt(p)}).` } : { estado: 'revisar', texto: `${c.etiqueta}: pidió «${txt(p)}» y se ejecutó «${txt(e)}».` });
  }

  const faltaDocs = [...((docs && docs.cliente) || []), ...((docs && docs.comercial) || [])];
  if (faltaDocs.length) items.push({ estado: 'falla', texto: `Faltan documentos requeridos: ${faltaDocs.join('; ')}.` });
  const alertas = Array.isArray(s.alertas) ? s.alertas : [];
  if (alertas.length) items.push({ estado: 'revisar', texto: `POS dejó ${alertas.length} alerta(s) al enviar o liberar: ${alertas.join(' · ')}` });

  // Contexto de la firma (no cuenta como falla ni como revisión).
  if (s.ejecutada_por) items.push({ estado: 'info', texto: `Ejecutó: ${s.ejecutada_por}.` });
  if (s.requiere_direccion) items.push({ estado: 'info', texto: `Requiere firma de la Dirección${s.direccion_por ? ' (ya firmó)' : ''}${s.validada_por ? ' · Coordinación ya validó' : ''}.` });
  const falla = items.filter(x => x.estado === 'falla').length, revisar = items.filter(x => x.estado === 'revisar').length;
  return { items, falla, revisar, limpia: falla === 0 && revisar === 0 };
}

module.exports = { verificar, COMPARAR, CONFIRMA };
