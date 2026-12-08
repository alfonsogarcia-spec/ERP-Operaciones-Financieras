/* lib/solicitudes/muse-simulado.js — «Muse» simulado para probar el asistente sin llave ni internet.
   Habla el mismo formato que la API (chat completions con tool_calls) y decide solo a partir de la conversación, como lo haría el modelo real: detecta el tipo de solicitud
   por palabras clave, llama a las funciones del servidor, extrae datos con reglas simples ("Etiqueta: valor", correos, RFC, CLABE, teléfonos, opciones) y pregunta lo que falta.
   NO es inteligencia: sirve para probar el ciclo completo (funciones, alcance, bitácora, pantalla). Activación: ASISTENTE_PROVEEDOR=simulado (nunca corre en producción). */
'use strict';

const nrm = s => String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const soloTexto = s => nrm(s).replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

const REGLAS = [
  ['cambio_clabe', /clabe|cuenta de liquidacion|cambiar (la )?cuenta/],
  ['cambio_condiciones', /condicion|\btasas?\b|comision/],
  ['cambio_datos_sub', /(cambi|actualiz|modific)\w* .*(datos|razon social|domicilio|telefono|correo)/],
  ['alta_subafiliado', /sub ?(comercio|afiliad)|sucursal/],
  ['usuario_suite', /usuario|suite|acceso a la plataforma|contrasena/],
  ['alta_afiliacion', /afiliacion|comercio nuevo|dar de alta (un|mi) comercio/],
];
const detectarTipo = texto => { const t = nrm(texto); const r = REGLAS.find(([, re]) => re.test(t)); return r ? r[0] : null; };

const respuesta = m => ({ choices: [{ index: 0, message: { role: 'assistant', content: null, ...m } }] });
let n = 0;
const llamada = (name, args) => respuesta({ tool_calls: [{ id: `sim_${Date.now().toString(36)}_${++n}`, type: 'function', function: { name, arguments: JSON.stringify(args || {}) } }] });
let nombreActual = '';   // primer nombre de quien conversa (sale del mensaje de sistema; llamar() es síncrono, no se cruza entre peticiones)
const decir = texto => respuesta({ content: texto });

function aplanar(campos) { return (campos.secciones || []).flatMap(s => s.campos || []); }

function valorDe(c, crudo) {
  const v = String(crudo).trim();
  if (['select', 'radio', 'banco', 'afiliacion'].includes(c.tipo) && c.opciones) { const o = c.opciones.find(x => nrm(x) === nrm(v)) || c.opciones.find(x => nrm(v).includes(nrm(x)) || nrm(x).includes(nrm(v))); return o || v; }
  if (c.tipo === 'checkbox_group' && c.opciones) return v.split(/[,;]|\sy\s/).map(x => x.trim()).map(x => c.opciones.find(o => nrm(o) === nrm(x)) || x).filter(Boolean);
  return v;
}

