'use strict';
// Flujo de validación del portal de solicitudes: firmas y segregación (misma lógica en API y pantalla) y comprobación automática para quien valida.
const test = require('node:test');
const assert = require('node:assert');
const F = require('../lib/solicitudes/flujo.js');
const CAT = require('../lib/solicitudes/catalogo.js');
const VER = require('../lib/solicitudes/verificacion.js');

const sol = (o) => ({ estado: 'validacion', requiere_direccion: false, ejecutada_por: 'op@x', validada_por: null, direccion_por: null, ...o });

test('firmaDe: Coordinación firma como coordinación; Dirección firma como dirección solo si la solicitud la requiere', () => {
  assert.strictEqual(F.firmaDe(sol(), 'coordinacion', 'co@x').slot, 'coordinacion');
  assert.strictEqual(F.firmaDe(sol({ requiere_direccion: true }), 'direccion', 'di@x').slot, 'direccion');
  assert.strictEqual(F.firmaDe(sol({ requiere_direccion: false }), 'direccion', 'di@x').slot, 'coordinacion');
  assert.strictEqual(F.firmaDe(sol({ requiere_direccion: true, validada_por: 'co@x' }), 'admin', 'ad@x').slot, 'direccion');
});

test('firmaDe: quien ejecutó no valida; las dos firmas son de personas distintas; una firma ya dada no se repite', () => {
  assert.deepStrictEqual(F.firmaDe(sol(), 'coordinacion', 'op@x').conflictos, ['quien ejecutó la solicitud no puede validarla']);
  assert.strictEqual(F.firmaDe(sol({ requiere_direccion: true, validada_por: 'co@x' }), 'direccion', 'co@x').conflictos.length, 1);
  assert.ok(F.firmaDe(sol({ requiere_direccion: true, direccion_por: 'di@x' }), 'coordinacion', 'di@x').conflictos[0].includes('otra persona'));
  assert.ok(F.firmaDe(sol({ validada_por: 'co@x' }), 'coordinacion', 'co2@x').yaFirmo.includes('Coordinación ya validó'));
  assert.ok(F.firmaDe(sol({ requiere_direccion: true, direccion_por: 'di@x' }), 'direccion', 'di2@x').yaFirmo.includes('Dirección ya firmó'));
  assert.deepStrictEqual(F.firmaDe(sol(), 'coordinacion', 'co@x'), { slot: 'coordinacion', yaFirmo: null, conflictos: [] });
});

test('accionesDisponibles: «Validar» sale bloqueada con su motivo, desaparece si esa firma ya está, y el único admin puede autoaprobar con 20 caracteres', () => {
  const normal = F.accionesDisponibles({ sol: sol(), rol: 'coordinacion', usuario: 'co@x', unicoAdmin: false });
  assert.ok(normal.validar && !normal.validar.bloqueada);
  const mismo = F.accionesDisponibles({ sol: sol({ ejecutada_por: 'co@x' }), rol: 'coordinacion', usuario: 'co@x', unicoAdmin: false });
  assert.ok(mismo.validar.bloqueada.includes('Segregación de funciones'));
  assert.ok(mismo.rechazar && mismo.observar, 'lo demás sigue disponible');
  const ya = F.accionesDisponibles({ sol: sol({ validada_por: 'co@x', requiere_direccion: true }), rol: 'coordinacion', usuario: 'co2@x', unicoAdmin: false });
  assert.strictEqual(ya.validar, undefined);
  const unico = F.accionesDisponibles({ sol: sol({ ejecutada_por: 'ad@x' }), rol: 'admin', usuario: 'ad@x', unicoAdmin: true });
  assert.strictEqual(unico.validar.comentario, 20); assert.ok(unico.validar.autoaprobar && !unico.validar.bloqueada);
  const noUnico = F.accionesDisponibles({ sol: sol({ ejecutada_por: 'ad@x' }), rol: 'admin', usuario: 'ad@x', unicoAdmin: false });
  assert.ok(noUnico.validar.bloqueada);
  assert.strictEqual(F.accionesDisponibles({ sol: sol(), rol: 'cliente', usuario: 'c@x' }).validar, undefined);
});

