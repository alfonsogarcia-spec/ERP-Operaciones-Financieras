/* ============================================================================
   db/index.js — Adaptador de base de datos.
   - Producción: Postgres (Supabase) vía `pg` cuando hay DATABASE_URL.
   - Desarrollo: pglite (Postgres real en proceso, persiste en ./.pgdata) sin
     necesidad de servicio externo.
   Ambos exponen query(text, params) → {rows} y exec(sql) para multi-statement.
   ========================================================================= */
'use strict';
const fs = require('fs');
const path = require('path');

// Schema dedicado: TODAS las tablas viven aquí (nunca en public), para poder compartir
// el mismo proyecto Supabase con gestion-operaciones sin colisiones.
const SCHEMA = (process.env.DB_SCHEMA || 'conciliacion').replace(/[^a-zA-Z0-9_]/g, '') || 'conciliacion';
let backend = null;   // { query, exec, kind }
let ready = false;

// Quita SOLO sslmode de la query, sin tocar usuario:contraseña (cert autofirmado de Supabase).
function limpiarConn(url) {
  const at = url.lastIndexOf('@');
  const q = url.indexOf('?', at === -1 ? 0 : at);
  if (q === -1) return url;
  const base = url.slice(0, q);
  const params = url.slice(q + 1).split('&').filter(p => p && !/^sslmode=/i.test(p));
  return params.length ? base + '?' + params.join('&') : base;
}

async function initDB() {
  const DATABASE_URL = process.env.DATABASE_URL || '';
  if (DATABASE_URL) {
    const { Pool } = require('pg');
    const pool = new Pool({
      connectionString: limpiarConn(DATABASE_URL),
      ssl: { require: true, rejectUnauthorized: false },
      max: 5,
      // Fija el search_path al arrancar cada conexión: TODO va a `SCHEMA`, jamás a public.
      options: '-c search_path=' + SCHEMA,
    });
    pool.on('error', e => console.error('PG pool error', e.message));
    await pool.query('select 1');
    setInterval(() => pool.query('select 1').catch(() => {}), 6 * 3600 * 1000); // keep-alive
    backend = {
      kind: `postgres (supabase) · schema "${SCHEMA}"`,
      query: (t, p) => pool.query(t, p || []),
      exec: (sql) => pool.query(sql),
      // Transacción: una conexión propia con begin/commit (rollback si algo falla). fn recibe { query }.
      tx: async fn => {
        const c = await pool.connect();
        try { await c.query('begin'); const r = await fn({ query: (t, p) => c.query(t, p || []) }); await c.query('commit'); return r; }
        catch (e) { try { await c.query('rollback'); } catch (_e) { /* la conexión ya cayó */ } throw e; }
        finally { c.release(); }
      },
    };
  } else {
    // BLINDAJE: en producción NUNCA arrancar pglite (Postgres en WASM, pesado → OOM en 512Mi).
    // Si falta DATABASE_URL en prod, fallar con mensaje claro (server.js lo captura y sigue con db:false).
    if (process.env.RENDER || process.env.NODE_ENV === 'production') {
      throw new Error('DATABASE_URL no configurada. En producción NO se arranca la BD local (pglite) para evitar consumo de memoria. Configura DATABASE_URL y JWT_SECRET en el entorno.');
    }
    // Solo desarrollo local:
    const { PGlite } = await import('@electric-sql/pglite');
    const db = new PGlite(path.join(__dirname, '..', '.pgdata'));
    await db.exec(`create schema if not exists ${SCHEMA}; set search_path to ${SCHEMA};`);
    backend = {
      kind: `pglite (local ./.pgdata) · schema "${SCHEMA}"`,
      query: (t, p) => db.query(t, p || []),
      exec: (sql) => db.exec(sql),
      tx: fn => db.transaction(async t => fn({ query: (q, p) => t.query(q, p || []) })),
    };
  }
  await migrate();
  ready = true;
  return backend.kind;
}