// Datos que se pueden sacar del texto nuevo. `pendientes` = llaves que aún faltan (se prefieren al asignar).
function extraer(campos, texto, g, ctx) {
  // Los campos que aparecen después (según lo ya capturado) llegan en g.faltantes aunque campos_del_tipo se haya pedido antes.
  const pend = new Set(g && Array.isArray(g.faltantes) ? g.faltantes.map(f => f.key) : aplanar(campos).filter(c => c.requerido && c.visible_ahora !== false).map(c => c.key));
  const todos = aplanar(campos).filter(c => c.visible_ahora !== false || pend.has(c.key));
  const out = {};
  const libre = (pred) => todos.find(c => pred(c) && !(c.key in out) && pend.has(c.key)) || todos.find(c => pred(c) && !(c.key in out));
  // 1) «Etiqueta: valor», una por línea
  for (const linea of String(texto).split(/\n/)) {
    const m = linea.match(/^\s*(.{2,120}?)\s*→\s*(.+?)\s*$/) || linea.match(/^\s*([^:=]{2,80}?)\s*[:=]\s*(.+?)\s*$/); if (!m) continue;   // «Etiqueta → valor» (botones del chat) o «Etiqueta: valor»
    const et = soloTexto(m[1]);
    const c = libre(x => soloTexto(x.label) === et || x.key === et.replace(/ /g, '_')) || libre(x => et.length >= 5 && (soloTexto(x.label).startsWith(et) || et.startsWith(soloTexto(x.label))));
    if (c) out[c.key] = valorDe(c, m[2]);
  }
  const t = String(texto);
  // 2) datos con formato propio
  for (const e of t.match(/[^\s@,;:]+@[^\s@,;:]+\.[^\s@,;:]+/g) || []) { const c = libre(x => x.tipo === 'email'); if (c) out[c.key] = e.toLowerCase(); }
  for (const r of t.match(/\b[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}\b/gi) || []) { const c = libre(x => x.tipo === 'rfc'); if (c) out[c.key] = r.toUpperCase(); }
  for (const r of t.match(/\b[A-Z]{4}\d{6}[HMX][A-Z]{5}[A-Z0-9]\d\b/gi) || []) { const c = libre(x => x.tipo === 'curp'); if (c) out[c.key] = r.toUpperCase(); }
  for (const cl of t.match(/\b\d{18}\b/g) || []) { const c = libre(x => x.tipo === 'clabe'); if (c) out[c.key] = cl; }
  const sinClabes = t.replace(/\b\d{18}\b/g, ' ');
  for (const tel of sinClabes.match(/\b\d{10}\b/g) || []) { const c = libre(x => x.tipo === 'tel'); if (c) out[c.key] = tel; }
  if (/c\.?\s?p\.?\b|codigo postal/i.test(nrm(t))) { const cp = sinClabes.match(/\b\d{5}\b/); const c = cp && libre(x => x.tipo === 'cp'); if (c) out[c.key] = cp[0]; }
  const afs = ((ctx && ctx.afiliaciones) || []).map(a => String(a.numero));
  for (const a of afs) if (t.includes(a)) { const c = libre(x => x.tipo === 'afiliacion'); if (c) out[c.key] = a; }
  // 3) opciones nombradas en el texto
  const nt = nrm(t);
  for (const c of todos) {
    if (c.key in out || !pend.has(c.key) || !c.opciones) continue;
    if (['select', 'radio'].includes(c.tipo)) { const o = c.opciones.find(x => nrm(x).length > 3 && nt.includes(nrm(x))); if (o) out[c.key] = o; }
    else if (c.tipo === 'checkbox_group') { const os = c.opciones.filter(x => nt.includes(nrm(x))); if (os.length) out[c.key] = os; }
  }
  // 4) una sola cosa pendiente y una respuesta corta de texto: es esa
  if (!Object.keys(out).length && pend.size === 1 && !/[:=→]/.test(t) && t.trim().length && t.trim().length <= 200) {
    const c = todos.find(x => pend.has(x.key) && ['text', 'textarea', 'tel', 'email'].includes(x.tipo)); if (c) out[c.key] = t.trim();
  }
  return out;
}

const marca = (c, g) => `• ${c.label}${c.opciones ? ` (${c.opciones.slice(0, 8).join(' / ')})` : ''}${c.ayuda ? ` — ${c.ayuda}` : ''}`;

function preguntar(g, campos, ctx) {
  const mapa = Object.fromEntries(aplanar(campos).map(c => [c.key, c]));
  const partes = [];
  if (g && g.ok === false && g.error && !g.errores) partes.push(g.error);
  const errs = { ...(g && g.errores), ...(g && g.errores_negocio) };
  if (Object.keys(errs).length) partes.push('Revisa esto: ' + Object.entries(errs).map(([k, m]) => `${(mapa[k] || { label: k }).label}: ${m}`).join(' · '));
  const faltan = g && Array.isArray(g.faltantes) ? g.faltantes : aplanar(campos).filter(c => c.requerido && c.visible_ahora !== false).map(c => ({ key: c.key }));
  if (!faltan.length && g && g.ok) {
    partes.push(`${nombreActual ? '¡Listo, ' + nombreActual + '! ' : ''}Ya tengo lo necesario para «${campos.nombre || campos.tipo}». Revisa el borrador y pulsa «Revisar y enviar»; yo no puedo enviarlo.`);
    if (g.docs_pendientes && g.docs_pendientes.length) partes.push('Antes de enviar sube estos documentos en la pantalla de la solicitud: ' + g.docs_pendientes.join(', ') + '.');
  } else {
    const pri = faltan.slice(0, 3).map(f => mapa[f.key] || { label: f.label || f.key });
    if (g && g.ok) partes.push(`Anoté ${(g.guardados || []).length ? 'lo que me diste' : 'tus datos'}${nombreActual ? ', ' + nombreActual : ''}.`);
    if (campos.nota_critica) partes.push(campos.nota_critica);
    partes.push('Para seguir necesito:\n' + pri.map(c => marca(c)).join('\n'));
    if (faltan.length > 3) partes.push(`(Después sigo con ${faltan.length - 3} dato(s) más.)`);
    void ctx;
  }
  return partes.join('\n');
}