const OP_AFIL = { numero_afiliacion: '1234567', token_activacion: 'T', mcc: '5411', giro_desc: 'Abarrotes', modalidad_confirmada: ['Terminal POS física'], prueba: 'Exitosa', fecha_activacion: '2026-12-08' };

test('verificar: alta de afiliación con lo ejecutado igual a lo pedido sale limpia', () => {
  const t = CAT.tipo('alta_afiliacion');
  const v = VER.verificar(t, sol(), { modalidad: ['Terminal POS física'], ...OP_AFIL }, { cliente: [], comercial: [] });
  assert.strictEqual(v.falla, 0); assert.strictEqual(v.revisar, 0); assert.strictEqual(v.limpia, true);
  assert.ok(v.items.some(x => x.estado === 'ok' && x.texto.includes('coincide')));
});

test('verificar: modalidad distinta a la pedida = revisar; prueba fallida, datos faltantes o documentos pendientes = falla', () => {
  const t = CAT.tipo('alta_afiliacion');
  const dist = VER.verificar(t, sol(), { modalidad: ['Terminal POS física', 'Link de pago'], ...OP_AFIL }, { cliente: [], comercial: [] });
  assert.strictEqual(dist.revisar, 1); assert.strictEqual(dist.limpia, false); assert.strictEqual(dist.falla, 0);
  const prueba = VER.verificar(t, sol(), { modalidad: ['Terminal POS física'], ...OP_AFIL, prueba: 'Fallida' }, { cliente: [], comercial: [] });
  assert.ok(prueba.falla >= 1 && prueba.items.some(x => x.estado === 'falla' && x.texto.includes('Transacción de prueba')));
  const falta = VER.verificar(t, sol(), { modalidad: ['Terminal POS física'], numero_afiliacion: '1' }, { cliente: [], comercial: [] });
  assert.ok(falta.items.some(x => x.estado === 'falla' && x.texto.includes('Faltan')));
  const docs = VER.verificar(t, sol(), { modalidad: ['Terminal POS física'], ...OP_AFIL }, { cliente: ['Acta constitutiva'], comercial: [] });
  assert.ok(docs.items.some(x => x.estado === 'falla' && x.texto.includes('Acta constitutiva')));
});

test('verificar: usuario de Suite compara perfil y usuario; una baja no compara perfil; las alertas de POS piden revisión', () => {
  const t = CAT.tipo('usuario_suite');
  const base = { tipo_solicitud: 'Alta de usuario nuevo', perfil: 'Operador', usuario_email: 'ana@cliente.mx', usuario_creado: 'ana@cliente.mx', perfil_asignado: 'Operador', credencial_entregada: 'Sí', fecha_alta: '2026-12-08' };
  assert.strictEqual(VER.verificar(t, sol(), base, { cliente: [], comercial: [] }).limpia, true);
  const otro = VER.verificar(t, sol(), { ...base, perfil_asignado: 'Administrador' }, { cliente: [], comercial: [] });
  assert.strictEqual(otro.revisar, 1);
  const baja = VER.verificar(t, sol(), { ...base, tipo_solicitud: 'Baja de usuario', perfil: undefined, perfil_asignado: 'Cualquiera' }, { cliente: [], comercial: [] });
  assert.ok(!baja.items.some(x => x.texto.startsWith('Perfil')));
  const alerta = VER.verificar(t, sol({ alertas: ['Ya existe una solicitud abierta'] }), base, { cliente: [], comercial: [] });
  assert.strictEqual(alerta.revisar, 1); assert.strictEqual(alerta.limpia, false);
});

test('verificar: las confirmaciones de Operación en «No» impiden dar por buena la solicitud', () => {
  for (const [id, base] of [
    ['cambio_datos_sub', { cambio_ejecutado: 'Sí', afil_no_afectada: 'Sí' }], ['cambio_condiciones', { cambio_ejecutado: 'Sí', herencia: 'Sí' }], ['cambio_clabe', { catalogo_actualizado: 'Sí' }],
  ]) {
    const t = CAT.tipo(id); const k = Object.keys(base)[0];
    assert.strictEqual(VER.verificar(t, sol(), base, { cliente: [], comercial: [] }).limpia, true, id);
    const no = VER.verificar(t, sol(), { ...base, [k]: 'No' }, { cliente: [], comercial: [] });
    assert.ok(no.falla >= 1, id + ' con «No» falla');
  }
});