async function migrate() {
  // Crea el schema dedicado (no toca public) y luego las tablas dentro de él.
  await backend.query(`create schema if not exists ${SCHEMA}`);
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await backend.exec(sql);
  // Módulo Disputas: schema aislado 'disputa' (portado del sistema Python de Contracargos).
  try {
    const sqlDisp = fs.readFileSync(path.join(__dirname, 'schema-disputa.sql'), 'utf8');
    await backend.exec(sqlDisp);
    // Aseguramos que el search_path vuelva al schema del sistema tras schema-disputa.sql (usa `set search_path`).
    await backend.query(`set search_path to ${SCHEMA}`);
  } catch (e) { console.warn('⚠ schema-disputa migrate:', e.message); }
  // Cumplimiento (PLD/antifraude): base de transacciones propia, independiente de la de liquidación.
  try {
    await backend.exec(fs.readFileSync(path.join(__dirname, 'schema-cumplimiento.sql'), 'utf8'));
    await backend.query(`set search_path to ${SCHEMA}`);
  } catch (e) { console.warn('⚠ schema-cumplimiento migrate:', e.message); }
  // Cards (BSO): fondeos de empresas, unidades de negocio y tarjetas (control interno de tesorería).
  try {
    await backend.exec(fs.readFileSync(path.join(__dirname, 'schema-cards.sql'), 'utf8'));
    await backend.query(`set search_path to ${SCHEMA}`);
    // Catálogo de bancos de Cards: copia de "Bancos SPEI" (tabla `bancos` del sistema) + participantes SPEI.
    await require('../lib/cards-bancos').sembrarBancos((sql, params) => backend.query(sql, params), { origen: `${SCHEMA}.bancos` });
  } catch (e) { console.warn('⚠ schema-cards migrate:', e.message); }
  // Credit Solvendom · Mesa de control (tablas mc_*, schema credit_solvendom).
  try {
    await backend.exec(fs.readFileSync(path.join(__dirname, 'schema-mesa.sql'), 'utf8'));
    await backend.query(`set search_path to ${SCHEMA}`);
  } catch (e) { console.warn('⚠ schema-mesa migrate:', e.message); }
  // Portal de solicitudes de clientes (tablas sc_*, mismo schema que POS: usa sus grupos, afiliaciones, cuentas y bancos).
  try {
    await backend.exec(fs.readFileSync(path.join(__dirname, 'schema-solicitudes.sql'), 'utf8'));
    await backend.query(`set search_path to ${SCHEMA}`);
  } catch (e) { console.warn('⚠ schema-solicitudes migrate:', e.message); }
  // Sobre tasa por financiamiento de TPV (convenios de terminales que se recuperan en los cortes; usa cortes y grupos de POS).
  try {
    await backend.exec(fs.readFileSync(path.join(__dirname, 'schema-sobretasa.sql'), 'utf8'));
    await backend.query(`set search_path to ${SCHEMA}`);
  } catch (e) { console.warn('⚠ schema-sobretasa migrate:', e.message); }
  await seedUsuarios();
  await seedReasonCodes();
}

// Bootstrap: garantiza que alfonso.garcia@polipay.io exista como admin activo,
// para que pueda iniciar sesión con Google y desde allí administrar el resto.
// No se siembran passwords (login es solo por Google desde v0.6).
// Dual-write: si crypto está listo, poblamos también email_hash/_cifrado/nombre_cifrado.
async function seedUsuarios() {
  const email = 'alfonso.garcia@polipay.io', nombre = 'Alfonso García';
  let C = null;
  try { C = require('../lib/crypto.js'); if (!C.ready()) C = null; } catch (_e) { C = null; }
  const emailHash = C ? C.hmacEmail(email) : null;
  const emailCif = C ? C.encrypt(email) : null;
  const nombreCif = C ? C.encrypt(nombre) : null;
  await backend.query(
    "insert into usuarios(email,nombre,rol,activo,creado_por,email_hash,email_cifrado,nombre_cifrado) values($1,$2,'admin',true,'bootstrap',$3,$4,$5) on conflict(email) do update set rol='admin', activo=true, email_hash=coalesce(usuarios.email_hash,excluded.email_hash), email_cifrado=coalesce(usuarios.email_cifrado,excluded.email_cifrado), nombre_cifrado=coalesce(usuarios.nombre_cifrado,excluded.nombre_cifrado)",
    [email, nombre, emailHash, emailCif, nombreCif]
  );
  console.log('Admin bootstrap OK: alfonso.garcia@polipay.io');
}