// Busca la última respuesta de una función en la conversación.
function resultado(msgs, nombre) {
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'tool' && msgs[i].name === nombre) { try { return { i, r: JSON.parse(msgs[i].content) }; } catch (_e) { return null; } }
  return null;
}

async function llamar({ messages }) {
  const sis = (messages || []).find(m => m.role === 'system'), mn = sis && String(sis.content || '').match(/Hablas con (.+?) \(/);
  nombreActual = mn && mn[1] && mn[1] !== 'el usuario' ? mn[1].trim().split(/\s+/)[0] : '';
  const msgs = (messages || []).filter(m => m.role !== 'system');
  const ult = msgs[msgs.length - 1]; if (!ult) return decir('Hola. ¿Qué necesitas pedir?');
  const usuarios = msgs.filter(m => m.role === 'user').map(m => m.content);
  const ctx = resultado(msgs, 'contexto_cliente'), campos = resultado(msgs, 'campos_del_tipo'), guard = resultado(msgs, 'guardar_borrador');
  const tipo = (campos && campos.r.tipo) || detectarTipo(usuarios.join('\n'));
  const idGrupo = ctx && ctx.r && ctx.r.grupo_actual ? ctx.r.grupo_actual.id_grupo : undefined;

  if (ult.role === 'user') {
    if (!campos || !campos.r.tipo) {
      if (!tipo) return decir('Cuéntame qué necesitas pedir. Puedo ayudarte con: alta de un sub afiliado, alta de una afiliación nueva, un usuario en Suite, o un cambio de datos, de condiciones comerciales o de la CLABE de liquidación.');
      return ctx ? llamada('campos_del_tipo', { tipo }) : llamada('contexto_cliente', {});
    }
    const desde = guard ? guard.i : -1;
    const nuevo = msgs.slice(desde + 1).filter(m => m.role === 'user').map(m => m.content).join('\n');
    const datos = extraer(campos.r, nuevo, guard && guard.r, ctx && ctx.r);
    if (Object.keys(datos).length) return llamada('guardar_borrador', { tipo: campos.r.tipo, datos, ...(idGrupo ? { id_grupo: idGrupo } : {}) });
    return decir((guard ? 'No pude identificar ese dato. ' : '') + preguntar(guard && guard.r, campos.r, ctx && ctx.r));
  }

  // la última vuelta fue una función
  if (ult.name === 'contexto_cliente') {
    if (!tipo) return decir('Cuéntame qué necesitas pedir: alta de sub afiliado, afiliación nueva, usuario en Suite o un cambio de datos, condiciones o CLABE.');
    return llamada('campos_del_tipo', { tipo });
  }
  if (ult.name === 'campos_del_tipo') {
    let r; try { r = JSON.parse(ult.content); } catch (_e) { r = {}; }
    if (!r.ok && r.error) return decir(r.error);
    const datos = extraer(r, usuarios.join('\n'), null, ctx && ctx.r);
    if (Object.keys(datos).length) return llamada('guardar_borrador', { tipo: r.tipo, datos, ...(idGrupo ? { id_grupo: idGrupo } : {}) });
    return decir(`${nombreActual ? 'Con gusto, ' + nombreActual + ': te ayudo' : 'Con gusto te ayudo'} con «${r.nombre || r.tipo}».\n` + preguntar(null, r, ctx && ctx.r));
  }
  if (ult.name === 'guardar_borrador' || ult.name === 'ver_borrador') {
    let g; try { g = JSON.parse(ult.content); } catch (_e) { g = null; }
    return decir(preguntar(g, (campos && campos.r) || {}, ctx && ctx.r));
  }
  return decir('¿Qué necesitas pedir?');
}

module.exports = { proveedor: { nombre: 'simulado', modelo: 'muse-simulado', llamar }, detectarTipo, extraer };
