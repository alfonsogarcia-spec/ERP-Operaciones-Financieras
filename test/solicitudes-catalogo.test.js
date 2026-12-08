'use strict';
// Catálogo de solicitudes: lo que se repite entre formatos está definido una vez y los campos sugeridos apuntan a algo que existe.
const test = require('node:test');
const assert = require('node:assert');
const CAT = require('../lib/solicitudes/catalogo.js');
const F = require('../lib/solicitudes/flujo.js');

const campos = t => t.secciones.flatMap(s => s.campos);

test('campos sugeridos: cada «sugerido_de» es otro campo del mismo formato (o el titular de la afiliación) y trae su texto', () => {
  let n = 0;
  for (const t of CAT.TIPOS) {
    const llaves = new Set(campos(t).map(c => c.key));
    for (const c of campos(t).filter(x => x.sugerido_de)) {
      n++;
      assert.ok(c.sugerido_de === 'afil:titular' || (llaves.has(c.sugerido_de) && c.sugerido_de !== c.key), `${t.id}.${c.key} sugiere «${c.sugerido_de}», que no existe en el formato`);
      assert.ok(c.sugerido_txt, `${t.id}.${c.key} necesita sugerido_txt para explicarlo en pantalla`);
      assert.strictEqual(c.sugerido_de === 'afil:titular' ? t.requiere_afiliacion : true, true, `${t.id}.${c.key}: «afil:titular» solo en formatos con afiliación`);
    }
  }
  assert.strictEqual(n, 5, 'sub afiliado (teléfono y correo), alta de afiliación (titular y RFC) y cambio de CLABE (titular)');
});

test('las piezas comunes salen iguales en todos los formatos: Operación cierra con Observaciones y Comercial verifica con una lista', () => {
  for (const t of CAT.TIPOS) {
    for (const s of t.secciones.filter(x => x.llena === 'operacion')) assert.strictEqual(s.campos[s.campos.length - 1].key, 'obs_operacion', `${t.id}: Operación termina en Observaciones`);
    for (const s of t.secciones.filter(x => x.id === 'condiciones' && x.llena === 'comercial' && x.titulo === 'Verificación del Ejecutivo Comercial')) {
      assert.deepStrictEqual(s.campos.map(c => c.key), ['checklist']);
      assert.strictEqual(s.campos[0].required, true);
    }
  }
  for (const id of ['cambio_datos_sub', 'cambio_condiciones', 'cambio_clabe', 'usuario_suite']) assert.ok(campos(CAT.tipo(id)).some(c => c.key === 'justificacion' && c.required), `${id} pide justificación`);
});

test('«Campo a modificar» del cambio de datos ya no es obligatorio: «Tipo de modificación» dice qué cambia', () => {
  const t = CAT.tipo('cambio_datos_sub');
  const base = { afil_principal: '8100101', id_sub: 'SUB-1', tipo_mod: ['Domicilio de la sucursal'], dato_actual: 'Calle 1', dato_nuevo: 'Calle 2', justificacion: 'Se mudó la sucursal' };
  assert.deepStrictEqual(F.erroresFormato(t, 'cliente', base), {});
  assert.ok(campos(t).find(c => c.key === 'campo'));
});
