'use strict';
/* El guardado de la semana enviada corre DESPUÉS de mandar el correo: si fallara, el envío automático lo repetiría cada hora.
   Se toma el SQL tal como está en server.js y se ejecuta contra el esquema real (pglite). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

test('la semana enviada se guarda con cuota y sobre tasa, también al reenviar', async () => {
  const fuente = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const sql = fuente.match(/`(insert into cortes_contables\([^`]+)`/)[1];
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  await db.exec('create schema conciliacion; set search_path to conciliacion;');
  await db.exec(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8'));
  // Fila de antes del cambio: sin cuota ni sobre tasa queda vacía, no en cero.
  await db.query("insert into cortes_contables(anio, mes, semana, periodo_desde, periodo_hasta) values (2026,11,2,'2026-11-11','2026-11-17')");
  assert.equal((await db.query('select com_trx from cortes_contables where semana=2')).rows[0].com_trx, null);
  const params = semana => [2026, 11, semana, '2026-11-11', '2026-11-17', 100, 16, 20, 3.2, 900, 209.96, 'prueba', 'm1', 10, 1.6, 50, 8];
  await db.query(sql, params(1));
  await db.query(sql, params(2));   // reenvío: actualiza la fila que ya existía
  const rows = (await db.query('select semana, com_trx::float8 a, iva_com_trx::float8 b, sobretasa::float8 c, iva_sobretasa::float8 d, estado from cortes_contables order by semana')).rows;
  assert.deepEqual(rows.map(r => [r.semana, r.a, r.b, r.c, r.d, r.estado]), [[1, 10, 1.6, 50, 8, 'Enviado'], [2, 10, 1.6, 50, 8, 'Enviado']]);
});