// Seed inicial del catálogo de reason codes (idempotente por (brand, codigo)).
// Se puede editar libremente desde la UI después; esto solo garantiza que el módulo
// tenga un punto de partida usable en el primer arranque.
async function seedReasonCodes() {
  const seed = [
    ['VISA', '10.4', 'Card absent environment (fraude CNP)', 'CARD_NOT_PRESENT', 15, 30, true],
    ['VISA', '13.1', 'Merchandise/services not received', 'CARD_NOT_PRESENT', 15, 60, true],
    ['VISA', '13.7', 'Cancelled merchandise/services', 'CARD_NOT_PRESENT', 15, 60, true],
    ['MASTERCARD', '4837', 'No cardholder authorization', 'AMBOS', 15, 45, true],
    ['MASTERCARD', '4863', 'Cardholder does not recognize', 'AMBOS', 15, 45, true],
    ['AMEX', 'C08', 'Goods/services returned or refused', 'CARD_NOT_PRESENT', 20, 60, true],
    ['AMEX', 'FR2', 'Fraud full recourse', 'CARD_NOT_PRESENT', 0, 0, false],
    ['CID', '2001', 'Domestic - card presence disputed', 'CARD_PRESENT', 10, 30, true],
  ];
  for (const [brand, codigo, descripcion, presence, pc, pr, rep] of seed) {
    await backend.query(
      "insert into disputa.reason_codes(brand, codigo, descripcion, card_presence, plazo_comercio_dias, plazo_representacion_dias, representable) values($1,$2,$3,$4,$5,$6,$7) on conflict(brand, codigo) do nothing",
      [brand, codigo, descripcion, presence, pc, pr, rep]
    );
  }
  // Datos para el correo (motivo, ★ fraude, documentos requeridos). Solo rellena lo que esté vacío:
  // nunca pisa lo capturado desde la pantalla ni lo importado del Excel.
  const correo = [
    ['VISA', '10.4', 'Fraude · tarjeta no presente', 'Fraude', 'Comprobante de la venta o ticket firmado; Evidencia de autenticación (3-D Secure / CVV / AVS); IP, dispositivo y correo del comprador; Historial de compras previas del mismo cliente; Comprobante de entrega con firma o guía'],
    ['VISA', '13.1', 'Mercancía o servicios no recibidos', 'Servicio / mercancía', 'Comprobante de entrega firmado o guía de rastreo con fecha de recepción; Comunicación con el cliente; Orden de compra o contrato; Fecha acordada de entrega'],
    ['VISA', '13.7', 'Mercancía o servicios cancelados', 'Servicio / mercancía', 'Política de cancelación aceptada por el cliente; Evidencia de que el servicio se prestó o la mercancía se envió; Comunicación con el cliente; Comprobante de la venta'],
    ['MASTERCARD', '4837', 'Sin autorización del tarjetahabiente', 'Fraude', 'Comprobante de la venta o ticket firmado; Evidencia de autenticación (3-D Secure / CVV / PIN); Comprobante de entrega; Historial de compras previas del cliente'],
    ['MASTERCARD', '4863', 'El tarjetahabiente no reconoce el cargo', 'Reconocimiento del cargo', 'Comprobante de la venta con nombre comercial reconocible; Datos de la transacción (fecha, monto, descripción); Comprobante de entrega o prestación del servicio; Comunicación con el cliente'],
    ['AMEX', 'C08', 'Mercancía o servicios devueltos o rechazados', 'Servicio / mercancía', 'Política de devoluciones aceptada por el cliente; Evidencia de que no hubo devolución, o del estado de la mercancía; Comunicación con el cliente; Comprobante de la venta'],
    ['AMEX', 'FR2', 'Fraude · recurso total', 'Fraude', 'Comprobante de la venta o ticket firmado; Evidencia de autenticación; Comprobante de entrega'],
    ['CID', '2001', 'Nacional · presencia de tarjeta en disputa', 'Presencia de tarjeta', 'Voucher firmado o comprobante con NIP/chip; Registro de la terminal (ARQC, modo de entrada); Identificación del tarjetahabiente si aplica'],
  ];
  for (const [brand, codigo, titulo, categoria, evidencia] of correo) {
    await backend.query(
      "update disputa.reason_codes set titulo=coalesce(nullif(titulo,''),$3), categoria=coalesce(nullif(categoria,''),$4), evidencia_sugerida=coalesce(nullif(evidencia_sugerida,''),$5) where brand=$1 and codigo=$2",
      [brand, codigo, titulo, categoria, evidencia]
    );
  }
}

function query(text, params) {
  if (!backend) throw new Error('db_no_inicializada');
  return backend.query(text, params || []);
}
function tx(fn) {
  if (!backend) throw new Error('db_no_inicializada');
  return backend.tx(fn);
}
const isReady = () => ready;
const kind = () => (backend ? backend.kind : '—');

module.exports = { initDB, query, tx, isReady, kind };
