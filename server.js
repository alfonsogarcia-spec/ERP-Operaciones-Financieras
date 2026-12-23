/* ============================================================================
   server.js — Polipay POS Settlement (BRD-OP-AGR-001)
   Backend: TODA la lógica y el estado viven aquí. El front es solo espejo.
   - Motor: engine.js (única fuente de verdad).
   - Datos: Postgres (Supabase en prod · pglite en dev).
   - Excel: lib/excel.js (parseo y generación server-side).
   - Auth JWT + bcrypt, roles forzados por endpoint, inmutabilidad de cortes.
   ========================================================================= */
'use strict';
require('dotenv').config({ path: require('path').join(__dirname, '.env'), quiet: true });   // .env por ruta absoluta (no depende del cwd)
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { OAuth2Client } = require('google-auth-library');
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const googleClient = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;
if (!GOOGLE_CLIENT_ID) console.warn('⚠  GOOGLE_CLIENT_ID no definido: el login por Google no funcionará hasta configurarlo.');
// Restricción opcional al dominio Google Workspace (ej. ALLOWED_HD=polipay.io).
// Si está vacía, cualquier cuenta Google puede intentar (whitelist en BD sigue mandando).
const ALLOWED_HD = (process.env.ALLOWED_HD || '').trim().toLowerCase();
// Roles que requieren MFA (ej. MFA_REQUIRED_ROLES=admin,tesoreria).
// Vacío = MFA no requerida. La verificación es best-effort a nivel app (Google puede
// omitir la claim amr en el ID token); el enforcement 100% real vive en Google Workspace.
const MFA_REQUIRED_ROLES = String(process.env.MFA_REQUIRED_ROLES || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
// Métodos que consideramos MFA válidos si aparecen en payload.amr.
// mfa/otp/sms/tel = 2FA clásico. hwk/wia/swk = passkeys (hardware/Windows Hello/software).
// phr = phishing-resistant (passkeys biométricos). face/fpt = biométricos independientes.
const MFA_VALID_METHODS = new Set(['mfa', 'sms', 'otp', 'hwk', 'wia', 'swk', 'tel', 'phr', 'face', 'fpt', 'pop']);
function tieneMFA(payload) {
  if (!payload) return false;
  const amr = Array.isArray(payload.amr) ? payload.amr : [];
  return amr.some(m => MFA_VALID_METHODS.has(String(m).toLowerCase()));
}
const E = require('./engine.js');
const db = require('./db/index.js');
const X = require('./lib/excel.js');
const C = require('./lib/crypto.js');
const AL = require('./lib/alertas.js');
const WORM = require('./lib/worm.js');
const D = require('./lib/disputas.js');
const mountDisputasRoutes = require('./lib/disputas-routes.js');
const CCS = require('./lib/contracargos-sync.js');
const L = require('./lib/ledger.js');
const RC = require('./lib/reparto-comercio.js');
const LD = require('./lib/layout-dispersado.js');
const TC = require('./lib/tasas-comercio.js');
const SB = require('./lib/sobretasa.js');
const DN = require('./lib/datos-negocio.js');
const DP = require('./lib/dispersion-pendiente.js');
const DC = require('./lib/detalle-corte.js');
const CC = require('./lib/contable-corte.js');
const UTIL = require('./lib/utilidad-panel.js');
const CI = require('./lib/cumplimiento-ingesta.js');
const PLD = require('./lib/pld-alertas.js');
const PLDC = require('./lib/pld-correo.js');
const MCC = require('./lib/mcc.js');
const LP = require('./lib/layout-polipay.js');
if (!C.ready()) console.warn('⚠  Cifrado app-layer NO configurado (falta ENCRYPTION_KEY_V1 o HMAC_PEPPER). Dual-write escribirá "plain:" en las columnas cifradas.');

const app = express();
// Red de seguridad: en Express 4 una promesa rechazada dentro de un handler async (violación de FK,
// fecha inválida, etc.) no llega al manejador de errores y Node >=15 tumba el proceso completo.
// Aquí se reenvía a next(err): la petición responde 500 y el servidor sigue vivo.
require('express/lib/router/layer').prototype.handle_request = function handle(req, res, next) {
  const fn = this.handle;
  if (fn.length > 3) return next();
  try { const p = fn(req, res, next); if (p && typeof p.catch === 'function') p.catch(next); }
  catch (e) { next(e); }
};
process.on('unhandledRejection', e => console.error('[unhandledRejection]', (e && e.stack) || e));
const PORT = process.env.PORT || 4174;
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-cambia-en-produccion';
if (!process.env.JWT_SECRET) console.warn('⚠  JWT_SECRET no definido: usando secreto de desarrollo.');
// Detrás de un proxy (Render). Necesario para que req.ip / rate-limit lean X-Forwarded-For.
app.set('trust proxy', 1);

/* ---------- seguridad HTTP (Helmet + CSP) ---------- */
app.use(helmet({
  // CSP: solo cargas propias + Google Identity Services (script + iframe del popup).
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      // 'unsafe-inline' en scripts se justifica por el <script> inline del index.html; se puede endurecer más adelante con nonces.
      scriptSrc: ["'self'", "'unsafe-inline'", 'https://accounts.google.com'],
      scriptSrcAttr: ["'unsafe-inline'"],
      frameSrc: ["'self'", 'https://accounts.google.com'],
      connectSrc: ["'self'", 'https://accounts.google.com'],
      imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://accounts.google.com'],
      fontSrc: ["'self'", 'data:'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],   // clickjacking
      upgradeInsecureRequests: [],
    },
  },
  crossOriginEmbedderPolicy: false,   // GIS puede fallar con COEP
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },  // permite el popup de Google
  strictTransportSecurity: { maxAge: 15552000, includeSubDomains: true, preload: false },   // 180 días HSTS
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
}));

/* ---------- rate limits por IP ---------- */
const rlOpts = (max, mensaje) => ({
  windowMs: 60 * 1000,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'rate_limit', mensaje },
});
// Login Google: agresivo (evita brute force / abuso del verificador Google).
const loginLimiter = rateLimit(rlOpts(20, 'Demasiados intentos de inicio de sesión. Espera un minuto.'));
// API general: 300/min por IP (suficiente para uso normal, tapa robots).
const apiLimiter = rateLimit(rlOpts(300, 'Demasiadas solicitudes. Espera un minuto.'));
app.use('/api/', apiLimiter);

// El webhook público (sin sesión) tiene su propio parser con tope de 2 MB en su ruta; el global de 10 MB no debe tocarlo.
const jsonGrande = express.json({ limit: '10mb' });
const jsonCartera = express.json({ limit: '12mb' });   // los Excel de movimientos de Cartera pesan más
app.use((req, res, next) => req.path === '/api/webhooks/contracargos' ? next() : req.path.startsWith('/api/cartera/') ? jsonCartera(req, res, next) : jsonGrande(req, res, next));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 60 * 1024 * 1024 } });

/* ---------- validación estricta de uploads (MIME + magic bytes) ---------- */
// Rechaza cualquier archivo que no sea xlsx/xls/csv, aunque el cliente mienta en el content-type.
function validaArchivo(req, res, next) {
  if (!req.file) return next();
  const buf = req.file.buffer;
  const nombre = String(req.file.originalname || '').toLowerCase();
  const ext = nombre.slice(nombre.lastIndexOf('.'));
  const mime = String(req.file.mimetype || '').toLowerCase();
  const okExt = ['.xlsx', '.xls', '.csv'].includes(ext);
  const okMime = [
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-excel',
    'application/octet-stream',   // navegadores a veces mandan esto para xlsx
    'text/csv',
    'text/plain',
    '',
  ].includes(mime);
  // Magic bytes: xlsx=ZIP (50 4B 03 04), xls=OLE2 (D0 CF 11 E0 A1 B1 1A E1), csv=texto.
  const isZip = buf && buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4B && buf[2] === 0x03 && buf[3] === 0x04;
  const isOle2 = buf && buf.length >= 8 && buf[0] === 0xD0 && buf[1] === 0xCF && buf[2] === 0x11 && buf[3] === 0xE0;
  const looksText = buf && buf.length > 0 && buf.slice(0, Math.min(buf.length, 4096)).every(b => b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127) || b >= 128);
  const okMagic = (ext === '.xlsx' && isZip) || (ext === '.xls' && (isOle2 || isZip)) || (ext === '.csv' && looksText);
  if (!okExt || !okMime || !okMagic) return res.status(400).json({ error: 'archivo_invalido', mensaje: 'Sube un archivo .xlsx, .xls o .csv válido.' });
  next();
}

/* ---------- helpers ---------- */
const N = v => (v == null || v === '') ? null : Number(v);
const nrm = s => String(s == null ? '' : s).trim().toLowerCase();
// Rol efectivo dentro de Cards: los roles solo-Cards son su propio rol; el administrador de POS tiene acceso total; el resto, el `rol_cards`
// que se le asignó (o ninguno). Es independiente del rol en POS Settlement.
const CARDS_ROLES = ['cards_admin', 'cards_tesoreria', 'cards_operaciones', 'comercial', 'cards_consulta'];
const rolCardsDe = (rol, rolCards) => CARDS_ROLES.includes(rol) ? rol : rol === 'admin' ? 'admin' : (CARDS_ROLES.includes(rolCards) ? rolCards : null);
// Rol efectivo dentro de Cartera: el administrador de POS es administrador de Cartera; el resto, el `rol_cartera` asignado (id de un rol de Cartera
// o 'admin') o ninguno. Sus roles y permisos se definen en Cartera (tabla cartera_roles) y se asignan en Administración.
const rolCarteraDe = (rol, rolCartera) => rol === 'admin' ? 'admin' : (rolCartera ? String(rolCartera) : null);
// Rol efectivo dentro del portal de solicitudes de clientes: el administrador de POS es administrador del portal; el resto, el `rol_solicitudes` asignado o ninguno.
const rolSolicitudesDe = (rol, rolSol) => rol === 'admin' ? 'admin' : (rolSol ? String(rolSol) : null);
const safeUser = u => ({ id: u.id, email: u.email, nombre: u.nombre, rol: u.rol, rol_cards: rolCardsDe(u.rol, u.rol_cards), rol_cartera: rolCarteraDe(u.rol, u.rol_cartera), rol_solicitudes: rolSolicitudesDe(u.rol, u.rol_solicitudes), foto_url: u.foto_url || null });
const ROLES = { admin: 'Administrador', operador: 'Operador (Operaciones)', tesoreria: 'Tesorería (valida)', bancos: 'Bancos (dispersa y cierra)', consulta: 'Consulta (solo lectura)', inventario: 'Inventario (solo esa sección)', comercial: 'Comercial (solicita fondeos de Cards)', cards_admin: 'Administrador Cards (usuarios y tesorería de Cards)', cards_tesoreria: 'Tesorería Cards (asigna saldo y sube comprobante)', cards_operaciones: 'Operaciones Cards (da de alta unidades de negocio y tarjetas)', cards_consulta: 'Consulta Cards (solo lectura)', cartera: 'Credit Solvendom (solo ese espacio)', cliente: 'Cliente (solo el portal de solicitudes)', solicitudes: 'Portal de solicitudes (solo ese espacio)' };
// Roles que solo entran a Polipay Cards Settlement (no ven POS Settlement ni Tareas).
const ROLES_SOLO_CARDS = ['comercial', 'cards_admin', 'cards_tesoreria', 'cards_operaciones', 'cards_consulta'];
// Personas que solo entran a Cartera (crédito simple y revolvente). Su permiso fino lo da `rol_cartera`.
const ROLES_SOLO_CARTERA = ['cartera'];
// Clientes externos y personal que solo entra al portal de solicitudes (su permiso fino lo da `rol_solicitudes`).
const ROLES_SOLO_PORTAL = ['cliente', 'solicitudes'];
const ROLES_VALIDOS = Object.keys(ROLES);

// jti único por sesión — permite revocarla al cerrar sesión (blacklist en memoria).
const REVOKED_JTI = new Set();
function firmar(u) {
  const jti = crypto.randomBytes(12).toString('hex');
  return jwt.sign({ sub: u.id, rol: u.rol, nombre: u.nombre, email: u.email, jti }, JWT_SECRET, { expiresIn: '8h' });
}
// Rol "inventario": acceso restringido SOLO a Inventario de terminales (ver
// y descargar) — se bloquea a nivel API, no solo ocultando el nav, para que
// no baste con llamar el endpoint directo para saltarse la restricción.
// /api/yo siempre pasa: lo llama el arranque de la app para toda sesión.
function rutaPermitidaRolInventario(path) {
  return path === '/api/yo' || path.startsWith('/api/inventario/');
}
// Roles solo-Cards: únicamente el espacio Polipay Cards Settlement. Tampoco se limita solo en pantalla: se bloquea en la API.
// Además de /api/cards, el Administrador Cards usa el panel de Administración (usuarios) acotado a los roles de Cards.
function rutaPermitidaRolComercial(path, p) {
  return path === '/api/yo' || path === '/api/logout' || path.startsWith('/api/cards/') || path === '/api/usuarios' || path.startsWith('/api/usuarios/') || path === '/api/admin/roles'
    || (!!(p && p.rol_cartera) && path.startsWith('/api/cartera/'))
    || (!!(p && p.rol_solicitudes) && path.startsWith('/api/sc/'));
}
// Roles solo-Cartera: únicamente /api/cartera (y la sesión).
function rutaPermitidaRolCartera(path, p) {
  return path === '/api/yo' || path === '/api/logout' || path.startsWith('/api/cartera/') || (!!(p && p.rol_solicitudes) && path.startsWith('/api/sc/'));
}
// Clientes y personal del portal de solicitudes: únicamente /api/sc (más lo de Cartera o Cards si además tienen ese acceso).
function rutaPermitidaRolPortal(path, p) {
  return path === '/api/yo' || path === '/api/logout' || path.startsWith('/api/sc/')
    || (!!(p && p.rol_cartera) && path.startsWith('/api/cartera/')) || (!!(p && p.rol_cards) && path.startsWith('/api/cards/'));
}
// Rol y estado VIGENTES del usuario (no los del token): un cambio de rol, o desactivar a alguien, aplica en menos de un minuto
// sin que tenga que volver a iniciar sesión. Memoria de 60 s; se limpia al editar o borrar un usuario.
const ROL_CACHE = new Map();
const ROL_TTL_MS = 60 * 1000;
async function rolVigente(id) {
  const c = ROL_CACHE.get(id);
  if (c && Date.now() - c.ts < ROL_TTL_MS) return c;
  const r = (await db.query('select rol, rol_cards, rol_cartera, rol_solicitudes, activo from usuarios where id=$1', [id])).rows[0];
  const v = { rol: r ? r.rol : null, rol_cards: r ? rolCardsDe(r.rol, r.rol_cards) : null, rol_cartera: r ? rolCarteraDe(r.rol, r.rol_cartera) : null, rol_solicitudes: r ? rolSolicitudesDe(r.rol, r.rol_solicitudes) : null, activo: !!(r && r.activo), ts: Date.now() };
  ROL_CACHE.set(id, v);
  return v;
}
const olvidarRol = id => ROL_CACHE.delete(Number(id));
async function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const tok = h.startsWith('Bearer ') ? h.slice(7) : (req.query.token || null);
  if (!tok) return res.status(401).json({ error: 'sin_token' });
  let p;
  try { p = jwt.verify(tok, JWT_SECRET); }
  catch { return res.status(401).json({ error: 'token_invalido' }); }
  if (p.jti && REVOKED_JTI.has(p.jti)) return res.status(401).json({ error: 'sesion_revocada' });
  if (db.isReady() && p.sub != null) {
    try {
      const v = await rolVigente(Number(p.sub));
      if (!v.rol || !v.activo) return res.status(401).json({ error: 'usuario_inactivo', mensaje: 'Tu acceso fue desactivado.' });
      p.rol = v.rol; p.rol_cards = v.rol_cards; p.rol_cartera = v.rol_cartera; p.rol_solicitudes = v.rol_solicitudes;
    } catch (_e) { p.rol_cards = rolCardsDe(p.rol, null); p.rol_cartera = rolCarteraDe(p.rol, null); p.rol_solicitudes = rolSolicitudesDe(p.rol, null); /* sin base de datos: se usa el rol del token */ }
  }
  if (p.rol === 'inventario' && !rutaPermitidaRolInventario(req.path)) {
    return res.status(403).json({ error: 'rol_no_autorizado', mensaje: 'Este usuario solo tiene acceso a Inventario de terminales.' });
  }
  if (ROLES_SOLO_CARDS.includes(p.rol) && !rutaPermitidaRolComercial(req.path, p)) {
    return res.status(403).json({ error: 'rol_no_autorizado', mensaje: 'Este usuario solo tiene acceso a Polipay Cards Settlement.' });
  }
  if (ROLES_SOLO_PORTAL.includes(p.rol) && !rutaPermitidaRolPortal(req.path, p)) {
    return res.status(403).json({ error: 'rol_no_autorizado', mensaje: 'Este usuario solo tiene acceso al portal de solicitudes.' });
  }
  if (ROLES_SOLO_CARTERA.includes(p.rol) && !rutaPermitidaRolCartera(req.path, p)) {
    return res.status(403).json({ error: 'rol_no_autorizado', mensaje: 'Este usuario solo tiene acceso a Credit Solvendom Settlement.' });
  }
  if (p.rol_cards === undefined) p.rol_cards = rolCardsDe(p.rol, null);
  if (p.rol_cartera === undefined) p.rol_cartera = rolCarteraDe(p.rol, null);
  if (p.rol_solicitudes === undefined) p.rol_solicitudes = rolSolicitudesDe(p.rol, null);
  res.setHeader('X-Rol', p.rol); res.setHeader('X-Rol-Cards', p.rol_cards || ''); res.setHeader('X-Rol-Cartera', p.rol_cartera || ''); res.setHeader('X-Rol-Solicitudes', p.rol_solicitudes || '');        // la pantalla los compara para refrescar menús si cambian
  req.user = p; next();
}
const requiereRol = (...roles) => (req, res, next) =>
  roles.includes(req.user.rol) ? next() : res.status(403).json({ error: 'rol_no_autorizado', necesita: roles });
const dbReady = res => { if (!db.isReady()) { res.status(503).json({ error: 'db_no_lista' }); return false; } return true; };

// Extrae la IP real detrás del proxy de Render (X-Forwarded-For).
function realIp(req) {
  if (!req) return null;
  const xff = req.headers && req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.ip || (req.connection && req.connection.remoteAddress) || null;
}

// Escritura auditable con hash-chain. Cada fila guarda hash = sha256(prev_hash || campos).
// Si alguien altera una fila retroactivamente, la cadena se rompe → detectable.
// opts: { resource_type, resource_id, success, actor }  — actor overrides req.user (para logins fallidos)
async function bit(req, accion, detalle, opts) {
  opts = opts || {};
  try {
    const usuario = opts.actor?.nombre || (req && req.user ? req.user.nombre : '—');
    const rol = opts.actor?.rol || (req && req.user ? req.user.rol : '—');
    const jti = req && req.user ? (req.user.jti || null) : null;
    const ip = realIp(req);
    const ua = req && req.headers ? (req.headers['user-agent'] || null) : null;
    const rtype = opts.resource_type || null;
    const rid = opts.resource_id ? String(opts.resource_id) : null;
    const success = opts.success === false ? false : true;
    // Trae el último hash para encadenar. Si es la primera fila, prev=null.
    const prev = (await db.query('select row_hash from bitacora where row_hash is not null order by id desc limit 1')).rows[0];
    const prev_hash = prev ? prev.row_hash : null;
    // Hash de los campos (incluye prev_hash → cadena rota si alguien altera algo).
    const material = [prev_hash || '', usuario, rol, accion, detalle || '', ip || '', ua || '', jti || '', rtype || '', rid || '', String(success)].join('|');
    const row_hash = crypto.createHash('sha256').update(material, 'utf8').digest('hex');
    await db.query(
      'insert into bitacora(usuario,rol,accion,detalle,ip,user_agent,session_jti,resource_type,resource_id,success,prev_hash,row_hash) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
      [usuario, rol, accion, detalle || '', ip, ua, jti, rtype, rid, success, prev_hash, row_hash]
    );
    // Evaluar reglas de alerta (best-effort, en el mismo tick — no bloqueamos con await afuera de bit).
    evaluarAlertas({ usuario, rol, accion, detalle, ip, resource_type: rtype, resource_id: rid, success, ts: new Date().toISOString() });
  } catch (_e) { /* la bitácora nunca debe romper el flujo */ }
}

// Dispara alertas por SES a los admins activos. Se invoca desde bit() sin await.
function evaluarAlertas(fila) {
  if (!AL.ALERTAS_HABILITADAS || !sesEnabled()) return;
  (async () => {
    try {
      await AL.evaluar({
        db,
        adminEmails: async () => {
          // Trae emails y nombres de admins activos, descifrando al vuelo.
          const rows = (await db.query("select email, email_cifrado, nombre, nombre_cifrado from usuarios where rol='admin' and activo=true")).rows;
          return rows.map(u => {
            const email = descifraTexto(u.email_cifrado, u.email);
            const nombre = descifraTexto(u.nombre_cifrado, u.nombre) || email;
            return nombre ? `"${nombre}" <${email}>` : email;
          }).filter(Boolean);
        },
        armarAlertaHTML,
        sendSES,
        inlineImages: (function () {
          try {
            const buf = require('fs').readFileSync(path.join(__dirname, 'public', 'logo.png'));
            return [{ cid: 'polipay-logo', filename: 'polipay-logo.png', contentType: 'image/png', content: buf }];
          } catch (_e) { return []; }
        })(),
      }, fila);
    } catch (_e) { /* silencioso */ }
  })();
}

/* ---------- loaders de catálogo (coaccionan numeric→number) ---------- */
async function getParams() {
  const r = (await db.query('select * from params where id=1')).rows[0];
  return { IVA: Number(r.iva), tasa_int_amex: Number(r.tasa_int_amex), tasa_int_int: Number(r.tasa_int_int), fee_broxel: Number(r.fee_broxel), prodParams: r.prodparams, umbral_pld: Number(r.umbral_pld), umbral_caida_pct: Number(r.umbral_caida_pct), umbral_contracargos_pct: Number(r.umbral_contracargos_pct) };
}
async function getFeriados() { return (await db.query('select fecha::text as fecha from feriados order by fecha')).rows.map(r => r.fecha); }
// Orden fijo por id: si hubiera dos grupos con el mismo nombre (las transacciones se ligan por nombre), siempre gana el mismo (el de menor id), no el que Postgres devuelva primero.
async function getGrupos() { return (await db.query('select * from grupos order by id_grupo')).rows; }
async function getAfiliaciones() {
  const rows = (await db.query('select * from afiliaciones')).rows;
  return rows.map(a => ({ ...a, razon_social: descifraTexto(a.razon_social_cifrada, a.razon_social) }));
}
async function getAfilGrupo() { return (await db.query('select * from afil_grupo')).rows; }
async function getCostos() { return (await db.query('select * from costos')).rows; }
async function getCuentas() {
  const rows = (await db.query('select * from cuentas')).rows;
  return rows.map(c => ({
    ...c,
    clabe: descifraTexto(c.clabe_cifrada, c.clabe),
    banco: descifraTexto(c.banco_cifrado, c.banco),
    razon_social_beneficiario: descifraTexto(c.razon_social_beneficiario_cifrada, c.razon_social_beneficiario),
  }));
}
// Descifra si viene versionado (v1:...); si falla o es plaintext legacy, devuelve el fallback.
function descifraTexto(cifrado, fallback) {
  if (!cifrado) return fallback;
  const s = String(cifrado);
  if (!s.startsWith('v1:') && !s.startsWith('v2:') && !s.startsWith('plain:')) return fallback;
  try { return C.decryptString(cifrado); } catch (_e) { return fallback; }
}
async function getBancos() { return (await db.query('select * from bancos order by nombre')).rows; }

async function insertMany(table, cols, rows) {
  if (!rows.length) return;
  const CH = 300;
  for (let i = 0; i < rows.length; i += CH) {
    const chunk = rows.slice(i, i + CH);
    const ph = [], vals = [];
    chunk.forEach((r, ri) => { ph.push('(' + cols.map((_, ci) => '$' + (ri * cols.length + ci + 1)).join(',') + ')'); cols.forEach(c => vals.push(r[c])); });
    await db.query('insert into ' + table + '(' + cols.join(',') + ') values ' + ph.join(','), vals);
  }
}

/* ---------- estado / health ---------- */
const PKG_VERSION = require('./package.json').version || '0.0.0';
// Commit SHA: Render inyecta RENDER_GIT_COMMIT automáticamente en cada deploy;
// en local se lee del repo con git; si nada aplica, queda 'dev'.
const COMMIT_SHA = (() => {
  const env = process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || '';
  if (env) return env.slice(0, 7);
  try { return require('child_process').execSync('git rev-parse --short HEAD', { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); }
  catch (_e) { return 'dev'; }
})();
function estadoServicio() { return { ok: true, service: 'conciliacion-liquidacion', db: db.isReady(), backend: db.kind(), version: PKG_VERSION, commit: COMMIT_SHA, ts: Date.now() }; }
app.get('/healthz', (_req, res) => res.json(estadoServicio()));
app.get('/api/estado', (_req, res) => res.json(estadoServicio()));

/* ---------- login (Google Sign-In · whitelist) ---------- */
// Config pública para el front: Client ID de Google + roles (etiquetas).
app.get('/api/config-publica', (_req, res) => {
  res.json({ googleClientId: GOOGLE_CLIENT_ID, roles: ROLES, devMode: !GOOGLE_CLIENT_ID });
});

// Bypass DEV: sólo funciona cuando NO hay GOOGLE_CLIENT_ID (== ambiente local).
// Devuelve token del primer usuario admin activo (típicamente el bootstrap).
// En prod donde GOOGLE_CLIENT_ID está definido, responde 404.
// Solo desarrollo local: sin Google configurado y fuera de Render/producción. En producción estas rutas no existen.
const soloDev = () => !GOOGLE_CLIENT_ID && !process.env.RENDER && process.env.NODE_ENV !== 'production';
// Usuarios disponibles para "Entrar como…" (para probar cada rol en local).
app.get('/api/login/dev/usuarios', async (_req, res) => {
  if (!dbReady(res)) return;
  if (!soloDev()) return res.status(404).json({ error: 'no_disponible' });
  res.json((await db.query('select id, email, nombre, rol from usuarios where activo=true order by rol, nombre')).rows);
});
app.post('/api/login/dev', async (req, res) => {
  if (!dbReady(res)) return;
  if (!soloDev()) return res.status(404).json({ error: 'no_disponible' });
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  const u = email
    ? (await db.query('select * from usuarios where activo=true and lower(email)=$1', [email])).rows[0]
    : (await db.query("select * from usuarios where activo=true and rol='admin' order by id limit 1")).rows[0];
  if (!u) return res.status(email ? 404 : 500).json({ error: email ? 'usuario_no_existe' : 'sin_admin' });
  const safe = { id: u.id, email: u.email, nombre: u.nombre, rol: u.rol, rol_cards: rolCardsDe(u.rol, u.rol_cards), rol_cartera: rolCarteraDe(u.rol, u.rol_cartera), rol_solicitudes: rolSolicitudesDe(u.rol, u.rol_solicitudes) };
  res.json({ token: firmar(u), user: safe });
});

// Recibe un ID token de Google (Google Identity Services devuelve `credential`).
// Valida firma + audience contra nuestro Client ID. Solo pasa si el email
// está registrado como usuario ACTIVO en la BD (whitelist explícito).
app.post('/api/login/google', loginLimiter, async (req, res) => {
  if (!dbReady(res)) return;
  if (!googleClient) return res.status(503).json({ error: 'google_no_configurado', mensaje: 'GOOGLE_CLIENT_ID no está definido en el servidor.' });
  const { credential } = req.body || {};
  if (!credential) return res.status(400).json({ error: 'sin_credential' });
  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID });
    payload = ticket.getPayload();
  } catch (e) {
    await bit(req, 'login_fail', `google_invalido: ${e.message}`, { success: false, actor: { nombre: '(anónimo)', rol: '—' } });
    return res.status(401).json({ error: 'google_invalido', mensaje: e.message });
  }
  if (!payload || !payload.email || !payload.email_verified) {
    await bit(req, 'login_fail', 'email_no_verificado', { success: false, actor: { nombre: '(anónimo)', rol: '—' } });
    return res.status(401).json({ error: 'email_no_verificado' });
  }
  // Segundo blindaje opcional: exigir cuenta Google Workspace del dominio permitido (hd).
  if (ALLOWED_HD && String(payload.hd || '').toLowerCase() !== ALLOWED_HD) {
    await bit(req, 'login_fail', `dominio_no_permitido: ${payload.email} (hd=${payload.hd || '—'})`, { success: false, actor: { nombre: payload.email, rol: '—' } });
    return res.status(403).json({ error: 'dominio_no_permitido', mensaje: `Solo cuentas de ${ALLOWED_HD} pueden iniciar sesión.` });
  }
  const email = String(payload.email).toLowerCase();
  // Cutover: primero busca por email_hash (cifrado v0.7+); fallback a lower(email) para filas legacy.
  const emailHash = C.hmacEmail(email);
  let u = (await db.query('select * from usuarios where email_hash=$1', [emailHash])).rows[0];
  if (!u) u = (await db.query('select * from usuarios where lower(email)=lower($1)', [email])).rows[0];
  if (!u) {
    await bit(req, 'login_fail', `no_autorizado: ${email}`, { success: false, actor: { nombre: email, rol: '—' } });
    return res.status(403).json({ error: 'no_autorizado', mensaje: 'Este correo no tiene acceso. Pide a un administrador que te agregue en Sistema → Usuarios.' });
  }
  if (!u.activo) {
    await bit(req, 'login_fail', `inactivo: ${email}`, { success: false, actor: { nombre: u.nombre || email, rol: u.rol }, resource_type: 'usuario', resource_id: u.id });
    return res.status(403).json({ error: 'inactivo', mensaje: 'Tu usuario está desactivado. Contacta a un administrador.' });
  }
  // Enforcement MFA best-effort por rol. Google Identity Services (el flujo del
  // botón "Acceder con Google") NO incluye la claim amr en el ID token la mayoría
  // de las veces, aunque el usuario haya usado passkey/2FA — es una limitación
  // documentada. Por eso solo rechazamos cuando amr está presente y NO indica MFA
  // (indica sesión activa sin 2FA). El enforcement 100% real vive en Google
  // Workspace (admin.google.com → Security → 2-Step Verification → Enforcement).
  if (MFA_REQUIRED_ROLES.length && MFA_REQUIRED_ROLES.includes(String(u.rol).toLowerCase())) {
    const amrPresente = Array.isArray(payload.amr) && payload.amr.length > 0;
    if (amrPresente && !tieneMFA(payload)) {
      await bit(req, 'login_fail', `mfa_sin_metodo: ${email} rol=${u.rol} amr=${payload.amr.join(',')}`, { success: false, actor: { nombre: u.nombre || email, rol: u.rol }, resource_type: 'usuario', resource_id: u.id });
      return res.status(403).json({
        error: 'mfa_requerido',
        motivo: 'mfa_sin_metodo',
        mensaje: `Tu rol (${u.rol}) requiere verificación en dos pasos activa en tu cuenta Google. Actívala en https://myaccount.google.com/signinoptions/two-step-verification y vuelve a iniciar sesión.`,
      });
    }
  }
  // Actualiza nombre/foto/last-login (solo campos suaves; email y rol no se tocan).
  const nombre = u.nombre || payload.name || email;
  const fotoUrl = payload.picture || u.foto_url || null;
  await db.query(
    'update usuarios set nombre=$2, foto_url=$3, ultimo_login_at=now(), nombre_cifrado=$4, email_hash=coalesce(email_hash,$5), email_cifrado=coalesce(email_cifrado,$6) where id=$1',
    [u.id, nombre, fotoUrl, C.encrypt(nombre), C.hmacEmail(u.email), C.encrypt(u.email)]
  );
  u.nombre = nombre; u.foto_url = fotoUrl;
  // Registrar amr para tener visibilidad de qué logins usaron MFA reforzado por Google.
  const amrStr = Array.isArray(payload.amr) && payload.amr.length ? payload.amr.join(',') : 'none';
  await bit(req, 'login_google', `${email} · amr=${amrStr} · hd=${payload.hd || '—'}`, { actor: { nombre: u.nombre, rol: u.rol }, resource_type: 'usuario', resource_id: u.id });
  res.json({ token: firmar(u), user: safeUser(u) });
});
app.get('/api/yo', auth, (req, res) => res.json({ id: req.user.sub, nombre: req.user.nombre, email: req.user.email, rol: req.user.rol, rol_cards: req.user.rol_cards, rol_cartera: req.user.rol_cartera, rol_solicitudes: req.user.rol_solicitudes }));
// Cierra la sesión del server-side: agrega el jti a la blacklist para que el mismo token no vuelva a autenticar.
app.post('/api/logout', auth, (req, res) => {
  if (req.user.jti) REVOKED_JTI.add(req.user.jti);
  res.json({ ok: true });
});

/* ---------- Administración de usuarios (panel único) ----------
   Un solo lugar para los usuarios de todos los sistemas: POS Settlement, Tareas Ops y Polipay Cards Settlement.
   Administrador → todos los roles. Administrador Cards → solo los usuarios con rol de Cards (no ve ni toca los demás). */
const SISTEMAS = { pos: 'POS Settlement', tareas: 'Tareas Ops', cards: 'Cards', cartera: 'Credit Solvendom', solicitudes: 'Solicitudes de clientes', admin: 'Administración' };
const ROLES_POS = ROLES_VALIDOS.filter(r => !ROLES_SOLO_CARDS.includes(r) && !ROLES_SOLO_CARTERA.includes(r) && !ROLES_SOLO_PORTAL.includes(r));           // admin, operador, tesoreria, bancos, consulta, inventario
// A qué sistemas entra una persona: POS y Tareas por su rol de POS; Cards por su rol de Cards (independiente); el panel, un administrador.
function sistemasDe(rol, rolCards, rolCartera, rolSol) {
  const s = [];
  if (ROLES_POS.includes(rol)) { s.push('pos'); if (rol !== 'inventario') s.push('tareas'); }
  if (rolCardsDe(rol, rolCards)) s.push('cards');
  if (rolCarteraDe(rol, rolCartera)) s.push('cartera');
  if (rolSolicitudesDe(rol, rolSol)) s.push('solicitudes');
  if (rol === 'admin' || rol === 'cards_admin') s.push('admin');
  return s;
}
// POS Settlement: administrador (todo). Administrador Cards: solo usuarios con rol de Cards y solo su rol de Cards.
const esAdminPos = req => req.user.rol === 'admin';
// Roles de Cartera asignables: el administrador (fijo) y los que se definen en Cartera (tabla cartera_roles).
async function rolesCartera() {
  return require('./lib/mesa/roles.js').lista();   // roles fijos de la mesa de control (administrador, ejecutivo, analista, cumplimiento, mesa, consulta)
}
app.get('/api/admin/roles', auth, requiereRol('admin', 'cards_admin'), async (req, res) => {
  const fila = id => ({ id, nombre: ROLES[id] });
  let cartera = [];
  try { if (esAdminPos(req)) cartera = await rolesCartera(); } catch (_e) { /* sin schema de Cartera: la lista queda vacía */ }
  res.json({ sistemas: SISTEMAS, pos: esAdminPos(req) ? ROLES_POS.map(fila) : [], cards: CARDS_ROLES.map(fila), cartera, solicitudes: esAdminPos(req) ? require('./lib/solicitudes/flujo.js').lista() : [], puede_pos: esAdminPos(req) });
});
app.get('/api/usuarios', auth, requiereRol('admin', 'cards_admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const rows = (await db.query(esAdminPos(req)
    ? "select id,email,email_cifrado,nombre,nombre_cifrado,rol,rol_cards,rol_cartera,rol_solicitudes,activo,ultimo_login_at,creado_at,creado_por,foto_url from usuarios where rol <> 'cliente' order by activo desc, rol, email"
    : 'select id,email,email_cifrado,nombre,nombre_cifrado,rol,rol_cards,rol_cartera,rol_solicitudes,activo,ultimo_login_at,creado_at,creado_por,foto_url from usuarios where rol = any($1::text[]) order by activo desc, rol, email', esAdminPos(req) ? [] : [ROLES_SOLO_CARDS])).rows;
  res.json(rows.map(u => ({
    id: u.id,
    email: descifraTexto(u.email_cifrado, u.email),
    nombre: descifraTexto(u.nombre_cifrado, u.nombre),
    rol: u.rol, rol_pos: ROLES_POS.includes(u.rol) ? u.rol : '', rol_cards: rolCardsDe(u.rol, u.rol_cards) || '', rol_cartera: rolCarteraDe(u.rol, u.rol_cartera) || '', rol_solicitudes: rolSolicitudesDe(u.rol, u.rol_solicitudes) || '',
    activo: u.activo, sistemas: sistemasDe(u.rol, u.rol_cards, u.rol_cartera, u.rol_solicitudes),
    ultimo_login_at: u.ultimo_login_at, creado_at: u.creado_at, creado_por: u.creado_por, foto_url: u.foto_url,
  })));
});
app.post('/api/usuarios', auth, requiereRol('admin', 'cards_admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const b = req.body || {};
  const email = String(b.email || '').trim().toLowerCase();
  const nombre = String(b.nombre || '').trim();
  const activo = b.activo === false ? false : true;
  // Rol en POS Settlement/Tareas y rol en Cards, por separado. `rol` (un solo valor) sigue aceptándose por compatibilidad.
  let rolPos = b.rol_pos !== undefined ? String(b.rol_pos || '').trim() : null, rolCards = b.rol_cards !== undefined ? String(b.rol_cards || '').trim() : null;
  if (rolPos === null && rolCards === null) { const r = String(b.rol || '').trim(); if (ROLES_SOLO_CARDS.includes(r)) { rolPos = ''; rolCards = r; } else { rolPos = r; rolCards = ''; } }
  rolPos = rolPos || ''; rolCards = rolCards || '';
  let rolCartera = b.rol_cartera !== undefined ? String(b.rol_cartera || '').trim() : null;
  if (rolCartera === null && b.rol === 'cartera') rolCartera = 'operador';
  rolCartera = rolCartera || '';
  let rolSol = b.rol_solicitudes !== undefined ? String(b.rol_solicitudes || '').trim() : null;      // null = no se tocó (se conserva el que ya tiene)
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'email_invalido' });
  if (!nombre) return res.status(400).json({ error: 'nombre_requerido' });
  if (rolPos && !ROLES_POS.includes(rolPos)) return res.status(400).json({ error: 'rol_invalido', mensaje: 'Rol de POS Settlement no válido.' });
  if (rolCards && !CARDS_ROLES.includes(rolCards)) return res.status(400).json({ error: 'rol_invalido', mensaje: 'Rol de Cards no válido.' });
  if (rolCartera) {
    if (!esAdminPos(req)) return res.status(400).json({ error: 'rol_invalido', mensaje: 'Solo un administrador asigna el acceso a Credit Solvendom.' });
    let okRol = false;
    try { okRol = (await rolesCartera()).some(r => r.id === rolCartera); } catch (_e) { okRol = false; }
    if (!okRol) return res.status(400).json({ error: 'rol_invalido', mensaje: 'Rol de Credit Solvendom no válido.' });
  }
  if (rolSol) {
    if (!esAdminPos(req)) return res.status(400).json({ error: 'rol_invalido', mensaje: 'Solo un administrador asigna el acceso al portal de solicitudes.' });
    if (!require('./lib/solicitudes/flujo.js').lista().some(r => r.id === rolSol)) return res.status(400).json({ error: 'rol_invalido', mensaje: 'Rol del portal de solicitudes no válido.' });
  }
  if (!b.id && !rolPos && !rolCards && !rolCartera && !rolSol) return res.status(400).json({ error: 'rol_requerido', mensaje: 'Asigna al menos un acceso: POS Settlement, Cards, Credit Solvendom o el portal de solicitudes.' });
  if (b.id && !rolPos && !rolCards && !rolCartera && rolSol === '') { /* sin ningún acceso (se valida más abajo contra el rol existente) */ }
  if (!esAdminPos(req) && rolPos) return res.status(400).json({ error: 'rol_invalido', mensaje: 'Solo un administrador asigna roles de POS Settlement.' });
  if (rolPos === 'admin') { rolCards = ''; rolCartera = ''; rolSol = ''; }   // el administrador ya tiene acceso total a Cards, Cartera y al portal de solicitudes
  // Lo que se guarda: con rol de POS, `rol` = ese rol y `rol_cards` = el de Cards (o nada); sin rol de POS, `rol` = el rol de Cards.
  const rolGuardar = rolPos || rolCards || (rolCartera ? 'cartera' : '') || (rolSol ? 'solicitudes' : ''), rolCardsGuardar = rolPos ? (rolCards || null) : null, rolCarteraGuardar = rolCartera || null;
  if (b.id) {
    // Edición
    const id = parseInt(b.id, 10);
    const existente = (await db.query('select id,rol from usuarios where id=$1', [id])).rows[0];
    if (!existente || existente.rol === 'cliente' || (!esAdminPos(req) && !ROLES_SOLO_CARDS.includes(existente.rol))) return res.status(404).json({ error: 'no_existe', mensaje: 'Ese usuario no existe o no lo puedes administrar.' });
    const actual = (await db.query('select rol, rol_cards, rol_cartera, rol_solicitudes from usuarios where id=$1', [id])).rows[0];
    const rolSolGuardar = rolSol === null ? (actual.rol_solicitudes || null) : (rolSol || null);
    // Quien solo entra al portal conserva ese rol de base si no se le dio otro acceso.
    const rolBase = rolGuardar || (rolSolGuardar ? 'solicitudes' : '');
    if (!rolBase) return res.status(400).json({ error: 'rol_requerido', mensaje: 'Asigna al menos un acceso: POS Settlement, Cards, Credit Solvendom o el portal de solicitudes.' });
    if (id === parseInt(req.user.sub, 10) && (actual.rol !== rolBase || (actual.rol_cards || null) !== rolCardsGuardar || (actual.rol_cartera || null) !== rolCarteraGuardar || (actual.rol_solicitudes || null) !== rolSolGuardar || !activo))
      return res.status(409).json({ error: 'no_te_edites', mensaje: 'No puedes cambiar tus propios accesos ni desactivarte.' });
    // Regla: no permitas quedarte sin admins activos.
    if ((existente.rol === 'admin') && (rolBase !== 'admin' || !activo)) {
      const admins = (await db.query("select count(*)::int as n from usuarios where rol='admin' and activo=true and id<>$1", [id])).rows[0].n;
      if (admins === 0) return res.status(409).json({ error: 'ultimo_admin', mensaje: 'No puedes dejar el sistema sin al menos un administrador activo.' });
    }
    const dupE = (await db.query('select id from usuarios where id<>$1 and (email_hash=$2 or lower(email)=lower($3))', [id, C.hmacEmail(email), email])).rows[0];
    if (dupE) return res.status(409).json({ error: 'email_duplicado', mensaje: 'Ese correo ya pertenece a otro usuario.' });
    await db.query(
      'update usuarios set email=$2, nombre=$3, rol=$4, rol_cards=$9, rol_cartera=$10, rol_solicitudes=$11, activo=$5, email_hash=$6, email_cifrado=$7, nombre_cifrado=$8 where id=$1',
      [id, email, nombre, rolBase, activo, C.hmacEmail(email), C.encrypt(email), C.encrypt(nombre), rolCardsGuardar, rolCarteraGuardar, rolSolGuardar]
    );
    olvidarRol(id);
    await bit(req, 'usuario_editar', `email=${email} pos=${rolPos || '—'} cards=${rolCards || '—'} cartera=${rolCartera || '—'} solicitudes=${rolSolGuardar || '—'} activo=${activo}`, { resource_type: 'usuario', resource_id: id });
    anotarAccesoCartera(req, email, rolPos, rolCartera, 'cambió');
    return res.json({ ok: true, id });
  }
  // Alta (dedupe por hash + fallback a lower(email) para legacy)
  const eHash = C.hmacEmail(email);
  const dup = (await db.query('select id, rol from usuarios where email_hash=$1 or lower(email)=lower($2)', [eHash, email])).rows[0];
  if (dup) return res.status(409).json({ error: 'email_duplicado', mensaje: !esAdminPos(req) && !ROLES_SOLO_CARDS.includes(dup.rol) ? 'Ese correo ya tiene un usuario con acceso a POS Settlement. Un administrador debe asignarle el acceso a Cards.' : 'Ese correo ya tiene usuario.' });
  const r = await db.query(
    'insert into usuarios(email,nombre,rol,rol_cards,rol_cartera,rol_solicitudes,activo,creado_por,email_hash,email_cifrado,nombre_cifrado) values($1,$2,$3,$9,$10,$11,$4,$5,$6,$7,$8) returning id',
    [email, nombre, rolGuardar, activo, req.user.nombre || req.user.email, C.hmacEmail(email), C.encrypt(email), C.encrypt(nombre), rolCardsGuardar, rolCarteraGuardar, rolSol || null]
  );
  await bit(req, 'usuario_alta', `email=${email} pos=${rolPos || '—'} cards=${rolCards || '—'} cartera=${rolCartera || '—'} solicitudes=${rolSol || '—'}`, { resource_type: 'usuario', resource_id: r.rows[0].id });
  anotarAccesoCartera(req, email, rolPos, rolCartera, 'dio de alta');
  // Correo de bienvenida (best-effort, no bloquea el alta).
  let mail = { ok: false, motivo: 'ses_no_configurado' };
  if (activo && sesEnabled()) {
    try {
      const invitadoPor = req.user.nombre || req.user.email || '';
      const { subject, html, textFallback } = armarBienvenidaHTML({ email, nombre, rol: rolGuardar, rol_cards: rolCardsGuardar }, invitadoPor, { logoSrc: 'cid:polipay-logo' });
      const logoPath = path.join(__dirname, 'public', 'logo.png');
      const logoBuf = require('fs').readFileSync(logoPath);
      const inlineImages = [{ cid: 'polipay-logo', filename: 'polipay-logo.png', contentType: 'image/png', content: logoBuf }];
      const messageId = await sendSES({ to: [`"${nombre.replace(/["<>\r\n,;]/g, ' ')}" <${email}>`], subject, html, textFallback, inlineImages });
      mail = { ok: true, messageId };
      await bit(req, 'usuario_bienvenida', `→ ${email} (${messageId})`);
    } catch (e) {
      mail = { ok: false, motivo: 'ses_error', error: e.message };
      await bit(req, 'usuario_bienvenida_error', `→ ${email} · ${e.message}`);
    }
  } else if (!activo) {
    mail = { ok: false, motivo: 'usuario_inactivo' };
  }
  res.json({ ok: true, id: r.rows[0].id, mail });
});
app.delete('/api/usuarios/:id', auth, requiereRol('admin', 'cards_admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const id = parseInt(req.params.id, 10);
  if (id === parseInt(req.user.sub, 10)) return res.status(409).json({ error: 'no_te_borres', mensaje: 'No puedes borrar tu propio usuario.' });
  const u = (await db.query('select rol,email from usuarios where id=$1', [id])).rows[0];
  if (!u || (!esAdminPos(req) && !ROLES_SOLO_CARDS.includes(u.rol))) return res.status(404).json({ error: 'no_existe', mensaje: 'Ese usuario no existe o no lo puedes administrar.' });
  if (u.rol === 'admin') {
    const admins = (await db.query("select count(*)::int as n from usuarios where rol='admin' and activo=true and id<>$1", [id])).rows[0].n;
    if (admins === 0) return res.status(409).json({ error: 'ultimo_admin', mensaje: 'No puedes borrar al último administrador activo.' });
  }
  await db.query('delete from usuarios where id=$1', [id]);
  olvidarRol(id);
  await bit(req, 'usuario_baja', `email=${u.email}`, { resource_type: 'usuario', resource_id: id });
  res.json({ ok: true });
});

/* ============================================================================
   CATÁLOGOS
   ========================================================================= */
// Descarga del catálogo grupo × afiliación × tasas × costos como está ahora.
// IMPORTANTE: debe declararse ANTES de `/api/catalogo/:tipo` — Express
// matchearía `:tipo = "grupos-full.xlsx"` y devolvería 404.
// Catálogo de MCC: se registra ANTES del handler paramétrico /api/catalogo/:tipo (si no, "mcc" caería ahí).
app.get('/api/catalogo/mcc', auth, (req, res) => res.json(MCC.CATALOGO));
app.get('/api/catalogo/grupos-full.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const [grupos, afilGrupo, afiliaciones, costos] = await Promise.all([getGrupos(), getAfilGrupo(), getAfiliaciones(), getCostos()]);
  const grupoPor = id => grupos.find(g => String(g.id_grupo) === String(id));
  const afilPor  = n  => afiliaciones.find(a => String(a.numero_afiliacion) === String(n));
  const costoPor = n  => costos.find(c => String(c.numero_afiliacion) === String(n));
  // Las tasas se descargan como NÚMERO DE PORCENTAJE (2.5 = 2.5 %), con sufijo _pct: así se capturan sin pensar en decimales.
  const HEAD = ['id_grupo', 'nombre_cliente', 'numero_afiliacion', 'razon_social',
    'tasa_pac_tdd_pct', 'tasa_pac_tdc_pct', 'tasa_pac_amex_pct', 'tasa_pac_int_pct',
    'costo_x_trx', 'pct_banca_pct', 'int_tdd_pct', 'int_tdc_pct', 'int_amex_pct', 'int_int_pct', 'fee_broxel_pct',
    // Tasa de descuento = intercambio del producto + fee Broxel (costo total del
    // adquirente por esa transacción, antes del margen sobre la tasa pactada).
    'tasa_descuento_tdd_pct', 'tasa_descuento_tdc_pct', 'tasa_descuento_amex_pct', 'tasa_descuento_int_pct',
    'mcc', 'descripcion_giro'];
  // fracción (0.025) → número de porcentaje (2.5), con 4 decimales de precisión de la fracción (0.0028 → 0.28)
  // Sin recorte de decimales (12 cifras significativas): 0.0028 → 0.28, 0.01955555 → 1.955555; así re-subir sin editar nunca genera cambios fantasma.
  const aPct = n => Number((Number(n) * 100).toPrecision(12));
  const filas = afilGrupo.map(ag => {
    const g = grupoPor(ag.id_grupo) || {};
    const af = afilPor(ag.numero_afiliacion) || {};
    const co = costoPor(ag.numero_afiliacion) || {};
    const intTdd  = co.int_tdd  == null ? null : Number(co.int_tdd);
    const intTdc  = co.int_tdc  == null ? null : Number(co.int_tdc);
    const intAmex = co.int_amex == null ? null : Number(co.int_amex);
    const intInt  = co.int_int  == null ? null : Number(co.int_int);
    const feeBroxel = co.fee_broxel == null ? null : Number(co.fee_broxel);
    // OJO: E.round2 redondea a centésimas del NÚMERO (pensado para pesos), no
    // sirve para tasas fraccionarias como 0.0028 (se volvería 0.00). Aquí
    // necesitamos 4 decimales — equivalen a 2 decimales al mostrarse como %.
    const round4 = n => Math.round(n * 10000) / 10000;
    const descuento = intX => (intX == null || feeBroxel == null) ? '' : aPct(round4(intX + feeBroxel));
    return [
      ag.id_grupo, g.nombre_cliente || '', ag.numero_afiliacion, af.razon_social || '',
      aPct(ag.tasa_pac_tdd || 0), aPct(ag.tasa_pac_tdc || 0),
      aPct(ag.tasa_pac_amex || 0), aPct(ag.tasa_pac_int || 0),
      Number(ag.costo_x_trx || 0), aPct(ag.pct_banca || 0),
      intTdd == null ? '' : aPct(intTdd), intTdc == null ? '' : aPct(intTdc),
      intAmex == null ? '' : aPct(intAmex), intInt == null ? '' : aPct(intInt),
      feeBroxel == null ? '' : aPct(feeBroxel),
      descuento(intTdd), descuento(intTdc), descuento(intAmex), descuento(intInt),
      af.mcc == null ? '' : String(af.mcc).padStart(4, '0'), af.descripcion_giro || '',
    ];
  });
  filas.sort((a, b) => String(a[1]).localeCompare(String(b[1])) || String(a[2]).localeCompare(String(b[2])));
  const iso = new Date().toISOString().slice(0, 10);
  // Las columnas de tasa (sufijo _pct) van como número de porcentaje (2.5 = 2.5 %), sin signo %: se capturan tal cual.
  // Índices 0-based: 4-7 (tasas pactadas), 9 (%banca), 10-14 (intercambio + fee Broxel), 15-18 (tasa de descuento calculada).
  // costo_x_trx (col 8) es un MONTO en MXN, no una tasa.
  const colsPct = [4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18];
  const sheet = {
    name: 'Grupos', aoa: [HEAD, ...filas],
    fmt: { z: '0.00##', cols: colsPct, rowFrom: 1 },
  };
  const instrucciones = {
    name: 'Instrucciones', cols: [{ wch: 30 }, { wch: 110 }],
    aoa: [
      ['Modificar grupos y afiliaciones por layout', ''],
      ['', ''],
      ['Cómo se usa', 'Cambia las celdas de la hoja «Grupos» y súbelo en Grupos → «Modificar por layout». El sistema te muestra cada cambio (antes → después) y solo se guarda cuando confirmas.'],
      ['Una fila', 'Es una relación grupo ↔ afiliación. Para agregar una relación nueva agrega una fila; el layout no borra: lo que quites del archivo se queda como está (para eliminar usa la pantalla).'],
      ['Celda vacía', 'No cambia nada. Una celda vacía NO se convierte en 0. En una relación nueva, vacío en tasas significa 0 (el sistema te avisa).'],
      ['Tasas (columnas _pct)', 'Escribe el PORCENTAJE como número normal: 2.5 significa 2.5%, 0.28 significa 0.28%, 16 significa 16%. No uses fracciones como 0.025. Debe ser menor a 100.'],
      ['Formato de celda', 'No cambies el formato de las celdas a «Porcentaje» ni pegues celdas con formato %: si lo haces, el sistema lo detecta y las lee como el porcentaje que ves (2.5 %), y te lo avisa. Lo más seguro es escribir 2.5 con formato Número o General.'],
      ['Avisos de escala', 'Si una tasa parece capturada en otra escala (muy pequeña, un salto de 5 veces o más, o muy alta), el sistema lo marca y te pide confirmar que lo revisaste antes de aplicar.'],
      ['Glosario de columnas', 'tasa_pac_*_pct = tasa pactada con el comercio por producto · pct_banca_pct = % banca (Telematic) · int_*_pct = intercambio (costo) por producto · fee_broxel_pct = fee Broxel · tasa_descuento_*_pct = intercambio + fee (solo informativa) · costo_x_trx = pesos por transacción. El sufijo _pct indica la unidad: porcentaje. Todas las tasas deben venir con _pct o todas sin él (archivo anterior).'],
      ['PARAM', 'En int_amex_pct, int_int_pct y fee_broxel_pct, escribe PARAM para volver a usar el valor de Parámetros. (El 0 significa cero de verdad.)'],
      ['costo_x_trx', 'Monto en pesos por transacción (no es porcentaje).'],
      ['id_grupo', 'Es la LLAVE del grupo (cuentas de liquidación, conceptos SPEI, cortes, retenciones): no se cambia por layout. Un id distinto crea OTRO grupo, y no puede llamarse igual que uno existente. Para renumerar un grupo pide apoyo de Sistemas.'],
      ['nombre_cliente', 'Las transacciones se asignan al grupo por este NOMBRE. Renombrar un grupo deja sin grupo (sin tasas ni cuenta) las transacciones ya cargadas con el nombre anterior; la simulación te dice cuántas son.'],
      ['Afiliación compartida', 'La razón social, el MCC y los costos (int_*_pct, fee_broxel_pct) son de la afiliación y aplican a todos sus grupos: si aparece en varias filas, deben decir lo mismo.'],
      ['Grupo nuevo', 'Un grupo nuevo necesita nombre_cliente. Si cambias el nombre de uno existente, el sistema lo marca y solo lo renombra si lo confirmas.'],
      ['MCC', 'Código de hasta 4 dígitos del catálogo; la descripción del giro se llena sola.'],
      ['Encabezados', 'Si un encabezado trae «%» (por ejemplo «Fee Broxel (%)»), se lee como porcentaje. Para evitar dudas, deja los encabezados como se descargan.'],
      ['Columnas que no se leen', 'tasa_descuento_*_pct y descripcion_giro se calculan al descargar; cambiarlas no hace nada.'],
      ['Errores', 'Si una fila tiene error no se guarda nada del archivo (todo o nada); corrige y vuelve a subirlo.'],
    ],
    styles: [{ cell: 'A1', style: { font: { bold: true, size: 14 } } }, { range: 'A3:A20', style: { font: { bold: true } } }],
  };
  await bit(req, 'catalogo', `descargó grupos-full: ${filas.length} relaciones`);
  enviarXLSX(res, `catalogo_grupos_${iso}.xlsx`, X.buildXLSX([sheet, instrucciones]));
});

// Descarga del catálogo de cuentas de liquidación con las mismas columnas que
// la plantilla de importación (id_grupo, numero_afiliacion, nombre_comercial,
// razon_social_beneficiario, banco, clabe). Se registra ANTES del handler
// paramétrico por la misma razón que grupos-full.xlsx.
// Comercios que han llegado en las transacciones de un grupo (últimos 120 días), con cuántas llevan y si ya tienen CLABE propia.
// Sirve para elegir el comercio al dar de alta su cuenta, sin escribir el nombre a mano. Va ANTES de /api/catalogo/:tipo.
app.get('/api/catalogo/comercios', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const idg = parseInt((req.query || {}).id_grupo, 10);
  if (!idg) return res.status(400).json({ error: 'grupo' });
  const [grupos, cuentas] = [await getGrupos(), await getCuentas()];
  const g = grupos.find(x => String(x.id_grupo) === String(idg));
  if (!g) return res.status(404).json({ error: 'grupo_no_existe' });
  const rows = (await db.query("select cliente, comercio, numero_afiliacion, count(*)::int n from transacciones where creado_at > now() - interval '120 days' and coalesce(comercio,'') <> '' group by 1,2,3")).rows
    .filter(r => nrm(r.cliente) === nrm(g.nombre_cliente));
  const porComercio = new Map();
  for (const r of rows) {
    const k = RC.norm(r.comercio); const e = porComercio.get(k) || { comercio: r.comercio, n: 0, afiliaciones: new Set() };
    e.n += r.n; if (r.numero_afiliacion) e.afiliaciones.add(r.numero_afiliacion); porComercio.set(k, e);
  }
  const conCuenta = new Set(cuentas.filter(c => c.comercio && String(c.id_grupo) === String(idg)).map(c => RC.norm(c.comercio)));
  res.json([...porComercio.values()].sort((a, b) => b.n - a.n).slice(0, 300).map(e => ({ comercio: e.comercio, n: e.n, afiliaciones: [...e.afiliaciones], con_cuenta: conCuenta.has(RC.norm(e.comercio)) })));
});

app.get('/api/catalogo/cuentas.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const [cuentas, grupos] = await Promise.all([getCuentas(), getGrupos()]);
  const nombreDe = idg => { const g = grupos.find(x => String(x.id_grupo) === String(idg)); return g ? g.nombre_cliente : ''; };
  const HEAD = ['id_grupo', 'nombre_cliente', 'numero_afiliacion', 'nombre_comercial',
    'razon_social_beneficiario', 'banco', 'codigo_banco', 'clabe', 'comercio'];
  const filas = cuentas.map(c => [
    c.id_grupo, nombreDe(c.id_grupo), c.numero_afiliacion || '',
    c.nombre_comercial || '', c.razon_social_beneficiario || '',
    c.banco || '', c.codigo_banco == null ? '' : c.codigo_banco,
    c.clabe || '', c.comercio || '',
  ]);
  filas.sort((a, b) => String(a[1]).localeCompare(String(b[1])) || String(a[2]).localeCompare(String(b[2])));
  const iso = new Date().toISOString().slice(0, 10);
  const sheet = { name: 'Cuentas', aoa: [HEAD, ...filas] };
  await bit(req, 'catalogo', `descargó cuentas: ${filas.length} cuentas`);
  enviarXLSX(res, `catalogo_cuentas_${iso}.xlsx`, X.buildXLSX([sheet]));
});

app.get('/api/catalogo/:tipo', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const t = req.params.tipo;
  try {
    if (t === 'grupos') return res.json(await getGrupos());
    if (t === 'afiliaciones') return res.json(await getAfiliaciones());
    if (t === 'afilgrupo') return res.json(await getAfilGrupo());
    if (t === 'costos') return res.json(await getCostos());
    if (t === 'cuentas') return res.json(await getCuentas());
    if (t === 'bancos') return res.json(await getBancos());
    if (t === 'feriados') return res.json(await getFeriados());
    if (t === 'params') return res.json(await getParams());
    if (t === 'grupos-full') { // grupos+afiliaciones+tasas+costos combinado para la vista
      const [ag, af, co] = await Promise.all([getAfilGrupo(), getAfiliaciones(), getCostos()]);
      const grp = await getGrupos();
      return res.json({ grupos: grp, afilGrupo: ag, afiliaciones: af, costos: co });
    }
    res.status(404).json({ error: 'tipo_desconocido' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Guardar parámetros (admin) + recalcular fechas de liquidación
app.put('/api/catalogo/params', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const p = req.body || {};
  await db.query('update params set iva=$1,tasa_int_amex=$2,tasa_int_int=$3,fee_broxel=$4,prodparams=$5,umbral_pld=$6,umbral_caida_pct=$7,umbral_contracargos_pct=$8 where id=1',
    [p.IVA, p.tasa_int_amex, p.tasa_int_int, p.fee_broxel, JSON.stringify(p.prodParams), Number(p.umbral_pld) || 100000, Number(p.umbral_caida_pct) || 30, Number(p.umbral_contracargos_pct) || 1]);
  await bit(req, 'params', 'actualizó parámetros del ciclo');
  const n = await recalcularFechasLiq();
  res.json({ ok: true, recalculadas: n });
});

/* Modificación de grupos y afiliaciones por LAYOUT (Excel/CSV). Dos pasos: simular (por defecto: no escribe nada, devuelve cada cambio) y aplicar (aplicar=1,
   con la huella de lo simulado). Las reglas viven en lib/catalogo-layout.js. Todo o nada: con un solo error no se guarda nada. */
/* Lee el layout subido: .xlsx/.xls con la hoja «Grupos»; .csv/.tsv/.txt siempre como UTF-8 (con respaldo latin1 si no es UTF-8 válido). */
function leerLayout(req) {
  const LA = require('./lib/catalogo-layout-aplicar.js');
  if (req.file) {
    const nombre = String(req.file.originalname || '').toLowerCase();
    if (/\.(csv|tsv|txt)$/.test(nombre)) {
      let t = req.file.buffer.toString('utf8'); if (t.includes('\uFFFD')) t = req.file.buffer.toString('latin1');
      return { ...X.parseCSVText(t), hash: LA.hashArchivo(req.file.buffer) };
    }
    return { ...X.parseBuffer(req.file.buffer, { hoja: 'Grupos', pctFmt: true }), hash: LA.hashArchivo(req.file.buffer) };
  }
  const csv = String((req.body && req.body.csv) || '');
  return { ...X.parseCSVText(csv), hash: LA.hashArchivo(csv) };
}
async function layoutGrupos(req, res) {
  if (!dbReady(res)) return;
  const LA = require('./lib/catalogo-layout-aplicar.js');
  try {
    const parsed = leerLayout(req);
    const ctx = { db: { query: (t, p) => db.query(t, p), tx: fn => db.tx(fn) }, params: getParams, descifra: descifraTexto, cifra: C.encrypt, ult3: E.ult3, MCC };
    const aplicar = String((req.body && req.body.aplicar) || '') === '1';
    if (!aplicar) { const { vista } = await LA.simular(ctx, parsed); return res.json({ ok: true, aplicado: false, plan: vista }); }
    const r = await LA.aplicar(ctx, parsed, { huella: req.body.huella, renombrar: String(req.body.renombrar || '') === '1', confirmoEscala: String(req.body.confirmo_escala || '') === '1' });
    for (const linea of r.bitacora) await bit(req, 'catalogo', linea);
    res.json({ ok: true, aplicado: true, ...r.resultado });
  } catch (e) {
    if (e instanceof LA.ErrorLayout) return res.status(e.codigo === 'layout_con_errores' ? 422 : e.codigo === 'demasiadas_filas' ? 413 : 409).json({ error: e.codigo, mensaje: e.message, plan: e.plan });
    console.error('layout grupos:', e && e.message);
    res.status(500).json({ error: 'no_se_guardo', mensaje: 'No se guardó nada: hubo un error al escribir en la base. Vuelve a intentar; si se repite, avisa a Sistemas.' });
  }
}
app.post('/api/catalogo/grupos-layout', auth, requiereRol('admin'), upload.single('archivo'), validaArchivo, layoutGrupos);

// Alta/edición de grupo+afiliación (admin)
app.post('/api/catalogo/grupo-afiliacion', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const b = req.body || {};
  const idg = parseInt(b.id_grupo, 10); const afil = String(b.numero_afiliacion || '').replace(/\D/g, '');
  if (!idg || !afil || !String(b.nombre_cliente || '').trim()) return res.status(400).json({ error: 'faltan_datos' });
  for (const [k, v] of [['tdd', b.tasa_pac_tdd], ['tdc', b.tasa_pac_tdc], ['amex', b.tasa_pac_amex], ['int', b.tasa_pac_int], ['banca', b.pct_banca]]) {
    const val = Number(v) || 0; if (val < 0 || val >= 1) return res.status(400).json({ error: `tasa ${k} fuera de [0,1)` });
  }
  // Un grupo ya existente NO se renombra en silencio: el upsert cambiaba el nombre de TODAS sus afiliaciones (así "DEAL" apareció como "NOVEK").
  // Y las transacciones se ligan al grupo por NOMBRE: renombrar deja sin grupo las ya cargadas con el nombre anterior.
  const LAYN = require('./lib/catalogo-layout.js'), LAP = require('./lib/catalogo-layout-aplicar.js');
  const nombreNuevo = String(b.nombre_cliente).replace(/\s+/g, ' ').trim();
  const existente = (await db.query('select nombre_cliente from grupos where id_grupo=$1', [idg])).rows[0];
  const cambiaNombre = !!existente && String(existente.nombre_cliente || '').replace(/\s+/g, ' ').trim() !== nombreNuevo;
  if (cambiaNombre) {
    const im = await LAP.impactoRenombre((t, p) => db.query(t, p), existente.nombre_cliente, nombreNuevo);
    if (im.efecto !== 'ninguno' && im.pendientes > 0) return res.status(409).json({ error: 'renombre_con_pendientes', pendientes: im.pendientes,
      mensaje: `El grupo #${idg} ("${existente.nombre_cliente}") tiene ${im.pendientes} transacciones aprobadas PENDIENTES DE CORTE (desde la liquidación del ${im.primera_pendiente}) con ese nombre. Renombrarlo ahora las dejaría SIN GRUPO (sin tasas ni cuenta) en el siguiente corte. Hazlo después de generar el corte de esas fechas.` });
    if (b.confirmar_renombrar !== true) {
      const n = (await db.query('select count(*)::int n from afil_grupo where id_grupo=$1', [idg])).rows[0].n;
      return res.status(409).json({ error: 'renombra_grupo', actual: existente.nombre_cliente, nuevo: nombreNuevo, afiliaciones: n, transacciones: im.transacciones,
        mensaje: `El grupo #${idg} se llama "${existente.nombre_cliente}". Si continúas, se renombra a "${nombreNuevo}" y el cambio aplica a sus ${n} afiliación(es).${im.efecto !== 'ninguno' && im.transacciones ? ` Ojo: ${im.transacciones} transacciones ya cargadas llegan con el nombre anterior y quedarían SIN GRUPO (sin tasas ni cuenta).` : ''}` });
    }
  }
  // Un nombre no puede repetirse entre grupos (sin acentos, mayúsculas ni espacios de más): dos grupos con el mismo nombre dejan ambigua la liquidación.
  // Se revisa y se escribe bajo el MISMO candado que el layout, para que una alta guiada y un layout no se crucen.
  try {
    await db.tx(async t => {
      await t.query('select pg_advisory_xact_lock($1)', [LAP.LOCK_ID]);
      const choca = (await t.query('select id_grupo, nombre_cliente from grupos')).rows.find(g => g.id_grupo !== idg && LAYN.normNombre(g.nombre_cliente) === LAYN.normNombre(nombreNuevo));
      if (choca) { const er = new Error('nombre_duplicado'); er.nombreDuplicado = choca.id_grupo; throw er; }
      await t.query('insert into grupos(id_grupo,nombre_cliente,activo) values($1,$2,true) on conflict(id_grupo) do update set nombre_cliente=excluded.nombre_cliente', [idg, nombreNuevo]);
    });
  } catch (e) {
    if (e.nombreDuplicado) return res.status(409).json({ error: 'nombre_duplicado', mensaje: `El nombre «${nombreNuevo}» ya lo usa el grupo ${e.nombreDuplicado}. Las transacciones se asignan al grupo por nombre: usa otro nombre o edita ese grupo.` });
    throw e;
  }
  if (cambiaNombre) await bit(req, 'catalogo', `RENOMBRÓ el grupo ${idg}: "${existente.nombre_cliente}" → "${nombreNuevo}"`);
  // MCC (4 dígitos) y descripción del giro de la afiliación: solo se tocan si vienen en la petición.
  const mccIn = MCC.normalizarMcc(b.mcc);
  if (!mccIn.ok) return res.status(400).json({ error: 'mcc_invalido', mensaje: 'El MCC debe ser un código de hasta 4 dígitos; elígelo de la lista.' });
  const tocaGiro = Object.prototype.hasOwnProperty.call(b, 'mcc') || Object.prototype.hasOwnProperty.call(b, 'descripcion_giro');
  // El MCC se elige del catálogo preestablecido (o se conserva uno antiguo que ya tenía la afiliación).
  if (tocaGiro && mccIn.mcc != null && !MCC.enCatalogo(mccIn.mcc)) {
    const actual = (await db.query('select mcc from afiliaciones where numero_afiliacion=$1', [afil])).rows[0];
    if (!actual || Number(actual.mcc) !== mccIn.mcc) return res.status(400).json({ error: 'mcc_no_catalogo', mensaje: 'Ese MCC no está en el catálogo: elige uno de la lista.' });
  }
  const rzn = String(b.razon_social || '').trim();
  // Se actualiza también la columna cifrada: getAfiliaciones() la prefiere sobre la de texto plano.
  await db.query('insert into afiliaciones(numero_afiliacion,razon_social,ult3,id_afiliacion,razon_social_cifrada) values($1,$2,$3,$4,$5) on conflict(numero_afiliacion) do update set razon_social=excluded.razon_social, razon_social_cifrada=excluded.razon_social_cifrada',
    [afil, rzn, E.ult3(afil), E.ult3(afil) + 'CPPX00', C.encrypt(rzn)]);
  // La descripción sale del catálogo (se llena sola); solo un MCC antiguo fuera del catálogo conserva su texto.
  if (tocaGiro) await db.query('update afiliaciones set mcc=$1, descripcion_giro=$2 where numero_afiliacion=$3', [mccIn.mcc, mccIn.mcc == null ? null : (MCC.descripcionDe(mccIn.mcc) || MCC.limpiarGiro(b.descripcion_giro) || null), afil]);
  await db.query(`insert into afil_grupo(id_grupo,numero_afiliacion,tasa_pac_tdd,tasa_pac_tdc,tasa_pac_amex,tasa_pac_int,costo_x_trx,pct_banca)
      values($1,$2,$3,$4,$5,$6,$7,$8)
      on conflict(id_grupo,numero_afiliacion) do update set tasa_pac_tdd=excluded.tasa_pac_tdd,tasa_pac_tdc=excluded.tasa_pac_tdc,tasa_pac_amex=excluded.tasa_pac_amex,tasa_pac_int=excluded.tasa_pac_int,costo_x_trx=excluded.costo_x_trx,pct_banca=excluded.pct_banca`,
    [idg, afil, Number(b.tasa_pac_tdd) || 0, Number(b.tasa_pac_tdc) || 0, Number(b.tasa_pac_amex) || 0, Number(b.tasa_pac_int) || 0, Number(b.costo_x_trx) || 0, Number(b.pct_banca) || 0]);
  await db.query(`insert into costos(numero_afiliacion,int_tdd,int_tdc,int_amex,int_int,fee_broxel) values($1,$2,$3,$4,$5,$6)
      on conflict(numero_afiliacion) do update set int_tdd=excluded.int_tdd,int_tdc=excluded.int_tdc,int_amex=excluded.int_amex,int_int=excluded.int_int,fee_broxel=excluded.fee_broxel`,
    [afil, Number(b.int_tdd) || 0, Number(b.int_tdc) || 0, b.int_amex === '' || b.int_amex == null ? null : Number(b.int_amex), b.int_int === '' || b.int_int == null ? null : Number(b.int_int), b.fee_broxel === '' || b.fee_broxel == null ? null : Number(b.fee_broxel)]);
  await bit(req, 'catalogo', `alta/edición grupo ${idg} / afiliación ${afil}`);
  res.json({ ok: true });
});
app.delete('/api/catalogo/afil-grupo/:idg/:afil', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  await db.query('delete from afil_grupo where id_grupo=$1 and numero_afiliacion=$2', [parseInt(req.params.idg, 10), String(req.params.afil)]);
  await bit(req, 'catalogo', `eliminó afiliación ${req.params.afil} del grupo ${req.params.idg}`);
  res.json({ ok: true });
});

// Bulk delete: relaciones afil_grupo (borra tasas pactadas, conserva grupo y afiliación)
app.post('/api/catalogo/afil-grupo/bulk-delete', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const items = Array.isArray((req.body || {}).items) ? req.body.items : [];
  if (!items.length) return res.json({ ok: true, deleted: 0 });
  let deleted = 0;
  for (const it of items) {
    const idg = parseInt(it.id_grupo, 10); const afil = String(it.numero_afiliacion || '');
    if (!idg || !afil) continue;
    const r = await db.query('delete from afil_grupo where id_grupo=$1 and numero_afiliacion=$2', [idg, afil]);
    deleted += r.rowCount || 0;
  }
  await bit(req, 'catalogo', `bulk_delete afil_grupo · items=${items.length} · borradas=${deleted}`);
  res.json({ ok: true, deleted });
});

// Bulk delete: grupos completos (borra grupo + todas sus relaciones afil_grupo)
app.post('/api/catalogo/grupos/bulk-delete', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.map(x => parseInt(x, 10)).filter(n => !isNaN(n)) : [];
  if (!ids.length) return res.json({ ok: true, grupos: 0, relaciones: 0 });
  const rels = await db.query('delete from afil_grupo where id_grupo = any($1::int[])', [ids]);
  const gs   = await db.query('delete from grupos where id_grupo = any($1::int[])', [ids]);
  await bit(req, 'catalogo', `bulk_delete grupos · ids=${ids.length} · grupos=${gs.rowCount} · rels=${rels.rowCount}`);
  res.json({ ok: true, grupos: gs.rowCount || 0, relaciones: rels.rowCount || 0 });
});

// Cuentas de liquidación (admin)
app.post('/api/catalogo/cuenta', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const b = req.body || {};
  const cl = String(b.clabe || '').replace(/\D/g, ''); if (cl && !/^\d{18}$/.test(cl)) return res.status(400).json({ error: 'clabe_18' });
  if (!b.id_grupo) return res.status(400).json({ error: 'grupo' });
  const afil = String(b.numero_afiliacion || '').replace(/\D/g, '');
  // Cuenta de COMERCIO: el comercio (como llega en la ingesta) recibe su parte de la dispersión del grupo en esta CLABE. Exige CLABE y banco.
  const comercio = String(b.comercio || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (comercio && !cl) return res.status(400).json({ error: 'clabe_requerida_comercio', mensaje: 'Una cuenta de comercio necesita su CLABE.' });
  if (comercio && !b.banco) return res.status(400).json({ error: 'banco_requerido_comercio', mensaje: 'Elige el banco de la CLABE del comercio.' });
  const cod = b.banco ? (await db.query('select codigo_spei from bancos where lower(nombre)=lower($1)', [b.banco])).rows[0] : null;
  const codigo = cod ? cod.codigo_spei : null;
  const rzn = b.razon_social_beneficiario || '', bnc = b.banco || '';
  const clHash = cl ? C.hmac(cl) : null, clCif = cl ? C.encrypt(cl) : null;
  const rznCif = C.encrypt(rzn), bncCif = C.encrypt(bnc);
  let cuentaId = b.id ? Number(b.id) : null;
  if (b.id) {
    await db.query('update cuentas set id_grupo=$1,numero_afiliacion=$2,nombre_comercial=$3,razon_social_beneficiario=$4,banco=$5,clabe=$6,codigo_banco=$7,clabe_hash=$8,clabe_cifrada=$9,razon_social_beneficiario_cifrada=$10,banco_cifrado=$11,comercio=$13 where id=$12',
      [parseInt(b.id_grupo, 10), afil, b.nombre_comercial || '', rzn, bnc, cl, codigo, clHash, clCif, rznCif, bncCif, b.id, comercio || null]);
  } else {
    // dedupe por grupo+afiliación+comercio (la cuenta general del grupo no lleva comercio)
    const dup = (await db.query('select id from cuentas where id_grupo=$1 and coalesce(numero_afiliacion,\'\')=$2 and lower(btrim(coalesce(comercio,\'\')))=lower($3)', [parseInt(b.id_grupo, 10), afil, comercio])).rows[0];
    if (dup) { await db.query('update cuentas set nombre_comercial=$1,razon_social_beneficiario=$2,banco=$3,clabe=$4,codigo_banco=$5,clabe_hash=$6,clabe_cifrada=$7,razon_social_beneficiario_cifrada=$8,banco_cifrado=$9 where id=$10', [b.nombre_comercial || '', rzn, bnc, cl, codigo, clHash, clCif, rznCif, bncCif, dup.id]); cuentaId = dup.id; }
    else cuentaId = (await db.query('insert into cuentas(id_grupo,numero_afiliacion,nombre_comercial,razon_social_beneficiario,banco,clabe,codigo_banco,clabe_hash,clabe_cifrada,razon_social_beneficiario_cifrada,banco_cifrado,comercio) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning id',
      [parseInt(b.id_grupo, 10), afil, b.nombre_comercial || '', rzn, bnc, cl, codigo, clHash, clCif, rznCif, bncCif, comercio || null])).rows[0].id;
  }
  if (!comercio && cuentaId) await db.query('update cuentas set ' + Object.keys(TC.COLUMNAS).map(k => k + '=null').join(',') + ' where id=$1', [cuentaId]);   // una cuenta general no lleva tasas propias
  await bit(req, b.id ? 'cuenta_editar' : 'cuenta_alta', `grupo ${b.id_grupo} afil ${afil || 'nivel-grupo'}${comercio ? ' comercio ' + comercio : ''} clabe ${cl ? cl.slice(-4).padStart(cl.length, '*') : '—'}`, { resource_type: 'cuenta', resource_id: b.id });
  res.json({ ok: true, id: cuentaId });
});
app.delete('/api/catalogo/cuenta/:id', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return; await db.query('delete from cuentas where id=$1', [parseInt(req.params.id, 10)]);
  await bit(req, 'cuenta_baja', '', { resource_type: 'cuenta', resource_id: req.params.id }); res.json({ ok: true });
});

// Tasas PROPIAS de un comercio con CLABE (admin): sustituyen a la tasa pactada de ese comercio; vacío = usa la pactada. Ver lib/tasas-comercio.js.
app.post('/api/catalogo/cuenta-tasas', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const b = req.body || {}; const id = parseInt(b.id, 10);
  if (!id) return res.status(400).json({ error: 'faltan_datos', mensaje: 'Falta la cuenta.' });
  const v = TC.normalizar(b);
  if (!v.ok) return res.status(400).json({ error: 'tasas_invalidas', mensaje: v.errores[0], errores: v.errores });
  let c;
  try { c = await TC.guardarEnCuenta((t, p) => db.query(t, p), id, v.valores); }
  catch (e) { if (e instanceof TC.ErrorTasas) return res.status(e.status).json({ error: e.codigo, mensaje: e.message }); throw e; }
  const definidas = Object.entries(v.valores).filter(([, x]) => x !== null).map(([k, x]) => `${k.replace('com_', '')}=${x}`);
  await bit(req, 'cuenta_tasas', `grupo ${c.id_grupo} afil ${c.numero_afiliacion || 'nivel-grupo'} comercio ${c.comercio}: ${definidas.length ? definidas.join(' · ') : 'sin tasas propias (usa la pactada)'}`, { resource_type: 'cuenta', resource_id: id });
  // Aviso (no bloquea): una tasa propia por debajo del costo (intercambio + fee Broxel) deja pérdida en ese comercio.
  const costos = c.numero_afiliacion ? (await getCostos()).find(x => String(x.numero_afiliacion) === String(c.numero_afiliacion)) : null;
  res.json({ ok: true, avisos: TC.avisosCosto(v.valores, costos, await getParams()) });
});

// Bancos (admin)
app.post('/api/catalogo/banco',auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return; const b = req.body || {};
  if (!String(b.nombre || '').trim() || b.codigo_spei == null) return res.status(400).json({ error: 'faltan_datos' });
  await db.query('insert into bancos(nombre,codigo_spei) values($1,$2) on conflict(nombre) do update set codigo_spei=excluded.codigo_spei', [String(b.nombre).trim(), parseInt(b.codigo_spei, 10)]);
  await db.query('update cuentas set codigo_banco=$1 where lower(banco)=lower($2)', [parseInt(b.codigo_spei, 10), String(b.nombre).trim()]);
  await bit(req, 'catalogo', `banco ${b.nombre}`); res.json({ ok: true });
});
app.post('/api/catalogo/bancos-comunes', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const comunes = [['STP', 90646], ['TRANSFER', 90684], ['KAPITAL', 90670], ['KUSPIT', 90653], ['ARCUS', 90716], ['ASP INTEGRA', 90659], ['BBVA MEXICO', 40012], ['SANTANDER', 40014], ['BANORTE', 40072], ['BANAMEX', 40002], ['HSBC', 40021], ['SCOTIABANK', 40044]];
  for (const [n, c] of comunes) await db.query('insert into bancos(nombre,codigo_spei) values($1,$2) on conflict(nombre) do nothing', [n, c]);
  await db.query('update cuentas set codigo_banco=b.codigo_spei from bancos b where lower(cuentas.banco)=lower(b.nombre) and cuentas.codigo_banco is null');
  await bit(req, 'catalogo', 'cargó bancos comunes'); res.json({ ok: true });
});

// Feriados (admin)
app.post('/api/catalogo/feriado', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return; const f = E.parseFecha((req.body || {}).fecha); if (!f) return res.status(400).json({ error: 'fecha' });
  await db.query('insert into feriados(fecha) values($1) on conflict(fecha) do nothing', [E.isoFecha(f)]);
  await recalcularFechasLiq(); res.json({ ok: true });
});
app.delete('/api/catalogo/feriado/:iso', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return; await db.query('delete from feriados where fecha=$1', [req.params.iso]); await recalcularFechasLiq(); res.json({ ok: true });
});
app.post('/api/catalogo/feriados-mx', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  for (const x of ['2026-01-01', '2026-02-02', '2026-03-16', '2026-05-01', '2026-09-16', '2026-11-16', '2026-12-25'])
    await db.query('insert into feriados(fecha) values($1) on conflict do nothing', [x]);
  await recalcularFechasLiq(); await bit(req, 'catalogo', 'cargó feriados MX 2026'); res.json({ ok: true });
});

// Importar catálogo por Excel (admin): grupos | cuentas
app.post('/api/catalogo/:tipo/import', auth, requiereRol('admin'), upload.single('archivo'), validaArchivo, async (req, res) => {
  if (!dbReady(res)) return;
  if (req.params.tipo === 'grupos') return layoutGrupos(req, res);   // mismo flujo seguro: simula y aplica solo con confirmación
  const parsed = req.file ? X.parseBuffer(req.file.buffer) : X.parseCSVText((req.body && req.body.csv) || '');
  const objs = parsed.objs; let n = 0, mccIgnorados = 0; const gruposNoRenombrados = [];
  try {
    if (req.params.tipo === 'grupos') {
      for (const o of objs) {
        if (!o.id_grupo || !o.numero_afiliacion) continue; const idg = parseInt(o.id_grupo, 10); const afil = String(o.numero_afiliacion).replace(/\D/g, '');
        // Un grupo que ya existe conserva su nombre (importar un archivo con otro nombre no lo renombra); se avisa en la respuesta.
        {
          const nom = String(o.nombre_cliente || ('Grupo ' + idg)).trim();
          const ex = (await db.query('select nombre_cliente from grupos where id_grupo=$1', [idg])).rows[0];
          if (!ex) await db.query('insert into grupos(id_grupo,nombre_cliente,activo) values($1,$2,true)', [idg, nom]);
          else if (String(ex.nombre_cliente || '').trim() !== nom && !gruposNoRenombrados.some(g => g.id_grupo === idg)) gruposNoRenombrados.push({ id_grupo: idg, nombre_actual: ex.nombre_cliente, nombre_archivo: nom });
        }
        {
          const rzn = String(o.razon_social || '');
          await db.query('insert into afiliaciones(numero_afiliacion,razon_social,ult3,id_afiliacion,razon_social_cifrada) values($1,$2,$3,$4,$5) on conflict(numero_afiliacion) do update set razon_social=excluded.razon_social, razon_social_cifrada=excluded.razon_social_cifrada', [afil, rzn, E.ult3(afil), E.ult3(afil) + 'CPPX00', C.encrypt(rzn)]);
        }
        // MCC / giro: solo si el archivo trae la columna con valor (un archivo viejo sin esas columnas no borra lo ya capturado).
        {
          // Solo MCC del catálogo (la descripción sale del catálogo); uno desconocido se ignora y se cuenta.
          const mcIn = MCC.normalizarMcc(o.mcc);
          if (mcIn.ok && mcIn.mcc != null) {
            if (MCC.enCatalogo(mcIn.mcc)) await db.query('update afiliaciones set mcc=$1, descripcion_giro=$2 where numero_afiliacion=$3', [mcIn.mcc, MCC.descripcionDe(mcIn.mcc), afil]);
            else mccIgnorados++;
          } else if (!mcIn.ok) mccIgnorados++;
        }
        await db.query(`insert into afil_grupo(id_grupo,numero_afiliacion,tasa_pac_tdd,tasa_pac_tdc,tasa_pac_amex,tasa_pac_int,costo_x_trx,pct_banca) values($1,$2,$3,$4,$5,$6,$7,$8)
            on conflict(id_grupo,numero_afiliacion) do update set tasa_pac_tdd=excluded.tasa_pac_tdd,tasa_pac_tdc=excluded.tasa_pac_tdc,tasa_pac_amex=excluded.tasa_pac_amex,tasa_pac_int=excluded.tasa_pac_int,costo_x_trx=excluded.costo_x_trx,pct_banca=excluded.pct_banca`,
          [idg, afil, Number(o.tasa_pac_tdd) || 0, Number(o.tasa_pac_tdc) || 0, Number(o.tasa_pac_amex) || 0, Number(o.tasa_pac_int) || 0, Number(o.costo_x_trx) || 0, Number(o.pct_banca) || 0]);
        await db.query(`insert into costos(numero_afiliacion,int_tdd,int_tdc,int_amex,int_int,fee_broxel) values($1,$2,$3,$4,$5,$6)
            on conflict(numero_afiliacion) do update set int_tdd=excluded.int_tdd,int_tdc=excluded.int_tdc,int_amex=excluded.int_amex,int_int=excluded.int_int,fee_broxel=excluded.fee_broxel`,
          [afil, Number(o.int_tdd) || 0, Number(o.int_tdc) || 0, o.int_amex === '' || o.int_amex == null ? null : Number(o.int_amex), o.int_int === '' || o.int_int == null ? null : Number(o.int_int), o.fee_broxel === '' || o.fee_broxel == null ? null : Number(o.fee_broxel)]);
        n++;
      }
    } else if (req.params.tipo === 'cuentas') {
      for (const o of objs) {
        if (!o.id_grupo) continue; const idg = parseInt(o.id_grupo, 10); const afil = String(o.numero_afiliacion || '').replace(/\D/g, '');
        const cod = (await db.query('select codigo_spei from bancos where lower(nombre)=lower($1)', [o.banco || ''])).rows[0];
        const comV = String(o.comercio || '').replace(/\s+/g, ' ').trim().slice(0, 120);
        const dup = (await db.query('select id from cuentas where id_grupo=$1 and coalesce(numero_afiliacion,\'\')=$2 and lower(btrim(coalesce(comercio,\'\')))=lower($3)', [idg, afil, comV])).rows[0];
        const rznV = String(o.razon_social_beneficiario || ''), bncV = String(o.banco || '');
        const clV = String(o.clabe || '').replace(/\D/g, '');
        if (comV && !/^\d{18}$/.test(clV)) continue;   // una cuenta de comercio sin CLABE válida no sirve: se omite
        const vals = [idg, afil, String(o.nombre_comercial || ''), rznV, bncV, clV, cod ? cod.codigo_spei : null, clV ? C.hmac(clV) : null, clV ? C.encrypt(clV) : null, C.encrypt(rznV), C.encrypt(bncV)];
        if (dup) await db.query('update cuentas set id_grupo=$1,numero_afiliacion=$2,nombre_comercial=$3,razon_social_beneficiario=$4,banco=$5,clabe=$6,codigo_banco=$7,clabe_hash=$8,clabe_cifrada=$9,razon_social_beneficiario_cifrada=$10,banco_cifrado=$11,comercio=$13 where id=$12', [...vals, dup.id, comV || null]);
        else await db.query('insert into cuentas(id_grupo,numero_afiliacion,nombre_comercial,razon_social_beneficiario,banco,clabe,codigo_banco,clabe_hash,clabe_cifrada,razon_social_beneficiario_cifrada,banco_cifrado,comercio) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)', [...vals, comV || null]);
        n++;
      }
    } else return res.status(404).json({ error: 'tipo' });
    await bit(req, 'catalogo', `importó ${n} ${req.params.tipo}`);
    res.json({ ok: true, importadas: n, mcc_ignorados: mccIgnorados, grupos_no_renombrados: gruposNoRenombrados });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ============================================================================
   TRANSACCIONES
   ========================================================================= */
async function recalcularFechasLiq() {
  const params = await getParams(); const feriados = await getFeriados();
  const txs = (await db.query('select id,fecha,hora,producto,fecha_liq::text as fecha_liq from transacciones')).rows;
  let n = 0;
  for (const t of txs) {
    const pk = E.prodKey(t.producto); const f = E.parseFecha(t.fecha); let iso = null;
    if (pk && f) { const fl = E.fechaLiquidacion(t.fecha, t.hora, t.producto, params, feriados); iso = fl ? E.isoFecha(fl) : null; }
    const cur = t.fecha_liq || null;
    if (cur !== iso) { await db.query('update transacciones set fecha_liq=$1 where id=$2', [iso, t.id]); n++; }
  }
  return n;
}

// Columnas opcionales para el sistema antifraude. Nunca recibimos ni guardamos
// el número completo de tarjeta: BIN (máx. 8) + últimos 4 + huella HMAC de
// BIN6|últimos4 para detectar repeticiones sin exponer la tarjeta.
function extraerAntifraude(o) {
  const g = c => X.pickCol(o, c);
  const txt = (v) => { const s = String(v == null ? '' : v).trim(); return s ? s.toUpperCase() : null; };
  const dig = v => String(v == null ? '' : v).replace(/\D/g, '');
  const cb = String(g('cashback') == null ? '' : g('cashback')).trim();
  const bin = dig(g('bin')).slice(0, 8) || null;
  const u4raw = dig(g('ultimos4')); const ultimos4 = u4raw ? u4raw.slice(-4).padStart(4, '0') : null;
  return {
    bin, ultimos4,
    tarjeta_key: (bin && bin.length >= 6 && ultimos4) ? C.hmac(bin.slice(0, 6) + '|' + ultimos4) : null,
    cashback: cb === '' ? null : E.parseMonto(cb),
    emisor: txt(g('emisor')), modo_entrada: txt(g('modo_entrada')),
  };
}

/* Candado de ingesta: la misma referencia Y autorización NO puede repetirse, salvo en una DEVOLUCIÓN (monto en negativo). Las reglas viven en
   lib/ingesta-duplicados.js. Bloquea (no sube nada) si el archivo trae una pareja repetida que no sea venta + devoluciones, o una venta cuya pareja
   YA está cargada como venta (modo "Agregar"; en "Reemplazar todo" se borra lo existente, así que solo cuenta el archivo).
   Las filas sin referencia no cuentan. Se compara sin espacios ni mayúsculas. */
const DUP = require('./lib/ingesta-duplicados.js');
const REF_DUP_EJEMPLOS = 100;
async function referenciasDuplicadas(filas, modo) {
  const vistas = DUP.agrupar(filas);
  const enArchivo = DUP.repetidasEnArchivo(vistas);
  let cargadas = [];
  if (modo !== 'replace' && vistas.size) {
    const pares = [...vistas.values()];
    cargadas = (await db.query(
      `select upper(btrim(t.referencia)) as ref, upper(btrim(coalesce(t.autorizacion, ''))) as aut, count(*)::int as veces,
              count(*) filter (where t.monto >= 0)::int as ventas, count(*) filter (where t.monto < 0)::int as devoluciones,
              max(t.archivo_origen) as archivo, max(t.ingesta_fecha)::text as cargado
         from transacciones t join unnest($1::text[], $2::text[]) u(r, a) on upper(btrim(t.referencia)) = u.r and upper(btrim(coalesce(t.autorizacion, ''))) = u.a
        group by 1, 2 order by 1, 2`, [pares.map(v => v.ref), pares.map(v => v.aut)])).rows;
  }
  const yaCargadas = DUP.repetidasContraCargadas(vistas, cargadas);
  const devoluciones = DUP.devolucionesLigadas(vistas, cargadas);
  if (!enArchivo.length && !yaCargadas.length) return { bloqueado: false, devoluciones };
  const fila = i => ({ fila: i + 2, fecha: filas[i].fecha, monto: filas[i].monto, estatus: filas[i].estatus });
  return {
    bloqueado: true, devoluciones,
    en_archivo: { referencias: enArchivo.length, filas_repetidas: enArchivo.reduce((n, v) => n + v.ventas.length, 0),
      ejemplos: enArchivo.slice(0, REF_DUP_EJEMPLOS).map(v => ({ referencia: v.ref, autorizacion: v.aut, veces: v.filas.length, ventas: v.ventas.length, devoluciones: v.devoluciones.length, filas: v.filas.slice(0, 6).map(fila) })) },
    ya_cargadas: { referencias: yaCargadas.length,
      ejemplos: yaCargadas.slice(0, REF_DUP_EJEMPLOS).map(r => ({ referencia: r.ref, autorizacion: r.aut, veces: r.veces, archivo: r.archivo || '—', cargado: r.cargado || null, filas: vistas.get(r.ref + DUP.SEP + r.aut).ventas.slice(0, 6).map(fila) })) }
  };
}
app.post('/api/transacciones/ingesta', auth, requiereRol('admin', 'operador'), upload.single('archivo'), validaArchivo, async (req, res) => {
  if (!dbReady(res)) return;
  const modo = (req.body && req.body.modo) || 'append';
  const parsed = req.file ? X.parseBuffer(req.file.buffer) : X.parseCSVText((req.body && req.body.csv) || '');
  const objs = parsed.objs;
  if (!objs.length) return res.status(400).json({ error: 'sin_datos' });
  const params = await getParams(); const feriados = await getFeriados();
  let validas = 0, invalidas = 0, monto = 0; const filas = [];
  for (const o of objs) {
    const t = {}; X.TX_COLS.forEach(c => t[c] = X.pickCol(o, c));
    t.cliente = String(t.cliente || '').trim(); t.comercio = String(t.comercio || '').trim();
    t.metodo = String(t.metodo || '').trim(); t.producto = String(t.producto || '').trim();
    t.numero_afiliacion = String(t.numero_afiliacion).replace(/\D/g, '');
    t.monto = E.parseMonto(t.monto);
    t.estatus = String(t.estatus || '').toUpperCase();
    t.hora = E.horaStr(t.hora);
    const f = E.parseFecha(t.fecha); t.fecha = f ? E.fmtFecha(f) : String(t.fecha || '').trim();
    const pk = E.prodKey(t.producto);
    const ok = /^\d+$/.test(t.numero_afiliacion) && !!pk && !!f && Number.isFinite(t.monto);
    if (!ok) invalidas++; else validas++;
    let fecha_liq = null; if (pk && f) { const fl = E.fechaLiquidacion(t.fecha, t.hora, t.producto, params, feriados); fecha_liq = fl ? E.isoFecha(fl) : null; }
    if (t.estatus === 'APROBADO') monto += t.monto;
    filas.push({ fecha: t.fecha, hora: t.hora, cliente: t.cliente, comercio: t.comercio, numero_afiliacion: t.numero_afiliacion, estatus: t.estatus, metodo: t.metodo, producto: t.producto, monto: t.monto, folio: String(t.folio || ''), referencia: String(t.referencia || ''), autorizacion: String(t.autorizacion || ''), terminal: String(t.terminal || ''), fecha_liq, cancelacion: t.monto < 0, invalida: !ok, ...extraerAntifraude(o) });
  }
  // CANDADO: referencias duplicadas → el archivo NO se sube (se valida antes de borrar o insertar nada).
  const dup = await referenciasDuplicadas(filas, modo);
  if (dup.bloqueado) {
    const nombreDup = req.file ? (req.file.originalname || '') : '(pegado)';
    await bit(req, 'ingesta_bloqueada', `referencia+autorización duplicadas: ${dup.en_archivo.referencias} repetidas en el archivo, ${dup.ya_cargadas.referencias} ya cargadas · archivo ${nombreDup}`, { success: false });
    const partes = [];
    if (dup.en_archivo.referencias) partes.push(`${dup.en_archivo.referencias} transacción(es) con la misma referencia y autorización repetida(s) dentro del archivo que no son devolución`);
    if (dup.ya_cargadas.referencias) partes.push(`${dup.ya_cargadas.referencias} transacción(es) con la misma referencia y autorización que ya están cargadas en el sistema y no son devolución`);
    return res.status(409).json({ error: 'referencias_duplicadas', mensaje: `El archivo NO se cargó: ${partes.join(' y ')}. ${DUP.TEXTO_REGLA} Corrígelo y vuelve a subirlo.`, regla: DUP.TEXTO_REGLA, ...dup });
  }
  if (modo === 'replace') await db.query('delete from transacciones');
  // Asignar identificador de lote a todas las filas
  const ingestaId = 'ing_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  const nombreArchivo = req.file ? (req.file.originalname || '') : (req.body && req.body.csv ? '(pegado)' : '');
  const ingestaAt = new Date().toISOString();
  filas.forEach(r => { r.ingesta_id = ingestaId; r.ingesta_fecha = ingestaAt; r.archivo_origen = nombreArchivo; r.cargado_por = req.user.nombre; });
  await insertMany('transacciones', ['fecha', 'hora', 'cliente', 'comercio', 'numero_afiliacion', 'estatus', 'metodo', 'producto', 'monto', 'folio', 'referencia', 'autorizacion', 'terminal', 'fecha_liq', 'cancelacion', 'invalida', 'ingesta_id', 'ingesta_fecha', 'archivo_origen', 'cargado_por', ...X.TX_EXTRA, 'tarjeta_key'], filas);
  await bit(req, 'ingesta', `${validas} válidas, ${invalidas} inválidas (${modo}) · lote ${ingestaId} · archivo ${nombreArchivo}${dup.devoluciones ? ` · ${dup.devoluciones} devolución(es) ligadas a su venta` : ''}`);
  res.json({ validas, invalidas, monto: E.round2(monto), ingesta_id: ingestaId, con_datos_tarjeta: filas.filter(r => r.tarjeta_key).length, devoluciones: dup.devoluciones });
});

/* ---------- Completar datos de tarjeta de transacciones YA ingestadas ----------
   1) GET  /api/transacciones/export.xlsx   → layout con lo ya cargado + "ID Sistema"
      y las columnas de tarjeta vacías (o ya llenas) para que solo se completen.
   2) POST /api/transacciones/enriquecer    → sube ese archivo; cada fila actualiza
      EXACTAMENTE la transacción con ese ID. Solo rellena BIN, Últimos 4, Cashback,
      Emisor y Modo Entrada cuando están vacíos; nunca crea ni borra filas ni toca
      montos, fechas o liquidaciones. Sin confirmar=1 solo hace vista previa. */
const COLS_COMPLETAR = ['ID Sistema', ...X.TX_COLS, 'BIN', 'Últimos 4', 'Cashback', 'Emisor', 'Modo Entrada URL'];
// Tope por archivo: armar un .xlsx vive 100% en memoria (el servidor tiene poca RAM), así que
// un export sin límite sobre toda la historia tumba el proceso (heap out of memory).
const EXPORT_MAX_FILAS = 10000;
const ENRIQUECER_MAX_FILAS = 20000;
function filtroExportTx(q) {
  const where = [], params = [];
  if (q.faltantes === '1') where.push('(bin is null or ultimos4 is null or cashback is null or emisor is null or modo_entrada is null)');
  const f = /^\d{4}-\d{2}-\d{2}$/;
  if (f.test(String(q.desde || ''))) { params.push(q.desde); where.push(`fecha_liq >= $${params.length}`); }
  if (f.test(String(q.hasta || ''))) { params.push(q.hasta); where.push(`fecha_liq <= $${params.length}`); }
  return { where, params };
}
app.get('/api/transacciones/export-conteo', auth, requiereRol('admin', 'operador'), async (req, res) => {
  if (!dbReady(res)) return;
  const { where, params } = filtroExportTx(req.query);
  const total = (await db.query('select count(*)::int n from transacciones' + (where.length ? ' where ' + where.join(' and ') : ''), params)).rows[0].n;
  res.json({ total, maximo: EXPORT_MAX_FILAS });
});
app.get('/api/transacciones/export.xlsx', auth, requiereRol('admin', 'operador'), async (req, res) => {
  if (!dbReady(res)) return;
  const { where, params } = filtroExportTx(req.query);
  const total = (await db.query('select count(*)::int n from transacciones' + (where.length ? ' where ' + where.join(' and ') : ''), params)).rows[0].n;
  if (total > EXPORT_MAX_FILAS) return res.status(413).json({ error: 'demasiadas_filas', total, maximo: EXPORT_MAX_FILAS, mensaje: `Son ${total} filas y el máximo por archivo es ${EXPORT_MAX_FILAS}. Acota el rango de fechas de liquidación (por ejemplo, una semana).` });
  const s = v => (v == null ? '' : String(v));
  const aoa = [COLS_COMPLETAR];
  // Lectura por bloques (keyset por id) para no duplicar toda la tabla en memoria.
  let ultimo = 0;
  for (;;) {
    const w = [...where, `id > $${params.length + 1}`];
    const rows = (await db.query(
      `select id,fecha,hora,cliente,comercio,numero_afiliacion,estatus,metodo,producto,monto,folio,referencia,autorizacion,terminal,bin,ultimos4,cashback,emisor,modo_entrada
         from transacciones where ${w.join(' and ')} order by id limit 2000`, [...params, ultimo])).rows;
    if (!rows.length) break;
    for (const r of rows) aoa.push([
      r.id, s(r.fecha), s(r.hora), s(r.cliente), s(r.comercio), s(r.numero_afiliacion), s(r.estatus), s(r.metodo), s(r.producto),
      Number(r.monto), s(r.folio), s(r.referencia), s(r.autorizacion), s(r.terminal),
      s(r.bin), s(r.ultimos4), r.cashback == null ? '' : Number(r.cashback), s(r.emisor), s(r.modo_entrada)]);
    ultimo = rows[rows.length - 1].id;
  }
  await bit(req, 'ingesta_exportar', `exportó ${aoa.length - 1} transacciones para completar tarjeta${req.query.faltantes === '1' ? ' (solo con datos faltantes)' : ''}`);
  const buf = X.buildXLSX([{ name: 'Transacciones', aoa, cols: COLS_COMPLETAR.map((_, i) => ({ wch: i === 0 ? 11 : 15 })), freeze: { xSplit: 0, ySplit: 1, topLeftCell: 'A2' } }]);
  enviarXLSX(res, `transacciones_para_completar_${hoyISOmx()}.xlsx`, buf);
});

app.post('/api/transacciones/enriquecer', auth, requiereRol('admin', 'operador'), upload.single('archivo'), validaArchivo, async (req, res) => {
  if (!dbReady(res)) return;
  if (!req.file) return res.status(400).json({ error: 'sin_archivo' });
  if (req.file.size > 10 * 1024 * 1024) return res.status(413).json({ error: 'archivo_muy_grande', mensaje: 'El archivo pesa más de 10 MB. Divídelo en archivos más pequeños (por rango de fechas).' });
  const confirmar = String((req.body || {}).confirmar) === '1';
  const objs = X.parseBuffer(req.file.buffer).objs;
  if (!objs.length) return res.status(400).json({ error: 'sin_datos' });
  if (objs.length > ENRIQUECER_MAX_FILAS) return res.status(413).json({ error: 'archivo_muy_grande', mensaje: `El archivo trae ${objs.length} filas; el máximo por carga es ${ENRIQUECER_MAX_FILAS}. Divídelo por rango de fechas.` });
  if (!('id_sistema' in objs[0])) return res.status(400).json({ error: 'sin_id_sistema', mensaje: 'El archivo no trae la columna "ID Sistema". Usa el layout de "Exportar para completar" y no quites esa columna.' });

  const ids = [...new Set(objs.map(o => parseInt(o.id_sistema, 10)).filter(n => Number.isInteger(n) && n > 0))];
  const actuales = new Map();
  for (let i = 0; i < ids.length; i += 5000) {
    (await db.query('select id,numero_afiliacion,monto,bin,ultimos4,cashback,emisor,modo_entrada from transacciones where id = any($1::int[])', [ids.slice(i, i + 5000)]))
      .rows.forEach(r => actuales.set(r.id, r));
  }
  const vacio = v => v == null || v === '';
  let sinId = 0, noEncontradas = 0, sinCambio = 0, nInconsistentes = 0; const muestraInconsistentes = []; const cambios = [];
  for (const o of objs) {
    const id = parseInt(o.id_sistema, 10);
    if (!Number.isInteger(id) || id <= 0) { sinId++; continue; }
    const ex = actuales.get(id);
    if (!ex) { noEncontradas++; continue; }
    // Protección: si la fila del archivo no corresponde a la transacción de ese ID (afiliación o monto distintos), no se toca.
    const afilArch = String(X.pickCol(o, 'numero_afiliacion') || '').replace(/\D/g, '');
    const montoCelda = X.pickCol(o, 'monto');
    if ((afilArch && afilArch !== String(ex.numero_afiliacion || '')) || (!vacio(montoCelda) && Math.abs(E.parseMonto(montoCelda) - Number(ex.monto)) > 0.005)) {
      nInconsistentes++;
      if (muestraInconsistentes.length < 5) muestraInconsistentes.push({ id, motivo: 'la afiliación o el monto del archivo no coincide con la transacción de ese ID' });
      continue;
    }
    const n = extraerAntifraude(o);
    const m = {
      bin: vacio(ex.bin) ? n.bin : ex.bin,
      ultimos4: vacio(ex.ultimos4) ? n.ultimos4 : ex.ultimos4,
      cashback: ex.cashback == null ? n.cashback : Number(ex.cashback),
      emisor: vacio(ex.emisor) ? n.emisor : ex.emisor,
      modo_entrada: vacio(ex.modo_entrada) ? n.modo_entrada : ex.modo_entrada,
    };
    m.tarjeta_key = (m.bin && m.bin.length >= 6 && m.ultimos4) ? C.hmac(m.bin.slice(0, 6) + '|' + m.ultimos4) : null;
    const cambia = m.bin !== (ex.bin ?? null) || m.ultimos4 !== (ex.ultimos4 ?? null) || m.emisor !== (ex.emisor ?? null)
      || m.modo_entrada !== (ex.modo_entrada ?? null) || m.cashback !== (ex.cashback == null ? null : Number(ex.cashback));
    if (cambia) cambios.push({ id, ...m }); else sinCambio++;
  }
  let actualizadas = 0;
  if (confirmar && cambios.length) {
    for (let i = 0; i < cambios.length; i += 300) {
      const chunk = cambios.slice(i, i + 300); const ph = [], vals = [];
      chunk.forEach((c, k) => {
        const b = k * 7; ph.push(`($${b + 1}::int,$${b + 2}::text,$${b + 3}::text,$${b + 4}::text,$${b + 5}::numeric,$${b + 6}::text,$${b + 7}::text)`);
        vals.push(c.id, c.bin, c.ultimos4, c.tarjeta_key, c.cashback, c.emisor, c.modo_entrada);
      });
      await db.query(`update transacciones t set bin=v.bin, ultimos4=v.u4, tarjeta_key=v.tk, cashback=v.cb, emisor=v.em, modo_entrada=v.me
                        from (values ${ph.join(',')}) as v(id,bin,u4,tk,cb,em,me) where t.id=v.id`, vals);
      actualizadas += chunk.length;
    }
    await bit(req, 'ingesta_enriquecer', `completó datos de tarjeta en ${actualizadas} transacciones (archivo ${req.file.originalname || ''})`);
  }
  res.json({ aplicado: confirmar, filas_archivo: objs.length, a_actualizar: cambios.length, actualizadas, sin_cambio: sinCambio,
    no_encontradas: noEncontradas, sin_id: sinId, inconsistentes: nInconsistentes, muestra_inconsistentes: muestraInconsistentes });
});

app.get('/api/transacciones', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const total = (await db.query('select count(*)::int n from transacciones')).rows[0].n;
  const apro = (await db.query("select count(*)::int n, coalesce(sum(monto),0) s from transacciones where upper(estatus)='APROBADO'")).rows[0];
  const items = (await db.query('select id,fecha,hora,cliente,numero_afiliacion,estatus,producto,monto,cancelacion,invalida,fecha_liq::text as fecha_liq from transacciones order by id limit 500')).rows.map(t => ({ ...t, monto: Number(t.monto), fecha_liq: t.fecha_liq || '' }));
  const diagnostico = await construirDiagnostico();
  res.json({ total, aprobadas: apro.n, montoAprobado: E.round2(Number(apro.s)), items, diagnostico });
});
app.delete('/api/transacciones', auth, requiereRol('admin', 'operador'), async (req, res) => {
  if (!dbReady(res)) return; await db.query('delete from transacciones'); await bit(req, 'ingesta', 'vació transacciones'); res.json({ ok: true });
});

// Lotes de ingesta ("Cargas recientes"): agrupa transacciones por ingesta_id.
// Las transacciones sin ingesta_id (histórico previo) se agrupan como lote virtual "hist".
app.get('/api/ingestas', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const rows = (await db.query(`
    select coalesce(ingesta_id,'hist') as id,
           max(coalesce(ingesta_fecha, now())) as fecha,
           max(coalesce(archivo_origen,'(carga histórica)')) as archivo,
           max(coalesce(cargado_por,'—')) as cargado_por,
           count(*)::int as n_trx,
           coalesce(sum(case when upper(estatus)='APROBADO' then monto else 0 end),0) as monto_aprobado
    from transacciones
    group by coalesce(ingesta_id,'hist')
    order by fecha desc nulls last
  `)).rows.map(r => ({ ...r, monto_aprobado: Number(r.monto_aprobado) }));
  res.json(rows);
});

// Borrar un lote de ingesta.
// - Bloquea si alguna trx del lote está usada por un corte Validado/Dispersado/Cerrado.
// - Si hay cortes Borrador que dependen del lote, los marca "obsoleto".
app.delete('/api/ingestas/:id', auth, requiereRol('admin', 'operador'), async (req, res) => {
  if (!dbReady(res)) return;
  const raw = String(req.params.id);
  const filtro = raw === 'hist' ? 'ingesta_id is null' : 'ingesta_id=$1';
  const params = raw === 'hist' ? [] : [raw];
  const total = (await db.query('select count(*)::int n from transacciones where ' + filtro, params)).rows[0].n;
  if (!total) return res.status(404).json({ error: 'lote_vacio_o_inexistente' });
  // Cortes que tocan fechas de liquidación cubiertas por este lote
  const cortes = (await db.query(
    `select distinct c.id_corte, c.estado, c.fecha_liq
     from cortes c
     where c.fecha_liq_iso in (
       select distinct fecha_liq from transacciones where ${filtro} and fecha_liq is not null
     )`,
    params
  )).rows;
  const cortesBloq = cortes.filter(c => ['Validado', 'Dispersado', 'Cerrado'].includes(c.estado));
  if (cortesBloq.length) {
    return res.status(409).json({ error: 'trx_en_corte_no_borrador', detalle: cortesBloq.map(c => ({ id_corte: c.id_corte, estado: c.estado, fecha_liq: c.fecha_liq })) });
  }
  // Marcar como obsoletos los cortes en Borrador afectados
  const cortesBorr = cortes.filter(c => c.estado === 'Borrador').map(c => c.id_corte);
  if (cortesBorr.length) await db.query('update cortes set obsoleto=true where id_corte = any($1)', [cortesBorr]);
  const del = await db.query('delete from transacciones where ' + filtro, params);
  await bit(req, 'ingesta', `borró lote ${raw} (${total} trx); cortes borrador marcados obsoleto: ${cortesBorr.join(',') || 'ninguno'}`);
  res.json({ ok: true, borradas: total, cortes_marcados_obsoletos: cortesBorr });
});

async function construirDiagnostico() {
  const tx = (await db.query("select producto,cliente,numero_afiliacion,monto from transacciones where upper(estatus)='APROBADO'")).rows;
  const [grupos, afilGrupo, costos] = [await getGrupos(), await getAfilGrupo(), await getCostos()];
  const prodM = {}, prodC = {}, cli = {}, af = {};
  let montoTotal = 0, cancel = 0, montoCancel = 0, conMonto0 = 0;
  for (const t of tx) { const m = Number(t.monto) || 0; montoTotal += m; if (m < 0) { cancel++; montoCancel += m; } if (m === 0) conMonto0++;
    const p = String(t.producto || '(vacío)'); prodC[p] = (prodC[p] || 0) + 1; prodM[p] = (prodM[p] || 0) + m;
    const c = String(t.cliente || '(vacío)'); cli[c] = (cli[c] || 0) + 1; const a = String(t.numero_afiliacion || '(vacío)'); af[a] = (af[a] || 0) + 1; }
  const productos = Object.keys(prodC).map(k => ({ k, n: prodC[k], monto: E.round2(prodM[k]), key: E.prodKey(k) }));
  const clientes = Object.keys(cli).map(k => ({ k, n: cli[k], grupo: (grupos.find(g => nrm(g.nombre_cliente) === nrm(k)) || {}).id_grupo || null }));
  const afiliaciones = Object.keys(af).map(k => ({ k, n: af[k], tasas: afilGrupo.some(a => String(a.numero_afiliacion) === k), costos: costos.some(c => String(c.numero_afiliacion) === k) }));
  return { montoTotal: E.round2(montoTotal), cancelaciones: cancel, montoCancel: E.round2(montoCancel), conMonto0, productos, clientes, afiliaciones };
}

/* ============================================================================
   INVENTARIO DE TERMINALES
   Inventario "al día" de terminales POS, derivado directo de las
   transacciones ya ingestadas — no requiere carga aparte. Se recalcula en
   vivo en cada consulta (siempre refleja el estado actual). Agrupado por
   grupo de cliente homologado (mismo catálogo/lógica que Cortes, ya que una
   misma afiliación puede compartirse entre varios grupos) y afiliación.
   ========================================================================= */
async function construirInventarioTerminales() {
  const rows = (await db.query(`
    select cliente, numero_afiliacion, terminal,
           count(*)::int as n_trx,
           min(fecha_liq)::text as primera,
           max(fecha_liq)::text as ultima
      from transacciones
     where terminal is not null and terminal <> ''
     group by cliente, numero_afiliacion, terminal
  `)).rows;
  const grupos = await getGrupos();
  const razonPorAfil = new Map((await getAfiliaciones()).map(a => [String(a.numero_afiliacion), a.razon_social || '']));
  const grupoPorNombre = nombre => grupos.find(g => nrm(g.nombre_cliente) === nrm(nombre));
  const porGrupo = new Map();
  for (const r of rows) {
    const g = grupoPorNombre(r.cliente);
    const idGrupo = g ? g.id_grupo : 0;
    const nombreGrupo = g ? g.nombre_cliente : (r.cliente || '(sin homologar)');
    if (!porGrupo.has(idGrupo)) porGrupo.set(idGrupo, { id_grupo: idGrupo, nombre_cliente: nombreGrupo, afiliaciones: new Map() });
    const grupoObj = porGrupo.get(idGrupo);
    if (!grupoObj.afiliaciones.has(r.numero_afiliacion)) grupoObj.afiliaciones.set(r.numero_afiliacion, { numero_afiliacion: r.numero_afiliacion, razon_social: razonPorAfil.get(String(r.numero_afiliacion)) || '', terminales: [] });
    grupoObj.afiliaciones.get(r.numero_afiliacion).terminales.push({ terminal: r.terminal, n_trx: r.n_trx, primera: r.primera, ultima: r.ultima });
  }
  return [...porGrupo.values()].map(g => {
    const afiliaciones = [...g.afiliaciones.values()].map(a => ({
      ...a,
      terminales: a.terminales.sort((x, y) => y.n_trx - x.n_trx),
      n_terminales: a.terminales.length,
    })).sort((x, y) => y.n_terminales - x.n_terminales);
    return {
      id_grupo: g.id_grupo, nombre_cliente: g.nombre_cliente, afiliaciones,
      n_terminales: afiliaciones.reduce((s, a) => s + a.n_terminales, 0),
      n_afiliaciones: afiliaciones.length,
    };
  }).sort((x, y) => y.n_terminales - x.n_terminales);
}

app.get('/api/inventario/terminales', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const grupos = await construirInventarioTerminales();
  res.json({ grupos, total_terminales: grupos.reduce((s, g) => s + g.n_terminales, 0), total_grupos: grupos.length });
});

app.get('/api/inventario/terminales.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const idGrupo = req.query.id_grupo != null && req.query.id_grupo !== '' ? Number(req.query.id_grupo) : null;
  const afilFiltro = req.query.afil ? String(req.query.afil) : null;
  const grupos = await construirInventarioTerminales();
  const filtrados = idGrupo != null ? grupos.filter(g => g.id_grupo === idGrupo) : grupos;
  const rowsL = [];
  for (const g of filtrados) {
    for (const a of g.afiliaciones) {
      if (afilFiltro && a.numero_afiliacion !== afilFiltro) continue;
      for (const t of a.terminales) rowsL.push([g.nombre_cliente, a.numero_afiliacion, a.razon_social, t.terminal, t.n_trx, t.primera, t.ultima]);
    }
  }
  const head = ['Grupo de cliente', 'Afiliación', 'Razón social', 'Número de serie (terminal)', 'Transacciones', 'Primera transacción', 'Última transacción'];
  const buf = X.buildXLSX([{
    name: 'INVENTARIO',
    aoa: [head, ...rowsL],
    cols: [{ wch: 28 }, { wch: 16 }, { wch: 34 }, { wch: 24 }, { wch: 14 }, { wch: 16 }, { wch: 16 }],
  }]);
  await bit(req, 'inventario_terminales', `exportó inventario de terminales${idGrupo != null ? ' grupo #' + idGrupo : ''}${afilFiltro ? ' afil ' + afilFiltro : ''} (${rowsL.length} terminales)`);
  enviarXLSX(res, `inventario_terminales${idGrupo != null ? '_grupo' + idGrupo : ''}${afilFiltro ? '_' + afilFiltro : ''}.xlsx`, buf);
});

/* ============================================================================
   CORTES
   ========================================================================= */
async function computeCorte(fechaLiqIso) {
  const txs = (await db.query("select cliente,numero_afiliacion,comercio,producto,monto from transacciones where fecha_liq=$1 and upper(estatus)='APROBADO'", [fechaLiqIso])).rows;
  // LEDGER: cargos cobrables (Pendiente/Parcial) agrupados por afil||bloque,
  // en orden FIFO. A diferencia del modelo viejo, la llave es SOLO
  // afiliación+bloque — no se homologa nombre de grupo para matchear, así que
  // un "Grupo SFI" mal escrito en un reporte ya no produce huérfanos por
  // nombre: el número de afiliación es lo que importa.
  const ledgerMap = await L.pendientesPorAfilBloque(db, fechaLiqIso);
  const [params, grupos, afilGrupo, costos, cuentas, bancos] = [await getParams(), await getGrupos(), await getAfilGrupo(), await getCostos(), await getCuentas(), await getBancos()];
  const grupoPorNombre = nombre => grupos.find(g => nrm(g.nombre_cliente) === nrm(nombre));
  const tasasDe = (idg, afil) => afilGrupo.find(a => String(a.id_grupo) === String(idg) && String(a.numero_afiliacion) === String(afil));
  const costosDe = afil => costos.find(c => String(c.numero_afiliacion) === String(afil));
  const bancoCod = nombre => { const b = bancos.find(x => nrm(x.nombre) === nrm(nombre)); return b ? b.codigo_spei : null; };
  // Las cuentas de COMERCIO (con `comercio`) no son la cuenta general del grupo/afiliación: solo sirven para repartir (ver lib/reparto-comercio.js).
  const cuentasGenerales = cuentas.filter(c => !c.comercio);
  const cuentaDe = (idg, afil) => {
    if (afil) { const m = cuentasGenerales.find(c => String(c.id_grupo) === String(idg) && String(c.numero_afiliacion || '') === String(afil)); if (m) return m; }
    return cuentasGenerales.find(c => String(c.id_grupo) === String(idg) && !String(c.numero_afiliacion || '')) || cuentasGenerales.find(c => String(c.id_grupo) === String(idg));
  };
  const groups = {};
  for (const t of txs) { const k = `${t.cliente}||${t.numero_afiliacion}`; (groups[k] = groups[k] || []).push({ producto: t.producto, monto: Number(t.monto), comercio: t.comercio }); }
  const calculos = []; let total_comp = 0, total_disp = 0, total_monto = 0;
  const aplicaciones = [];  // {cargo_id, monto_aplicado, bloque} — para persistir en corte_aplicaciones
  const afilesVistos = new Set();
  // Una afiliación puede ser compartida por varios grupos: el corte tiene una fila por (grupo, afiliación).
  // Los cargos solo se aplican a la fila de SU grupo y nunca más de su saldo (ver lib/ledger.js).
  const filasPorAfil = new Map();
  for (const k of Object.keys(groups)) { const a = k.split('||')[1]; filasPorAfil.set(a, (filasPorAfil.get(a) || 0) + 1); }
  const consumido = new Map();        // cargo.id → monto ya aplicado en ESTE corte (entre filas)
  const cargosConFila = new Set();    // cargos que coincidieron con el grupo de alguna fila
  // SOBRE TASA por financiamiento de TPV: convenios activos (se cobran ANTES que los cargos del ledger, como una tasa más; ver lib/sobretasa.js).
  const convenios = await SB.activos(db), consumidoSob = new Map(), filasSobretasa = [];
  for (const k of Object.keys(groups)) {
    const arr = groups[k]; const sep = k.split('||'); const cliente = sep[0], afil = sep[1];
    afilesVistos.add(afil);
    const g = grupoPorNombre(cliente); const idGrupo = g ? g.id_grupo : null;
    const tasas = idGrupo ? tasasDe(idGrupo, afil) : null; const co = costosDe(afil); const cuenta = idGrupo ? cuentaDe(idGrupo, afil) : null;
    const cat = {
      tasas: tasas ? { pac_tdd: Number(tasas.tasa_pac_tdd), pac_tdc: Number(tasas.tasa_pac_tdc), pac_amex: Number(tasas.tasa_pac_amex), pac_int: Number(tasas.tasa_pac_int), costo_x_trx: Number(tasas.costo_x_trx), pct_banca: Number(tasas.pct_banca) } : {},
      costos: co ? { int_tdd: Number(co.int_tdd), int_tdc: Number(co.int_tdc), int_amex: co.int_amex == null ? null : Number(co.int_amex), int_int: co.int_int == null ? null : Number(co.int_int), fee_broxel: co.fee_broxel == null ? null : Number(co.fee_broxel) } : {},
    };
    // TASAS POR COMERCIO: un comercio con CLABE propia puede tener tasas propias que sustituyen a la pactada (ver lib/tasas-comercio.js).
    const ctaCom = idGrupo ? RC.cuentasDeFila(cuentas, idGrupo, afil) : [];
    cat.comercios = TC.comerciosDeFila(ctaCom);
    // SOBRE TASA: sobre lo disponible SIN ajustes, cada convenio cobra su sobre tasa (+ IVA) hasta su saldo; de lo que quede cobra el ledger.
    const bruto0 = convenios.length && idGrupo ? E.calcularCompensacion(arr, cat, params, {}) : null;
    const sob = bruto0 ? SB.asignarEnFila({ convenios, txs: arr, fila: { idGrupo, afil }, fechaLiqIso, bolsa: { dom: bruto0.disp_dom, amex: bruto0.disp_amex }, consumido: consumidoSob, IVA: params.IVA })
      : { asignaciones: [], dom: 0, amex: 0 };
    if (sob.asignaciones.length) filasSobretasa.push({ afil, id_grupo: idGrupo, asignaciones: sob.asignaciones });
    const ajSob = { sobretasa_dom: sob.dom, sobretasa_amex: sob.amex };
    // 1ª pasada: sin cargos del ledger (pero ya con la sobre tasa), para saber cuánto hay disponible en cada bolsa
    // (DOM/AMEX) antes de cobrar nada — esto es lo máximo que se puede aplicar.
    const bruto = E.calcularCompensacion(arr, cat, params, { financiamientos: 0, contracargos_dom: 0, contracargos_amex: 0, ...ajSob });
    const bolsaDom = Math.max(bruto.disp_dom, 0), bolsaAmex = Math.max(bruto.disp_amex, 0);
    // FIFO: cobra cargos del más antiguo al más nuevo hasta agotar la bolsa.
    // Si un cargo no cabe completo, se aplica lo que quepa (queda "Parcial" y
    // el SIGUIENTE corte retoma el resto — nunca se pierde ni expira).
    const nFilasAfil = filasPorAfil.get(afil) || 1;
    const filaInfo = { idGrupo, cliente };
    const selDom  = L.seleccionarCargosParaFila(ledgerMap.get(`${afil}||DOM`),  filaInfo, nFilasAfil, grupoPorNombre, nrm);
    const selAmex = L.seleccionarCargosParaFila(ledgerMap.get(`${afil}||AMEX`), filaInfo, nFilasAfil, grupoPorNombre, nrm);
    selDom.coincidentes.concat(selAmex.coincidentes).forEach(id => cargosConFila.add(id));
    const { resDom, resAmex, aplicaciones: apFila } = L.aplicarCargosEnFila(selDom.aplicables, selAmex.aplicables, bolsaDom, bolsaAmex, consumido);
    aplicaciones.push(...apFila);
    // 2ª pasada: con los montos YA capados a lo cobrable, para que disp_dom/
    // disp_amex nunca queden negativos por un cargo mayor a la bolsa.
    const ajustes = {
      financiamientos: 0,
      contracargos_dom:  resDom.tot,
      contracargos_amex: resAmex.tot,
      contracargo_solo_dom:  resDom.totContracargo,
      contracargo_solo_amex: resAmex.totContracargo,
      financiamiento_dom:  resDom.totFin,
      financiamiento_amex: resAmex.totFin,
      ...ajSob,
      ...(sob.asignaciones.length ? { sobretasas: sob.asignaciones } : {}),   // qué convenios cobraron en esta fila (para reportes y detalle transaccional)
    };
    const r = E.calcularCompensacion(arr, cat, params, ajustes);
    // REPARTO POR COMERCIO: el cálculo es del grupo; si algún comercio de la fila tiene CLABE propia, su parte sale a esa cuenta.
    let reparto = null;
    if (ctaCom.length) {
      const bancoDe = c => c.codigo_banco || bancoCod(c.banco);
      reparto = RC.repartir({
        txs: arr,
        cuentasComercio: ctaCom.map(c => ({ comercio: c.comercio, clabe: c.clabe, codigo_banco: bancoDe(c), banco: c.banco, beneficiario: c.razon_social_beneficiario || c.nombre_comercial || c.comercio, tasa_propia: cat.comercios.some(x => RC.norm(x.comercio) === RC.norm(c.comercio)) })),
        // La sobre tasa de un convenio de comercio sale de la parte de ESE comercio (no se prorratea entre todos).
        calcular: sub => { const ps = SB.parteDeTxs(sob.asignaciones, sub); return E.calcularCompensacion(sub, cat, params, { sobretasa_dom: ps.dom, sobretasa_amex: ps.amex }); },
        final: r,
        general: cuenta ? { clabe: cuenta.clabe, codigo_banco: cuenta.codigo_banco || bancoCod(cuenta.banco), banco: cuenta.banco, beneficiario: cuenta.razon_social_beneficiario || cuenta.nombre_comercial } : null,
      });
    }
    const faltantes = []; if (!g) faltantes.push('grupo'); if (!tasas) faltantes.push('tasas'); if (!co) faltantes.push('costos');
    if (reparto) { RC.partesBloqueadas(reparto).forEach(p => faltantes.push(p.es_resto ? 'cuenta' : 'cuenta de ' + p.comercio)); }
    else if (!cuenta && Math.abs(r.disp_total) > 0.005) faltantes.push('cuenta');
    calculos.push({
      cliente, afil, id_grupo: idGrupo, razon: g ? g.nombre_cliente : cliente, concepto: idGrupo ? E.concepto(afil, idGrupo) : '',
      clabe: cuenta ? cuenta.clabe : '', codigo_banco: cuenta ? (cuenta.codigo_banco || bancoCod(cuenta.banco)) : null, banco: cuenta ? cuenta.banco : '', beneficiario: cuenta ? (cuenta.razon_social_beneficiario || cuenta.nombre_comercial) : '',
      calc: r, faltantes, ajustes, reparto,
    });
    total_comp += r.comp_total; total_disp += r.disp_total; total_monto += r.m_tdd + r.m_tdc + r.m_amex + r.m_int;
  }
  let cuadra = true; calculos.forEach(c => { if (Math.abs(c.calc.diferencia) > 0.01) cuadra = false; });
  const bloqueos = calculos.filter(c => c.reparto ? RC.partesBloqueadas(c.reparto).length > 0 : (Math.abs(c.calc.disp_total) > 0.005 && (!c.clabe || !c.codigo_banco))).length;
  // Cargos que siguen con saldo pendiente tras este corte (no hubo transacciones
  // ese día para su afiliación, o la bolsa no alcanzó a cubrirlos completos).
  // Ya NO son "huérfanos perdidos": el próximo corte los vuelve a intentar.
  const aplicadoPorCargo = new Map();
  for (const a of aplicaciones) aplicadoPorCargo.set(a.cargo_id, (aplicadoPorCargo.get(a.cargo_id) || 0) + a.monto_aplicado);
  const ccNoAplicados = [];
  for (const [llave, cargos] of ledgerMap.entries()) {
    const afilCargo = llave.split('||')[0];
    for (const c of cargos) {
      const aplicado = aplicadoPorCargo.get(c.id) || 0;
      const restante = E.round2(c.monto_pendiente - aplicado);
      if (restante > 0.005) {
        const item = { id: c.id, monto: restante, ids: [c.id] };
        // Afiliación compartida y el grupo del cargo no coincide con ninguna fila: no se retiene a nadie por error.
        if ((filasPorAfil.get(afilCargo) || 0) > 1 && !cargosConFila.has(c.id)) item.motivo = 'grupo_no_identificado';
        ccNoAplicados.push(item);
      }
    }
  }
  return { calculos, total_comp: E.round2(total_comp), total_disp: E.round2(total_disp), total_monto: E.round2(total_monto), n_trx: txs.length, cuadra, bloqueos, cc_no_aplicados: ccNoAplicados, aplicaciones, sobretasas: filasSobretasa };
}

/* ============================================================================
   ALERTAS DE CAÍDA DE TRANSACCIONALIDAD
   Al generar cada corte, compara el monto de cada grupo de cliente contra su
   propio promedio histórico — separando lunes (liquida fin de semana) de
   días hábiles normales, para no comparar peras con manzanas. Si cae más del
   30%, se registra la alerta y se notifica por correo a los destinatarios
   configurados. No bloquea ni retrasa la generación del corte si algo falla.
   ========================================================================= */
const VENTANA_CORTES_TRANS = 4;
const MIN_MUESTRA_TRANS = 3;

function tipoDiaDeFecha(iso) {
  const [y, m, d] = String(iso).split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=domingo, 1=lunes...
  return dow === 1 ? 'lunes' : 'habil';
}
function montoDeCalc(calc) {
  return Number(calc.m_tdd || 0) + Number(calc.m_tdc || 0) + Number(calc.m_amex || 0) + Number(calc.m_int || 0);
}

async function evaluarAlertasTransaccionalidad(idCorte, calculosActuales, fechaLiqIso) {
  const umbralCaida = (Number((await getParams()).umbral_caida_pct) || 30) / 100;
  const tipoDia = tipoDiaDeFecha(fechaLiqIso);
  // Agregado por grupo del corte actual (una afiliación puede repetirse en varios grupos).
  const porGrupo = new Map();
  for (const cc of calculosActuales) {
    if (!cc.id_grupo) continue; // solo grupos homologados del catálogo
    const cur = porGrupo.get(cc.id_grupo) || { id_grupo: cc.id_grupo, nombre_cliente: cc.razon, monto: 0 };
    cur.monto += montoDeCalc(cc.calc);
    porGrupo.set(cc.id_grupo, cur);
  }
  const disparadas = [];
  for (const g of porGrupo.values()) {
    const hist = (await db.query(`
      select c.id_corte, c.fecha_liq_iso::text as fecha_liq_iso, cal.calc
        from calculos cal
        join cortes c on c.id_corte = cal.corte_id
       where cal.id_grupo = $1 and c.id_corte <> $2 and c.estado <> 'Rechazado'
       order by c.fecha_liq_iso desc
    `, [g.id_grupo, idCorte])).rows;
    const porCorte = new Map();
    for (const h of hist) {
      if (tipoDiaDeFecha(h.fecha_liq_iso) !== tipoDia) continue;
      const calc = typeof h.calc === 'string' ? JSON.parse(h.calc) : h.calc;
      const cur = porCorte.get(h.id_corte) || { fecha: h.fecha_liq_iso, monto: 0 };
      cur.monto += montoDeCalc(calc);
      porCorte.set(h.id_corte, cur);
    }
    const muestras = [...porCorte.values()].sort((a, b) => b.fecha.localeCompare(a.fecha)).slice(0, VENTANA_CORTES_TRANS);
    if (muestras.length < MIN_MUESTRA_TRANS) continue;
    const promedio = muestras.reduce((s, m) => s + m.monto, 0) / muestras.length;
    if (promedio <= 0) continue;
    const caida = (promedio - g.monto) / promedio;
    if (caida > umbralCaida) {
      disparadas.push({ id_grupo: g.id_grupo, nombre_cliente: g.nombre_cliente, monto_esperado: E.round2(promedio), monto_real: E.round2(g.monto), pct_caida: E.round2(caida * 100), muestras: muestras.length });
    }
  }
  if (!disparadas.length) return [];
  for (const a of disparadas) {
    await db.query(
      `insert into alertas_transaccionalidad(corte_id, id_grupo, nombre_cliente, fecha_liq, tipo_dia, monto_esperado, monto_real, pct_caida, muestras)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (corte_id, id_grupo) do nothing`,
      [idCorte, a.id_grupo, a.nombre_cliente, fechaLiqIso, tipoDia, a.monto_esperado, a.monto_real, a.pct_caida, a.muestras]
    );
  }
  try { await enviarAlertaTransaccionalidad({ idCorte, fechaLiqIso, disparadas, tipoDia, umbralCaidaPct: umbralCaida * 100 }); }
  catch (e) { console.error('[alertas_transaccionalidad] no se pudo enviar correo:', e.message); }
  return disparadas;
}

function armarAlertaTransaccionalidadHTML({ idCorte, fechaLiqIso, disparadas, tipoDia, umbralCaidaPct }, logoSrc) {
  const logo = logoSrc || 'cid:polipay-logo';
  // Misma paleta de marca que el correo de corte (armarInformeHTML).
  const brand = '#04003A', accent = '#157BF6', line = '#E4E6E7', ink = '#04003A', muted = '#707070', bg = '#F5F7FA', softBlue = '#EDF3FE', warn = '#B45309', crit = '#CC0000';
  const banda = titulo => `<tr><td style="background:${accent};padding:10px 16px;font:700 12px/1 Montserrat,Arial,sans-serif;color:#fff;letter-spacing:.09em;text-transform:uppercase">${titulo}</td></tr>`;
  const kpi = (label, value, sub) => `
    <td style="padding:14px 16px;background:#fff;border-right:1px solid ${line};vertical-align:top;width:25%">
      <div style="font:600 11px/1.2 Montserrat,Arial,sans-serif;color:${muted};letter-spacing:.06em;text-transform:uppercase">${label}</div>
      <div style="font:700 20px/1.2 Montserrat,Arial,sans-serif;color:${ink};margin-top:6px;font-variant-numeric:tabular-nums">${value}</div>
      ${sub ? `<div style="font:400 11px/1.3 Montserrat,Arial,sans-serif;color:${muted};margin-top:2px">${sub}</div>` : ''}
    </td>`;

  const totalEsperado = disparadas.reduce((s, a) => s + Number(a.monto_esperado), 0);
  const totalReal = disparadas.reduce((s, a) => s + Number(a.monto_real), 0);
  const caidaProm = disparadas.reduce((s, a) => s + Number(a.pct_caida), 0) / disparadas.length;

  // "Gráfica" de barras horizontales — segura para correo (sin imágenes ni
  // SVG): la barra de Promedio es la referencia (100%), la de Real se dibuja
  // proporcional a ella, así se ve de un vistazo qué tan grande fue la caída.
  const barra = (pct, color) => `
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="height:10px"><tr>
      <td style="width:${Math.max(pct, 1.5)}%;background:${color};border-radius:4px;height:10px;font-size:0;line-height:0">&nbsp;</td>
      <td style="background:${softBlue};height:10px;border-radius:4px;font-size:0;line-height:0">&nbsp;</td>
    </tr></table>`;

  const filas = disparadas.map((a, i) => {
    const caida = Number(a.pct_caida);
    const color = caida >= 60 ? crit : warn;
    const nivel = caida >= 60 ? 'Crítico' : 'Atención';
    const pctReal = Number(a.monto_esperado) > 0 ? Math.min(100, (Number(a.monto_real) / Number(a.monto_esperado)) * 100) : 0;
    return `
      <tr><td style="padding:${i ? '18px' : '4px'} 16px 4px;background:${i % 2 ? '#FAFBFC' : '#fff'}${i ? `;border-top:1px solid ${line}` : ''}">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
          <td style="font:700 14px/1.3 Montserrat,Arial,sans-serif;color:${ink}">${escapeHtml(a.nombre_cliente)}</td>
          <td align="right"><span style="display:inline-block;padding:4px 10px;border-radius:6px;background:${color};color:#fff;font:700 11px/1 Montserrat,Arial,sans-serif;letter-spacing:.04em">-${caida.toFixed(1)}% · ${nivel}</span></td>
        </tr></table>
      </td></tr>
      <tr><td style="padding:6px 16px 4px;background:${i % 2 ? '#FAFBFC' : '#fff'}">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
          <td style="width:70px;font:400 11px/1.4 Montserrat,Arial,sans-serif;color:${muted}">Promedio</td>
          <td style="padding:0 10px">${barra(100, accent)}</td>
          <td align="right" style="width:110px;font:700 13px/1.4 Montserrat,Arial,sans-serif;color:${ink};font-variant-numeric:tabular-nums">${fmtMXN(a.monto_esperado)}</td>
        </tr></table>
      </td></tr>
      <tr><td style="padding:2px 16px 14px;background:${i % 2 ? '#FAFBFC' : '#fff'}${i === disparadas.length - 1 ? '' : ''}">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
          <td style="width:70px;font:400 11px/1.4 Montserrat,Arial,sans-serif;color:${muted}">Real</td>
          <td style="padding:0 10px">${barra(pctReal, color)}</td>
          <td align="right" style="width:110px;font:700 13px/1.4 Montserrat,Arial,sans-serif;color:${color};font-variant-numeric:tabular-nums">${fmtMXN(a.monto_real)}</td>
        </tr></table>
      </td></tr>`;
  }).join('');

  const subject = `⚠ Caída de transaccionalidad — corte #${idCorte} (${disparadas.length} grupo${disparadas.length > 1 ? 's' : ''})`;
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:24px 12px;background:${bg};font-family:Montserrat,-apple-system,BlinkMacSystemFont,Arial,sans-serif;color:${ink}">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:640px;margin:0 auto;background:#fff">

    <!-- Encabezado -->
    <tr><td style="padding:22px 32px 14px;border-bottom:3px solid ${brand}">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
        <td><img src="${logo}" alt="Polipay" height="34" style="display:block;height:34px;width:auto;border:0;outline:none;text-decoration:none"/></td>
        <td align="right" style="line-height:1.35">
          <div style="font:700 12px/1.2 Montserrat,Arial,sans-serif;color:${accent};letter-spacing:.09em;text-transform:uppercase">Polipay POS Settlement</div>
          <div style="font:400 11px/1.2 Montserrat,Arial,sans-serif;color:${muted};letter-spacing:.02em;text-transform:uppercase;margin-top:3px">Alerta automática</div>
        </td>
      </tr></table>
    </td></tr>

    <!-- Título -->
    <tr><td style="padding:28px 32px 4px;font:800 26px/1.2 Montserrat,Arial,sans-serif;color:${ink}">⚠ Caída de transaccionalidad</td></tr>
    <tr><td style="padding:8px 32px 22px;font:400 13px/1.5 Montserrat,Arial,sans-serif;color:${muted}">
      Corte #${idCorte} · Liquidación ${escapeHtml(fechaLiqIso)} · ${tipoDia === 'lunes' ? 'Lunes (liquida fin de semana)' : 'Día hábil'}
    </td></tr>

    <!-- KPIs -->
    <tr><td style="padding:0 32px">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid ${line};border-collapse:collapse">
        ${banda('Resumen')}
        <tr><td style="padding:0">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
            ${kpi('Grupos afectados', String(disparadas.length))}
            ${kpi('Caída promedio', '-' + caidaProm.toFixed(1) + '%')}
            ${kpi('Monto esperado', fmtMXN(totalEsperado))}
            ${kpi('Monto real', fmtMXN(totalReal))}
          </tr></table>
        </td></tr>
      </table>
    </td></tr>

    <!-- Detalle por grupo -->
    <tr><td style="padding:22px 32px 0">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid ${line};border-collapse:collapse">
        ${banda('Detalle por grupo')}
        ${filas}
      </table>
    </td></tr>

    <!-- Nota metodológica -->
    <tr><td style="padding:16px 32px 0;font:400 12px/1.6 Montserrat,Arial,sans-serif;color:${muted}">
      Promedio calculado con los últimos ${disparadas[0].muestras} corte(s) del mismo tipo de día (lunes se compara aparte de los días hábiles, por liquidar fin de semana). Umbral de alerta: ${Number(umbralCaidaPct || 30).toFixed(0)}%.
    </td></tr>

    <!-- Pie -->
    <tr><td style="padding:22px 32px 26px;border-top:1px solid ${line};margin-top:16px;font:400 12px/1.6 Montserrat,Arial,sans-serif;color:${muted}">
      Este correo se envía automáticamente al generar cada corte. Sistema: polipay-conciliacion-liquidacion.onrender.com
    </td></tr>
    <tr><td style="background:${brand};padding:14px 32px">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
        <td style="font:700 11px/1 Montserrat,Arial,sans-serif;color:#fff;letter-spacing:.09em;text-transform:uppercase">Polipay POS Settlement</td>
        <td align="right" style="font:700 11px/1 Montserrat,Arial,sans-serif;color:#fff;letter-spacing:.09em;text-transform:uppercase">ops.agregador@polipay.io</td>
      </tr></table>
    </td></tr>
  </table>
</body></html>`;
  return { subject, html };
}

async function enviarAlertaTransaccionalidad({ idCorte, fechaLiqIso, disparadas, tipoDia, umbralCaidaPct }) {
  if (!sesEnabled()) return null;
  const destRaw = (await db.query("select email,email_cifrado,nombre,nombre_cifrado,tipo from destinatarios_alertas where activo=true")).rows;
  const dest = destRaw.map(d => ({ email: descifraTexto(d.email_cifrado, d.email), nombre: descifraTexto(d.nombre_cifrado, d.nombre), tipo: d.tipo }));
  const fmt = d => d.nombre ? `"${d.nombre}" <${d.email}>` : d.email;
  const to = dest.filter(d => (d.tipo || 'to') === 'to').map(fmt);
  const cc = dest.filter(d => (d.tipo || 'to') === 'cc').map(fmt);
  const bcc = dest.filter(d => (d.tipo || 'to') === 'bcc').map(fmt);
  if (!to.length) return null;
  const { subject, html } = armarAlertaTransaccionalidadHTML({ idCorte, fechaLiqIso, disparadas, tipoDia, umbralCaidaPct });
  const logoBuf = require('fs').readFileSync(path.join(__dirname, 'public', 'logo.png'));
  const messageId = await sendSES({ to, cc, bcc, subject, html, textFallback: `Caída de transaccionalidad en ${disparadas.length} grupo(s) — corte #${idCorte}`, inlineImages: [{ cid: 'polipay-logo', filename: 'polipay-logo.png', contentType: 'image/png', content: logoBuf }] });
  await db.query('update alertas_transaccionalidad set notificado_at=now() where corte_id=$1', [idCorte]);
  return messageId;
}

// Preview sin enviar — arma el mismo HTML con las alertas ya registradas de
// un corte (o las más recientes si no se especifica corte_id).
app.get('/api/alertas/transaccionalidad/preview.html', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const corteId = req.query.corte_id ? parseInt(req.query.corte_id, 10) : null;
  const rows = (await db.query(
    corteId
      ? 'select * from alertas_transaccionalidad where corte_id=$1 order by pct_caida desc'
      : 'select * from alertas_transaccionalidad where corte_id = (select corte_id from alertas_transaccionalidad order by creado_at desc limit 1) order by pct_caida desc'
    , corteId ? [corteId] : []
  )).rows;
  if (!rows.length) return res.status(404).send('<p style="font-family:sans-serif">No hay alertas registradas' + (corteId ? ' para el corte #' + corteId : '') + ' todavía.</p>');
  const disparadas = rows.map(r => ({ nombre_cliente: r.nombre_cliente, monto_esperado: Number(r.monto_esperado), monto_real: Number(r.monto_real), pct_caida: Number(r.pct_caida), muestras: r.muestras }));
  const umbralCaidaPct = (await getParams()).umbral_caida_pct;
  const { html } = armarAlertaTransaccionalidadHTML({ idCorte: rows[0].corte_id, fechaLiqIso: rows[0].fecha_liq, disparadas, tipoDia: rows[0].tipo_dia, umbralCaidaPct }, '/public/logo.png');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

app.get('/api/alertas/transaccionalidad', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const rows = (await db.query(`
    select * from alertas_transaccionalidad order by creado_at desc limit 30
  `)).rows.map(r => ({ ...r, monto_esperado: Number(r.monto_esperado), monto_real: Number(r.monto_real), pct_caida: Number(r.pct_caida) }));
  res.json(rows);
});

/* --- Destinatarios de alertas de transaccionalidad --- */
app.get('/api/destinatarios-alertas', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const rows = (await db.query('select * from destinatarios_alertas order by activo desc, email')).rows;
  res.json(rows.map(d => ({ ...d, email: descifraTexto(d.email_cifrado, d.email), nombre: descifraTexto(d.nombre_cifrado, d.nombre) })));
});
app.post('/api/destinatarios-alertas', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const b = req.body || {};
  const email = String(b.email || '').trim().toLowerCase();
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'email_invalido' });
  const tipo = ['to', 'cc', 'bcc'].includes(String(b.tipo || '').toLowerCase()) ? String(b.tipo).toLowerCase() : 'to';
  const nombreD = String(b.nombre || '').trim();
  const eHash = C.hmacEmail(email), eCif = C.encrypt(email), nCif = C.encrypt(nombreD);
  if (b.id) {
    await db.query('update destinatarios_alertas set email=$1,nombre=$2,tipo=$3,activo=$4,email_hash=$5,email_cifrado=$6,nombre_cifrado=$7 where id=$8', [email, nombreD, tipo, !!b.activo, eHash, eCif, nCif, b.id]);
  } else {
    await db.query('insert into destinatarios_alertas(email,nombre,tipo,activo,creado_por,email_hash,email_cifrado,nombre_cifrado) values($1,$2,$3,$4,$5,$6,$7,$8) on conflict(email_hash) do update set nombre=excluded.nombre, tipo=excluded.tipo, activo=excluded.activo, email_cifrado=excluded.email_cifrado, nombre_cifrado=excluded.nombre_cifrado',
      [email, nombreD, tipo, b.activo !== false, req.user.nombre, eHash, eCif, nCif]);
  }
  await bit(req, b.id ? 'destinatario_alertas_editar' : 'destinatario_alertas_alta', `${email} (${tipo})`, { resource_type: 'destinatario_alertas', resource_id: b.id });
  res.json({ ok: true });
});
app.delete('/api/destinatarios-alertas/:id', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  await db.query('delete from destinatarios_alertas where id=$1', [parseInt(req.params.id, 10)]);
  await bit(req, 'destinatario_alertas_baja', '', { resource_type: 'destinatario_alertas', resource_id: req.params.id });
  res.json({ ok: true });
});

/* ============================================================================
   CUMPLIMIENTO (PLD + antifraude)
   Dashboard mensual (con desglose diario) de KPIs de cumplimiento por grupo
   de cliente y afiliación/razón social. Todo derivado de datos que ya
   existen — sin ingesta nueva. PLD: monto procesado, operaciones sobre el
   umbral configurado, variación vs. mes anterior. Antifraude: tasa de
   contracargos (monto contracargos / monto transaccionado), transacciones
   duplicadas y devoluciones sospechosas (módulos de Disputas).
   ========================================================================= */
/* ---------- CUMPLIMIENTO: base de transacciones PROPIA (esquema `cumplimiento`) ----------
   Independiente de la de liquidación: acepta TODOS los estatus (aprobadas, rechazadas,
   canceladas, devoluciones). La liquidación nunca lee de aquí. */
app.post('/api/cumplimiento/ingesta', auth, requiereRol('admin', 'operador'), upload.single('archivo'), validaArchivo, async (req, res) => {
  if (!dbReady(res)) return;
  if (!req.file) return res.status(400).json({ error: 'sin_archivo', mensaje: 'Sube el archivo del gateway (.xlsx o .csv).' });
  if (req.file.size > 25 * 1024 * 1024) return res.status(413).json({ error: 'archivo_muy_grande', mensaje: 'El archivo pesa más de 25 MB. Divídelo por rango de fechas.' });

  const lote = 'cump_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  const porEstatus = {}, motivosInvalidas = {}; let invalidas = 0, validas = 0, insertadas = 0, desde = null, hasta = null;
  const n = CI.COLUMNAS.length + 1;     // + lote_id
  // Se procesa por bloques de 300 filas: la memoria no crece con el tamaño del archivo.
  const alBloque = async objs => {
    const bloque = [];
    for (const o of objs) {
      const x = CI.normalizarFila(o, C.hmac);
      if (!x.ok) { invalidas++; motivosInvalidas[x.motivo] = (motivosInvalidas[x.motivo] || 0) + 1; continue; }
      validas++; const r = x.r;
      const st = r.estatus || '(SIN ESTATUS)'; porEstatus[st] = (porEstatus[st] || 0) + 1;
      if (!desde || r.fecha < desde) desde = r.fecha;
      if (!hasta || r.fecha > hasta) hasta = r.fecha;
      bloque.push(r);
    }
    if (!bloque.length) return;
    const ph = [], vals = [];
    bloque.forEach((r, k) => { ph.push('(' + Array.from({ length: n }, (_, c) => '$' + (k * n + c + 1)).join(',') + ')'); CI.COLUMNAS.forEach(c => vals.push(r[c])); vals.push(lote); });
    const ins = await db.query(`insert into cumplimiento.transacciones(${CI.COLUMNAS.join(',')},lote_id) values ${ph.join(',')} on conflict (llave) do nothing returning id`, vals);
    insertadas += ins.rows.length;
  };
  let leido;
  try { leido = await CI.leerPorBloques(req.file.buffer, 300, alBloque); }
  catch (e) {
    if (e && e.codigo) {
      // Si falló a medias, deshace lo que alcanzó a insertar de ESTE archivo (no deja cargas parciales).
      await db.query('delete from cumplimiento.transacciones where lote_id=$1', [lote]);
      return res.status(e.codigo === 'archivo_muy_grande' ? 413 : 400).json({ error: e.codigo, mensaje: e.mensaje });
    }
    await db.query('delete from cumplimiento.transacciones where lote_id=$1', [lote]).catch(() => {});
    console.error('[cumplimiento_ingesta]', e && e.message);
    return res.status(500).json({ error: 'error_carga', mensaje: 'No se pudo procesar el archivo; no se guardó nada de esta carga. Intenta de nuevo o divide el archivo.' });
  }
  const duplicadas = validas - insertadas;
  await db.query('insert into cumplimiento.cargas(lote_id,archivo,cargado_por,filas_archivo,validas,invalidas,insertadas,duplicadas,desde,hasta,por_estatus) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
    [lote, req.file.originalname || '', req.user.nombre, leido.filas, validas, invalidas, insertadas, duplicadas, desde, hasta, JSON.stringify(porEstatus)]);
  await bit(req, 'cumplimiento_ingesta', `${insertadas} nuevas, ${duplicadas} ya existían, ${invalidas} inválidas · lote ${lote} · archivo ${req.file.originalname || ''}`);
  res.json({ lote_id: lote, filas_archivo: leido.filas, validas, invalidas, motivos_invalidas: motivosInvalidas, insertadas, duplicadas, desde, hasta, por_estatus: porEstatus });
  // Alertas POL-CUM-FOR-006 sobre las fechas cargadas (en segundo plano: no retrasa ni rompe la carga).
  if (insertadas > 0 && desde && hasta) setImmediate(async () => {
    try {
      let nuevas = 0, ini = desde;
      for (let i = 0; i < 12 && ini <= hasta; i++) {            // tramos de hasta 31 días (máx. ~1 año por carga)
        const fin = new Date(Math.min(Date.parse(ini) + 30 * 86400000, Date.parse(hasta))).toISOString().slice(0, 10);
        nuevas += (await evaluarAlertasPLD(ini, fin)).nuevas; ini = new Date(Date.parse(fin) + 86400000).toISOString().slice(0, 10);
      }
      if (nuevas) console.log(`[pld_alertas] lote ${lote}: ${nuevas} alerta(s) nueva(s)`);
    } catch (e) { console.error('[pld_alertas]', e && e.message); }
  });
});

app.get('/api/cumplimiento/cargas', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const rows = (await db.query('select lote_id,archivo,cargado_por,cargado_at,filas_archivo,validas,invalidas,insertadas,duplicadas,desde::text as desde,hasta::text as hasta,por_estatus from cumplimiento.cargas order by cargado_at desc limit 20')).rows;
  const total = (await db.query('select count(*)::int n from cumplimiento.transacciones')).rows[0].n;
  res.json({ total_transacciones: total, cargas: rows });
});

// Revertir una carga (por si se subió el archivo equivocado). Solo admin; queda en bitácora.
app.delete('/api/cumplimiento/cargas/:lote', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const lote = String(req.params.lote);
  const c = (await db.query('select lote_id from cumplimiento.cargas where lote_id=$1', [lote])).rows[0];
  if (!c) return res.status(404).json({ error: 'no_existe' });
  const del = await db.query('delete from cumplimiento.transacciones where lote_id=$1', [lote]);
  await db.query('delete from cumplimiento.cargas where lote_id=$1', [lote]);
  await bit(req, 'cumplimiento_revertir_carga', `revirtió el lote ${lote} (${del.rowCount} transacciones)`);
  res.json({ ok: true, borradas: del.rowCount });
});

/* ---------- CUMPLIMIENTO · ANTIFRAUDE por tarjeta / BIN / estatus ----------
   Todo se agrega en la base (group by); a Node solo llegan los casos marcados (con tope). */
// "Rechazo": el gateway puede usar varias palabras; se reconocen las comunes. La tabla de estatus
// muestra los estatus crudos para ver si hace falta agregar alguna.
// Rechazo = estatus distinto de APROBADO que no sea cancelación / devolución / reverso / pendiente (en el archivo de PLD el motivo viene en el propio estatus: "FONDOS INSUFICIENTES", "TARJETA ROBADA"…).
const RECHAZO_SQL = "(estatus is not null and estatus <> '' and estatus !~ '^(APROBAD|CANCEL|DEVOL|REEMBOLS|REVERS|ANULAD|PENDIENT)')";
async function getConfigCump() {
  const r = (await db.query('select * from cumplimiento.config where id=1')).rows[0] || {};
  return { tarjeta_ops_dia: Number(r.tarjeta_ops_dia) || 5, tarjeta_rechazos_dia: Number(r.tarjeta_rechazos_dia) || 3, tarjeta_afiliaciones_dia: Number(r.tarjeta_afiliaciones_dia) || 3,
    bin_rechazos_dia: Number(r.bin_rechazos_dia) || 10, tasa_rechazo_pct: Number(r.tasa_rechazo_pct) || 30, min_ops_tasa: Number(r.min_ops_tasa) || 20,
    // Reglas de alertas y bloqueo (POL-CUM-FOR-006): lo guardado, completado con los valores del documento.
    reglas: PLD.normalizarParametros(typeof r.reglas === 'string' ? JSON.parse(r.reglas) : (r.reglas || {})) };
}
app.get('/api/cumplimiento/config', auth, async (req, res) => { if (!dbReady(res)) return; res.json(await getConfigCump()); });
app.put('/api/cumplimiento/config', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const b = req.body || {}; const ent = (v, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= 1 ? n : d; };
  const tasa = Number(b.tasa_rechazo_pct); 
  await db.query('update cumplimiento.config set tarjeta_ops_dia=$1,tarjeta_rechazos_dia=$2,tarjeta_afiliaciones_dia=$3,bin_rechazos_dia=$4,tasa_rechazo_pct=$5,min_ops_tasa=$6 where id=1',
    [ent(b.tarjeta_ops_dia, 5), ent(b.tarjeta_rechazos_dia, 3), ent(b.tarjeta_afiliaciones_dia, 3), ent(b.bin_rechazos_dia, 10), Number.isFinite(tasa) && tasa > 0 && tasa <= 100 ? tasa : 30, ent(b.min_ops_tasa, 20)]);
  if (b.reglas && typeof b.reglas === 'object') {
    const actual = (await getConfigCump()).reglas; const nuevas = PLD.normalizarParametros(b.reglas, actual);
    await db.query('update cumplimiento.config set reglas=$1 where id=1', [JSON.stringify(nuevas)]);
    // Si cambió el nivel de una regla, sus alertas abiertas (nuevas / en revisión) pasan al nuevo nivel.
    for (const r of PLD.REGLAS) if (nuevas['nivel_' + r.id] !== actual['nivel_' + r.id]) await db.query("update cumplimiento.alertas set nivel=$1 where regla=$2 and estatus in ('NUEVA','EN_REVISION')", [nuevas['nivel_' + r.id], r.id]);
    await bit(req, 'cumplimiento_config_reglas', 'actualizó los parámetros de alertas y bloqueo (POL-CUM-FOR-006)');
  }
  await bit(req, 'cumplimiento_config', 'actualizó umbrales antifraude');
  res.json(await getConfigCump());
});

/* ---------- CUMPLIMIENTO · ALERTAS Y BLOQUEO POR OPERATIVA INUSUAL (POL-CUM-FOR-006) ---------- */
app.get('/api/cumplimiento/reglas', auth, (req, res) => res.json({ reglas: PLD.REGLAS, globales: PLD.GLOBALES, niveles: PLD.NIVELES, medidas: PLD.MEDIDA }));
const fechaIsoOk = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) === v;
// Evalúa las reglas sobre un rango (máx. 93 días) y guarda las alertas nuevas. Idempotente.
// Una evaluación a la vez: cargas seguidas no deben competir por memoria (el servidor tiene poca RAM).
let colaPLD = Promise.resolve();
function evaluarAlertasPLD(desde, hasta) {
  const turno = colaPLD.then(() => evaluarAlertasPLDSerie(desde, hasta));
  colaPLD = turno.catch(() => {});
  return turno;
}
async function evaluarAlertasPLDSerie(desde, hasta) {
  if (!fechaIsoOk(desde) || !fechaIsoOk(hasta) || desde > hasta) throw Object.assign(new Error('rango'), { status: 400 });
  if ((Date.parse(hasta) - Date.parse(desde)) / 86400000 > 93) throw Object.assign(new Error('rango_largo'), { status: 400 });
  const r = await PLD.evaluar(db, desde, hasta, (await getConfigCump()).reglas);
  // Avisa por correo a los destinatarios configurados (si hay alertas nuevas); un fallo de correo nunca rompe la evaluación.
  // También reintenta lo pendiente de envíos anteriores (SES caído, correo desactivado/sin destinatarios en su momento).
  r.correo = await notificarAlertasPLD().catch(e => ({ enviado: false, motivo: 'error', error: e.message }));
  return r;
}
app.post('/api/cumplimiento/alertas/evaluar', auth, requiereRol('admin', 'operador'), async (req, res) => {
  if (!dbReady(res)) return;
  const { desde, hasta } = req.body || {};
  let r; try { r = await evaluarAlertasPLD(desde, hasta); } catch (e) { if (e.status === 400) return res.status(400).json({ error: e.message === 'rango_largo' ? 'rango_largo' : 'rango_invalido', mensaje: e.message === 'rango_largo' ? 'Evalúa a lo más 93 días por vez.' : 'Indica desde y hasta (AAAA-MM-DD).' }); throw e; }
  await bit(req, 'cumplimiento_alertas_evaluar', `${desde} a ${hasta}: ${r.nuevas} nuevas de ${r.detectadas} detectadas`);
  res.json(r);
});
function condicionesAlertas(q, sinEstatus) {
  const c = [], v = [];
  if (fechaIsoOk(q.desde)) { v.push(q.desde); c.push(`fecha >= $${v.length}`); }
  if (fechaIsoOk(q.hasta)) { v.push(q.hasta); c.push(`fecha <= $${v.length}`); }
  if (!sinEstatus && ['NUEVA', 'EN_REVISION', 'MEDIDA_APLICADA', 'FALSO_POSITIVO', 'CERRADA'].includes(q.estatus)) { v.push(q.estatus); c.push(`estatus = $${v.length}`); }
  if (!sinEstatus && q.estatus === 'ABIERTAS') c.push("estatus in ('NUEVA','EN_REVISION')");
  if (['AVISO', 'SUSPENDER', 'BLOQUEO'].includes(q.nivel)) { v.push(q.nivel); c.push(`nivel = $${v.length}`); }
  if (PLD.REGLAS.some(r => r.id === q.regla)) { v.push(q.regla); c.push(`regla = $${v.length}`); }
  return { where: c.length ? ' where ' + c.join(' and ') : '', v };
}
app.get('/api/cumplimiento/alertas', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const { where, v } = condicionesAlertas(req.query || {});
  const limit = Math.min(parseInt(req.query.limit, 10) || 300, 1000);
  const rows = (await db.query(`select al.id, al.regla, al.nivel, al.fecha::text f, al.hora_ini, al.hora_fin, al.terminal, al.comercio, al.cliente, al.numero_afiliacion afil, al.bin, al.tarjeta, al.monto, al.n_ops, al.detalle, al.evidencia, al.estatus, al.medida, al.nota, al.revisado_por, al.revisado_at, al.creada_at,
        af.mcc, af.descripcion_giro as giro
      from cumplimiento.alertas al left join afiliaciones af on af.numero_afiliacion = al.numero_afiliacion${where.replace(/\b(fecha|estatus|nivel|regla)\b/g, 'al.$1')} order by case al.nivel when 'BLOQUEO' then 0 when 'SUSPENDER' then 1 else 2 end, al.fecha desc, al.id desc limit ${limit}`, v)).rows
    .map(r => ({ ...r, monto: E.round2(Number(r.monto)), evidencia: typeof r.evidencia === 'string' ? JSON.parse(r.evidencia) : r.evidencia, accion: PLD.accionEjecutable(r) }));
  const rc = condicionesAlertas(req.query || {}, true);
  const resumen = (await db.query(`select nivel, estatus, count(*)::int n from cumplimiento.alertas${rc.where} group by 1,2`, rc.v)).rows;
  res.json({ alertas: rows, resumen, reglas: Object.fromEntries(PLD.REGLAS.map(r => [r.id, { titulo: r.titulo, nivel: r.nivel }])) });
});
app.patch('/api/cumplimiento/alertas/:id', auth, requiereRol('admin', 'operador'), async (req, res) => {
  if (!dbReady(res)) return;
  const id = parseInt(req.params.id, 10); const b = req.body || {};
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647) return res.status(404).json({ error: 'no_existe' });
  if (!['EN_REVISION', 'MEDIDA_APLICADA', 'FALSO_POSITIVO', 'CERRADA', 'NUEVA'].includes(b.estatus)) return res.status(400).json({ error: 'estatus_invalido', mensaje: 'Elige un estatus válido.' });
  const medida = String(b.medida || '').trim().slice(0, 200), nota = String(b.nota || '').trim().slice(0, 2000);
  if (b.estatus === 'MEDIDA_APLICADA' && !medida) return res.status(400).json({ error: 'medida_requerida', mensaje: 'Indica la medida aplicada (aviso atendido, terminal suspendida, tarjeta o BIN bloqueado…).' });
  if (b.estatus === 'FALSO_POSITIVO' && !nota) return res.status(400).json({ error: 'nota_requerida', mensaje: 'Explica por qué es falso positivo: queda como evidencia para el oficial de cumplimiento.' });
  const r = await db.query('update cumplimiento.alertas set estatus=$1, medida=coalesce(nullif($2,\'\'), medida), nota=coalesce(nullif($3,\'\'), nota), revisado_por=$4, revisado_at=now() where id=$5 returning id, regla, estatus',
    [b.estatus, medida, nota, req.user.nombre || req.user.email, id]);
  if (!r.rows.length) return res.status(404).json({ error: 'no_existe' });
  await bit(req, 'cumplimiento_alerta_estatus', `alerta #${id} ${r.rows[0].regla} → ${b.estatus}${medida ? ' · ' + medida : ''}`, { resource_type: 'cumplimiento_alerta', resource_id: id });
  res.json({ ok: true, ...r.rows[0] });
});
async function libroAlertasXlsx(rows) {
  const nivel = { AVISO: 'Aviso', SUSPENDER: 'Suspender', BLOQUEO: 'Bloqueo' }, est = { NUEVA: 'Nueva', EN_REVISION: 'En revisión', MEDIDA_APLICADA: 'Medida aplicada', FALSO_POSITIVO: 'Falso positivo', CERRADA: 'Cerrada' };
  const regla = Object.fromEntries(PLD.REGLAS.map(r => [r.id, r.titulo]));
  return X.buildPolipayXLSX({ title: 'Alertas y bloqueo por operativa inusual · POL-CUM-FOR-006', meta: `${rows.length} alerta(s)   ·   Generado ${new Date().toISOString().slice(0, 10)}`, footer: 'Polipay POS Settlement · Cumplimiento (PLD) · Solo se muestran BIN y últimos 4 dígitos de la tarjeta.',
    sheets: [{ name: 'Alertas', columns: [{ header: 'Fecha', width: 12, align: 'center' }, { header: 'Nivel', width: 11, align: 'center' }, { header: 'Regla', width: 8, align: 'center' }, { header: 'Descripción de la regla', width: 44, align: 'left' }, { header: 'Terminal', width: 18, align: 'left' }, { header: 'Comercio', width: 24, align: 'left' }, { header: 'Cliente', width: 20, align: 'left' }, { header: 'Afiliación', width: 13, align: 'left' }, { header: 'BIN', width: 9, align: 'center' }, { header: 'Tarjeta', width: 16, align: 'left' }, { header: 'Hora inicio', width: 10, align: 'center' }, { header: 'Hora fin', width: 10, align: 'center' }, { header: 'Operaciones', width: 11, align: 'center' }, { header: 'Monto', width: 15, numFmt: 'mxn' }, { header: 'Qué se detectó', width: 80, align: 'left' }, { header: 'Acción a ejecutar', width: 80, align: 'left' }, { header: 'Estatus', width: 16, align: 'left' }, { header: 'Medida aplicada', width: 30, align: 'left' }, { header: 'Nota', width: 40, align: 'left' }, { header: 'Revisó', width: 18, align: 'left' }],
      rows: rows.map(r => [String(r.fecha).slice(0, 10), nivel[r.nivel], r.regla, regla[r.regla] || '', r.terminal || '', r.comercio || '', r.cliente || '', r.numero_afiliacion || '', r.bin || '', r.tarjeta || '', r.hora_ini || '', r.hora_fin || '', r.n_ops, Number(r.monto), r.detalle || '', PLD.accionEjecutable({ ...r, afil: r.numero_afiliacion }), est[r.estatus], r.medida || '', r.nota || '', r.revisado_por || '']) }] });
}
app.get('/api/cumplimiento/alertas.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const { where, v } = condicionesAlertas(req.query || {});
  const rows = (await db.query(`select * from cumplimiento.alertas${where} order by fecha desc, id desc limit 20000`, v)).rows;
  const buf = await libroAlertasXlsx(rows);
  await bit(req, 'cumplimiento_alertas_xlsx', `exportó ${rows.length} alertas`);
  enviarXLSX(res, `alertas_pld_${new Date().toISOString().slice(0, 10)}.xlsx`, buf);
});

/* ---------- Correo de alertas: destinatarios configurables + envío ---------- */
app.get('/api/cumplimiento/alertas-destinatarios', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const rows = (await db.query('select id, nombre, email, niveles, activo, creado_at from cumplimiento.alerta_destinatarios order by activo desc, email')).rows;
  res.json(rows);
});
app.post('/api/cumplimiento/alertas-destinatarios', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const b = req.body || {}; const email = String(b.email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'email_invalido', mensaje: 'El correo no es válido.' });
  const niveles = (Array.isArray(b.niveles) ? b.niveles : []).filter(n => ['AVISO', 'SUSPENDER', 'BLOQUEO'].includes(n));
  if (!niveles.length) return res.status(400).json({ error: 'niveles_requeridos', mensaje: 'Elige al menos un nivel de alerta (Aviso, Suspender o Bloqueo).' });
  const r = await db.query(`insert into cumplimiento.alerta_destinatarios(nombre, email, email_cifrado, email_hash, niveles, activo, creado_por) values($1,$2,$3,$4,$5,$6,$7)
    on conflict (email_hash) do update set nombre=excluded.nombre, niveles=excluded.niveles, activo=excluded.activo returning id`,
    [String(b.nombre || '').trim().slice(0, 120) || null, email, C.encrypt(email), C.hmacEmail(email), niveles, b.activo !== false, req.user.nombre]);
  await bit(req, 'cumplimiento_alertas_destinatario', `${email} · ${niveles.join(',')}`, { resource_type: 'cumplimiento_alerta_dest', resource_id: r.rows[0].id });
  res.json({ ok: true, id: r.rows[0].id });
});
app.delete('/api/cumplimiento/alertas-destinatarios/:id', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const id = parseInt(req.params.id, 10); if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'no_existe' });
  await db.query('delete from cumplimiento.alerta_destinatarios where id=$1', [id]);
  await bit(req, 'cumplimiento_alertas_destinatario_baja', '#' + id, { resource_type: 'cumplimiento_alerta_dest', resource_id: id });
  res.json({ ok: true });
});
// Envía el aviso de alertas nuevas. Automático: solo alertas NUEVAS sin avisar y recientes. Manual (forzarIds): esas alertas, aunque ya se hayan avisado.
let notificandoPLD = false;
async function notificarAlertasPLD(opts) {
  opts = opts || {}; const forzar = Array.isArray(opts.forzarIds) && opts.forzarIds.length;
  if (!forzar) { if (notificandoPLD) return { enviado: false, motivo: 'en_proceso' }; notificandoPLD = true; }
  let reclamadas = [];
  try {
    const cfg = (await getConfigCump()).reglas;
    if (!forzar) {
      // Las que ya son viejas no se avisan (p. ej. al cargar un mes pasado): se marcan como omitidas.
      await db.query("update cumplimiento.alertas set notificada_at=now(), correo_estado='omitida' where notificada_at is null and estatus='NUEVA' and fecha < current_date - $1::int", [cfg.correo_dias]);
      if (!cfg.correo_activo) return { enviado: false, motivo: 'desactivado' };
    }
    if (!sesEnabled()) return { enviado: false, motivo: 'ses_no_configurado' };
    const dest = (await db.query('select nombre, email, niveles from cumplimiento.alerta_destinatarios where activo=true order by id')).rows;
    if (!dest.length) return { enviado: false, motivo: 'sin_destinatarios' };
    reclamadas = forzar
      ? (await db.query('select * from cumplimiento.alertas where id = any($1::bigint[]) order by id', [opts.forzarIds])).rows
      : (await db.query("update cumplimiento.alertas set notificada_at=now(), correo_estado='enviando' where notificada_at is null and estatus='NUEVA' returning *")).rows;
    if (!reclamadas.length) return { enviado: false, motivo: 'sin_alertas' };
    const norm = r => ({ ...r, f: String(r.fecha).slice(0, 10), fecha: String(r.fecha).slice(0, 10), afil: r.numero_afiliacion, monto: Number(r.monto) });
    const alertas = reclamadas.map(norm).sort((a, b) => ['BLOQUEO', 'SUSPENDER', 'AVISO'].indexOf(a.nivel) - ['BLOQUEO', 'SUSPENDER', 'AVISO'].indexOf(b.nivel));
    const reglas = Object.fromEntries(PLD.REGLAS.map(r => [r.id, { titulo: r.titulo, nivel: r.nivel }]));
    // Un correo por cada combinación distinta de niveles suscritos (los destinatarios iguales van juntos).
    const grupos = new Map();
    for (const d of dest) { const k = [...d.niveles].sort().join(','); if (!grupos.has(k)) grupos.set(k, { niveles: d.niveles, dest: [] }); grupos.get(k).dest.push(d); }
    let enviados = 0, errores = [];
    const logo = (() => { try { return [{ cid: 'polipay-logo', filename: 'polipay-logo.png', contentType: 'image/png', content: require('fs').readFileSync(path.join(__dirname, 'public', 'logo.png')) }]; } catch (_e) { return []; } })();
    for (const g of grupos.values()) {
      const propias = alertas.filter(a => g.niveles.includes(a.nivel)); if (!propias.length) continue;
      const mail = PLDC.armarCorreoAlertas({ alertas: propias, reglas, appUrl: process.env.APP_URL, nombre: g.dest.length === 1 ? g.dest[0].nombre : '' });
      try {
        const adj = await libroAlertasXlsx(reclamadas.filter(r => g.niveles.includes(r.nivel)));
        await sendSES({ to: g.dest.map(d => d.nombre ? `${d.nombre.replace(/["<>\r\n,;]/g, ' ')} <${d.email}>` : d.email), subject: mail.subject, html: mail.html, textFallback: mail.text, inlineImages: logo,
          attachments: [{ filename: `alertas_pld_${new Date().toISOString().slice(0, 10)}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', content: adj }] });
        enviados += g.dest.length;
      } catch (e) { errores.push(e.message); }
    }
    if (!forzar) {
      if (enviados) await db.query("update cumplimiento.alertas set correo_estado='enviada' where id = any($1::bigint[])", [reclamadas.map(r => r.id)]);
      else await db.query("update cumplimiento.alertas set notificada_at=null, correo_estado='error' where id = any($1::bigint[])", [reclamadas.map(r => r.id)]);   // se reintenta en la siguiente evaluación
    }
    await bit(null, 'cumplimiento_alertas_correo', `${alertas.length} alerta(s) → ${enviados} destinatario(s)${errores.length ? ' · ERROR ' + errores[0] : ''}`, { actor: { nombre: opts.actor || 'sistema', rol: '—' }, success: enviados > 0 });
    return { enviado: enviados > 0, alertas: alertas.length, destinatarios: enviados, error: errores[0] || null, motivo: enviados ? null : 'error_envio' };
  } catch (e) {
    if (reclamadas.length && !forzar) await db.query("update cumplimiento.alertas set notificada_at=null, correo_estado='error' where id = any($1::bigint[])", [reclamadas.map(r => r.id)]).catch(() => {});
    console.error('[pld_correo]', e && e.message); return { enviado: false, motivo: 'error', error: e && e.message };
  } finally { if (!forzar) notificandoPLD = false; }
}
app.post('/api/cumplimiento/alertas/:id/correo', auth, requiereRol('admin', 'operador'), async (req, res) => {
  if (!dbReady(res)) return;
  const id = parseInt(req.params.id, 10); if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'no_existe' });
  const r = await notificarAlertasPLD({ forzarIds: [id], actor: req.user.nombre });
  if (r.enviado) return res.json({ ok: true, ...r });
  const msg = { ses_no_configurado: 'SES no está configurado en el servidor.', sin_destinatarios: 'No hay destinatarios activos: agrégalos en Sistema → Alertas y bloqueo.', sin_alertas: 'La alerta no existe.', error_envio: 'No se pudo enviar el correo: ' + (r.error || 'error de SES') };
  res.status(r.motivo === 'sin_alertas' ? 404 : 409).json({ error: r.motivo || 'error', mensaje: msg[r.motivo] || 'No se envió el correo.' });
});


async function construirAntifraude(desde, hasta) {
  const cfg = await getConfigCump(); const P = [desde, hasta];
  const T = 'cumplimiento.transacciones'; const W = 'fecha between $1 and $2';
  const [grupos, afiliaciones] = [await getGrupos(), await getAfiliaciones()];
  const razonDe = afil => { const a = afiliaciones.find(x => String(x.numero_afiliacion) === String(afil)); return a ? (a.razon_social || '') : ''; };
  const grupoPorNombre = nombre => grupos.find(g => nrm(g.nombre_cliente) === nrm(nombre));
  const num = v => Number(v) || 0;

  const tot = (await db.query(`select count(*)::int total, count(*) filter (where estatus='APROBADO')::int aprob, count(*) filter (where ${RECHAZO_SQL})::int rech,
      count(*) filter (where tarjeta_key is not null)::int con_tarjeta, count(distinct tarjeta_key)::int tarjetas, coalesce(sum(cashback),0) cashback,
      coalesce(sum(monto) filter (where estatus='APROBADO'),0) monto_aprob
      from ${T} where ${W}`, P)).rows[0];
  const dist = async col => (await db.query(`select coalesce(${col},'(SIN DATO)') k, count(*)::int n, count(*) filter (where ${RECHAZO_SQL})::int rech,
      coalesce(sum(monto) filter (where estatus='APROBADO'),0) monto_aprob, coalesce(sum(monto),0) monto from ${T} where ${W} group by 1 order by n desc limit 30`, P)).rows
    .map(r => ({ k: r.k, n: r.n, rech: r.rech, monto: E.round2(num(r.monto)), monto_aprob: E.round2(num(r.monto_aprob)) }));
  const porEstatus = await dist('estatus'), porEstatusFin = await dist('estatus_fin'), porTipo = await dist('tipo_trans'), porModo = await dist('modo_entrada');

  // Tarjetas: misma tarjeta (BIN6|últimos 4) por día. Se marcan las que rebasan algún umbral.
  const cdSql = `select tarjeta_key, fecha::text f, min(left(bin,6)) bin, min(ultimos4) u4, min(emisor) emisor, count(*)::int n,
      count(*) filter (where estatus='APROBADO')::int aprob, count(*) filter (where ${RECHAZO_SQL})::int rech, count(distinct numero_afiliacion)::int nafil,
      coalesce(sum(monto) filter (where estatus='APROBADO'),0) monto_aprob, min(hora) hora_min, max(hora) hora_max,
      coalesce(sum(cashback),0) cashback, count(*) filter (where modo_entrada in ('MANUAL','URL'))::int n_riesgo
    from ${T} where ${W} and tarjeta_key is not null group by tarjeta_key, fecha
    having count(*) >= $3 or count(*) filter (where ${RECHAZO_SQL}) >= $4 or count(distinct numero_afiliacion) >= $5`;
  const cdP = [...P, cfg.tarjeta_ops_dia, cfg.tarjeta_rechazos_dia, cfg.tarjeta_afiliaciones_dia];
  const cdRiesgo = (await db.query(`with cd as (${cdSql}) select count(*)::int tarjeta_dias, count(distinct tarjeta_key)::int tarjetas, coalesce(sum(n),0)::int ops, coalesce(sum(monto_aprob),0) monto from cd`, cdP)).rows[0];
  const tarjetas = (await db.query(`${cdSql} order by n desc, rech desc limit 100`, cdP)).rows.map(r => {
    const senales = [];
    if (r.n >= cfg.tarjeta_ops_dia) senales.push(`${r.n} operaciones en el día`);
    if (r.rech >= cfg.tarjeta_rechazos_dia) senales.push(`${r.rech} rechazos`);
    if (r.nafil >= cfg.tarjeta_afiliaciones_dia) senales.push(`${r.nafil} afiliaciones`);
    return { tarjeta: `${r.bin || '——'} •••• ${r.u4 || '----'}`, bin: r.bin, ultimos4: r.u4, emisor: r.emisor || '', fecha: r.f, n: r.n, aprob: r.aprob, rech: r.rech, nafil: r.nafil,
      monto_aprob: E.round2(num(r.monto_aprob)), hora_min: r.hora_min, hora_max: r.hora_max, cashback: E.round2(num(r.cashback)), n_riesgo: r.n_riesgo, senales };
  }).sort((a, b) => b.senales.length - a.senales.length || b.n - a.n);

  // BINes: intentos y rechazos por BIN en el periodo, y el peor día.
  const binSql = `with d as (select left(bin,6) b, fecha, count(*)::int n, count(*) filter (where ${RECHAZO_SQL})::int r from ${T} where ${W} and bin is not null group by 1,2),
      m as (select b, max(r)::int max_rech_dia, max(n)::int max_ops_dia from d group by b),
      t as (select left(bin,6) b, min(emisor) emisor, count(*)::int n, count(*) filter (where estatus='APROBADO')::int aprob, count(*) filter (where ${RECHAZO_SQL})::int rech,
            count(distinct tarjeta_key)::int tarjetas, count(distinct numero_afiliacion)::int nafil, coalesce(sum(monto) filter (where estatus='APROBADO'),0) monto_aprob
            from ${T} where ${W} and bin is not null group by 1)
    select t.*, m.max_rech_dia, m.max_ops_dia from t join m using (b) order by m.max_rech_dia desc, t.n desc limit 25`;
  const bines = (await db.query(binSql, P)).rows.map(r => ({ bin: r.b, emisor: r.emisor || '', n: r.n, aprob: r.aprob, rech: r.rech, tasa_rech: r.n ? E.round2(r.rech / r.n * 100) : 0,
    tarjetas: r.tarjetas, nafil: r.nafil, max_rech_dia: r.max_rech_dia, max_ops_dia: r.max_ops_dia, monto_aprob: E.round2(num(r.monto_aprob)), marcado: r.max_rech_dia >= cfg.bin_rechazos_dia }));
  const binesMarcados = (await db.query(`with d as (select left(bin,6) b, fecha, count(*) filter (where ${RECHAZO_SQL})::int r from ${T} where ${W} and bin is not null group by 1,2) select count(distinct b)::int n from d where r >= $3`, [...P, cfg.bin_rechazos_dia])).rows[0].n;

  // Afiliaciones con tasa de rechazo alta (con volumen mínimo para que el % signifique algo).
  const afils = (await db.query(`select numero_afiliacion afil, min(cliente) cliente, count(*)::int n, count(*) filter (where ${RECHAZO_SQL})::int rech,
      count(*) filter (where modo_entrada in ('MANUAL','URL'))::int n_riesgo, coalesce(sum(monto) filter (where estatus='APROBADO'),0) monto_aprob
      from ${T} where ${W} and numero_afiliacion is not null group by 1 having count(*) >= $3
      order by (count(*) filter (where ${RECHAZO_SQL}))::float / count(*) desc, count(*) desc limit 20`, [...P, cfg.min_ops_tasa])).rows.map(r => {
    const g = grupoPorNombre(r.cliente); const tasa = r.n ? r.rech / r.n * 100 : 0;
    return { afil: r.afil, nombre_cliente: g ? g.nombre_cliente : (r.cliente || '(sin homologar)'), razon_social: razonDe(r.afil), n: r.n, rech: r.rech, tasa_rech: E.round2(tasa),
      pct_riesgo: r.n ? E.round2(r.n_riesgo / r.n * 100) : 0, monto_aprob: E.round2(num(r.monto_aprob)), marcado: tasa >= cfg.tasa_rechazo_pct };
  });

  return { desde, hasta, config: cfg,
    kpis: { total: tot.total, aprobadas: tot.aprob, rechazadas: tot.rech, otras: tot.total - tot.aprob - tot.rech, tasa_rechazo_pct: tot.total ? E.round2(tot.rech / tot.total * 100) : 0,
      con_tarjeta: tot.con_tarjeta, pct_con_tarjeta: tot.total ? E.round2(tot.con_tarjeta / tot.total * 100) : 0, tarjetas_distintas: tot.tarjetas, cashback: E.round2(num(tot.cashback)),
      tarjetas_marcadas: cdRiesgo.tarjetas, tarjeta_dias_marcados: cdRiesgo.tarjeta_dias, ops_en_riesgo: cdRiesgo.ops, monto_en_riesgo: E.round2(num(cdRiesgo.monto)),
      bines_marcados: binesMarcados, afiliaciones_marcadas: afils.filter(a => a.marcado).length },
    por_estatus: porEstatus, por_estatus_fin: porEstatusFin, por_tipo: porTipo, por_modo: porModo, tarjetas, bines, afiliaciones: afils };
}
app.get('/api/cumplimiento/antifraude', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const anio = parseInt(req.query.y, 10) || new Date().getFullYear();
  const mes = parseInt(req.query.m, 10) || (new Date().getMonth() + 1);
  const { desde, hasta } = rangoMes(anio, mes);
  res.json({ anio, mes, ...(await construirAntifraude(desde, hasta)) });
});

function rangoMes(anio, mes) {
  const pad = n => String(n).padStart(2, '0');
  const desde = `${anio}-${pad(mes)}-01`;
  const ultDia = new Date(anio, mes, 0).getDate();
  const hasta = `${anio}-${pad(mes)}-${pad(ultDia)}`;
  return { desde, hasta, ultDia };
}
async function construirCumplimiento(anio, mes) {
  const { desde, hasta } = rangoMes(anio, mes);
  const mesAnt = mes === 1 ? 12 : mes - 1;
  const anioAnt = mes === 1 ? anio - 1 : anio;
  const { desde: desdeAnt, hasta: hastaAnt } = rangoMes(anioAnt, mesAnt);

  const [params, grupos, afiliaciones] = [await getParams(), await getGrupos(), await getAfiliaciones()];
  const umbral = Number(params.umbral_pld) || 0;
  const grupoPorNombre = nombre => grupos.find(g => nrm(g.nombre_cliente) === nrm(nombre));
  const razonDe = afil => (afiliaciones.find(a => a.numero_afiliacion === afil) || {}).razon_social || '';

  async function txPorGrupoAfil(desdeF, hastaF) {
    const rows = (await db.query(
      `select cliente, numero_afiliacion,
              count(*)::int as n_trx, coalesce(sum(monto),0) as monto,
              coalesce(sum(case when monto > $3 then 1 else 0 end),0)::int as n_umbral,
              coalesce(sum(case when monto > $3 then monto else 0 end),0) as monto_umbral
         from cumplimiento.transacciones
        where fecha between $1 and $2 and estatus='APROBADO'
        group by cliente, numero_afiliacion`,
      [desdeF, hastaF, umbral]
    )).rows;
    const m = new Map();
    for (const r of rows) {
      const g = grupoPorNombre(r.cliente); const idGrupo = g ? g.id_grupo : 0; const nombreGrupo = g ? g.nombre_cliente : (r.cliente || '(sin homologar)');
      const key = idGrupo + '||' + r.numero_afiliacion;
      const cur = m.get(key) || { id_grupo: idGrupo, nombre_cliente: nombreGrupo, numero_afiliacion: r.numero_afiliacion, n_trx: 0, monto: 0, n_umbral: 0, monto_umbral: 0 };
      cur.n_trx += r.n_trx; cur.monto += Number(r.monto) || 0; cur.n_umbral += r.n_umbral; cur.monto_umbral += Number(r.monto_umbral) || 0;
      m.set(key, cur);
    }
    return m;
  }
  const actual = await txPorGrupoAfil(desde, hasta);
  const anterior = await txPorGrupoAfil(desdeAnt, hastaAnt);

  // Detalle de cada operación individual sobre el umbral — con grupo
  // homologado y razón social, para el reporte de "operación inusual" (PLD).
  const opsUmbralRows = (await db.query(
    `select fecha::text as fecha, cliente, numero_afiliacion, monto, folio
       from cumplimiento.transacciones
      where fecha between $1 and $2 and estatus='APROBADO' and monto > $3
      order by monto desc`,
    [desde, hasta, umbral]
  )).rows;
  const operacionesUmbral = opsUmbralRows.map(r => {
    const g = grupoPorNombre(r.cliente);
    return { fecha: r.fecha, nombre_cliente: g ? g.nombre_cliente : (r.cliente || '(sin homologar)'), numero_afiliacion: r.numero_afiliacion, razon_social: razonDe(r.numero_afiliacion), monto: E.round2(Number(r.monto)), folio: r.folio || '' };
  });

  // Diario del mes (para la tendencia día a día).
  const diarioRows = (await db.query(
    `select fecha::text as fecha, count(*)::int as n_trx, coalesce(sum(monto),0) as monto,
            coalesce(sum(case when monto > $3 then 1 else 0 end),0)::int as n_umbral
       from cumplimiento.transacciones
      where fecha between $1 and $2 and estatus='APROBADO'
      group by fecha order by fecha`,
    [desde, hasta, umbral]
  )).rows.map(r => ({ fecha: r.fecha, n_trx: r.n_trx, monto: E.round2(Number(r.monto)), n_umbral: r.n_umbral }));

  // Contracargos del mes (tabla legacy, monto plano — ya homologada por grupo/afil).
  const ccRows = (await db.query(
    `select grupo_cliente, numero_afiliacion, coalesce(sum(monto),0) as monto, count(*)::int as n
       from contracargos
      where cargado_en_fecha between $1 and $2
      group by grupo_cliente, numero_afiliacion`,
    [desde, hasta]
  )).rows;
  const ccPorKey = new Map();
  for (const r of ccRows) {
    const g = grupoPorNombre(r.grupo_cliente); const idGrupo = g ? g.id_grupo : 0;
    const key = idGrupo + '||' + r.numero_afiliacion;
    const cur = ccPorKey.get(key) || { monto: 0, n: 0 };
    cur.monto += Number(r.monto) || 0; cur.n += r.n;
    ccPorKey.set(key, cur);
  }

  // Duplicadas y devoluciones sospechosas del mes (módulo Disputas), homologadas por nombre de grupo.
  async function disputaPorGrupoAfil(tabla) {
    const rows = (await db.query(
      `select cg.nombre as grupo_nombre, d.merchant_affiliation as afil, count(*)::int as n
         from disputa.${tabla} d
         left join disputa.client_groups cg on cg.id = d.client_group_id
        where d.creado_at::date between $1 and $2
        group by cg.nombre, d.merchant_affiliation`,
      [desde, hasta]
    )).rows;
    const m = new Map();
    for (const r of rows) {
      const g = grupoPorNombre(r.grupo_nombre); const idGrupo = g ? g.id_grupo : 0;
      const key = idGrupo + '||' + (r.afil || '');
      m.set(key, (m.get(key) || 0) + r.n);
    }
    return m;
  }
  const dupPorKey = await disputaPorGrupoAfil('duplicates');
  const refPorKey = await disputaPorGrupoAfil('refunds');

  const keys = new Set([...actual.keys(), ...ccPorKey.keys(), ...dupPorKey.keys(), ...refPorKey.keys()]);
  const detalle = [...keys].map(key => {
    const a = actual.get(key) || { id_grupo: Number(key.split('||')[0]), nombre_cliente: '(sin actividad)', numero_afiliacion: key.split('||')[1], n_trx: 0, monto: 0, n_umbral: 0, monto_umbral: 0 };
    const ant = anterior.get(key);
    const cc = ccPorKey.get(key) || { monto: 0, n: 0 };
    const variacion = ant && ant.monto > 0 ? E.round2(((a.monto - ant.monto) / ant.monto) * 100) : null;
    const tasaCC = a.monto > 0 ? E.round2((cc.monto / a.monto) * 100) : (cc.monto > 0 ? 100 : 0);
    return {
      id_grupo: a.id_grupo, nombre_cliente: a.nombre_cliente, numero_afiliacion: a.numero_afiliacion, razon_social: razonDe(a.numero_afiliacion),
      n_trx: a.n_trx, monto: E.round2(a.monto), monto_mes_anterior: ant ? E.round2(ant.monto) : 0, variacion_pct: variacion,
      n_umbral: a.n_umbral, monto_umbral: E.round2(a.monto_umbral),
      monto_contracargos: E.round2(cc.monto), n_contracargos: cc.n, tasa_contracargos_pct: tasaCC,
      n_duplicadas: dupPorKey.get(key) || 0, n_devoluciones: refPorKey.get(key) || 0,
    };
  }).sort((x, y) => y.monto - x.monto);

  const totales = detalle.reduce((s, d) => ({
    monto: s.monto + d.monto, n_trx: s.n_trx + d.n_trx, n_umbral: s.n_umbral + d.n_umbral, monto_umbral: s.monto_umbral + d.monto_umbral,
    monto_contracargos: s.monto_contracargos + d.monto_contracargos, n_duplicadas: s.n_duplicadas + d.n_duplicadas, n_devoluciones: s.n_devoluciones + d.n_devoluciones,
  }), { monto: 0, n_trx: 0, n_umbral: 0, monto_umbral: 0, monto_contracargos: 0, n_duplicadas: 0, n_devoluciones: 0 });
  totales.tasa_contracargos_pct = totales.monto > 0 ? E.round2((totales.monto_contracargos / totales.monto) * 100) : 0;

  return { anio, mes, desde, hasta, umbral_pld: umbral, umbral_contracargos_pct: Number(params.umbral_contracargos_pct) || 1, umbral_caida_pct: Number(params.umbral_caida_pct) || 30, totales, diario: diarioRows, detalle, operaciones_umbral: operacionesUmbral };
}

app.get('/api/cumplimiento/mes', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const anio = parseInt(req.query.y, 10) || new Date().getFullYear();
  const mes = parseInt(req.query.m, 10) || (new Date().getMonth() + 1);
  res.json(await construirCumplimiento(anio, mes));
});

app.get('/api/cumplimiento/mes.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const anio = parseInt(req.query.y, 10) || new Date().getFullYear();
  const mes = parseInt(req.query.m, 10) || (new Date().getMonth() + 1);
  const data = await construirCumplimiento(anio, mes);
  const headDet = ['Grupo de cliente', 'Afiliación', 'Razón social', 'Transacciones', 'Monto procesado', 'Monto mes anterior', 'Variación %', 'Trx sobre umbral', 'Monto sobre umbral', 'Monto contracargos', 'Tasa contracargos %', 'Duplicadas', 'Devoluciones sospechosas'];
  const rowsDet = data.detalle.map(d => [d.nombre_cliente, d.numero_afiliacion, d.razon_social, d.n_trx, d.monto, d.monto_mes_anterior, d.variacion_pct, d.n_umbral, d.monto_umbral, d.monto_contracargos, d.tasa_contracargos_pct, d.n_duplicadas, d.n_devoluciones]);
  const headDia = ['Fecha', 'Transacciones', 'Monto procesado', 'Trx sobre umbral'];
  const rowsDia = data.diario.map(d => [d.fecha, d.n_trx, d.monto, d.n_umbral]);
  const headUmb = ['Fecha', 'Grupo de cliente', 'Afiliación', 'Razón social', 'Monto', 'Folio'];
  const rowsUmb = data.operaciones_umbral.map(o => [o.fecha, o.nombre_cliente, o.numero_afiliacion, o.razon_social, o.monto, o.folio]);
  const af = await construirAntifraude(data.desde, data.hasta);
  const headTar = ['Tarjeta (BIN •••• últimos 4)', 'Emisor', 'Fecha', 'Operaciones', 'Aprobadas', 'Rechazadas', 'Afiliaciones', 'Monto aprobado', 'Primera hora', 'Última hora', 'Cashback', 'Manual/URL', 'Señales'];
  const rowsTar = af.tarjetas.map(t => [t.tarjeta, t.emisor, t.fecha, t.n, t.aprob, t.rech, t.nafil, t.monto_aprob, t.hora_min, t.hora_max, t.cashback, t.n_riesgo, t.senales.join(' · ')]);
  const headBin = ['BIN', 'Emisor', 'Operaciones', 'Aprobadas', 'Rechazadas', 'Tasa rechazo %', 'Tarjetas distintas', 'Afiliaciones', 'Máx. rechazos en un día', 'Máx. operaciones en un día', 'Monto aprobado', 'Marcado'];
  const rowsBin = af.bines.map(b => [b.bin, b.emisor, b.n, b.aprob, b.rech, b.tasa_rech, b.tarjetas, b.nafil, b.max_rech_dia, b.max_ops_dia, b.monto_aprob, b.marcado ? 'SÍ' : '']);
  const headAfi = ['Afiliación', 'Grupo de cliente', 'Razón social', 'Operaciones', 'Rechazadas', 'Tasa rechazo %', '% Manual/URL', 'Monto aprobado', 'Marcada'];
  const rowsAfi = af.afiliaciones.map(a => [a.afil, a.nombre_cliente, a.razon_social, a.n, a.rech, a.tasa_rech, a.pct_riesgo, a.monto_aprob, a.marcado ? 'SÍ' : '']);
  const headEst = ['Estatus', 'Operaciones', 'Rechazos', 'Monto', 'Monto aprobado'];
  const rowsEst = af.por_estatus.map(e => [e.k, e.n, e.rech, e.monto, e.monto_aprob]);
  const buf = X.buildXLSX([
    { name: 'Detalle por grupo', aoa: [headDet, ...rowsDet], cols: headDet.map(() => ({ wch: 18 })) },
    { name: 'Operaciones sobre umbral', aoa: [headUmb, ...rowsUmb], cols: headUmb.map(() => ({ wch: 20 })) },
    { name: 'Diario', aoa: [headDia, ...rowsDia], cols: headDia.map(() => ({ wch: 18 })) },
    { name: 'Antifraude · Tarjetas', aoa: [headTar, ...rowsTar], cols: headTar.map(() => ({ wch: 20 })) },
    { name: 'Antifraude · BINes', aoa: [headBin, ...rowsBin], cols: headBin.map(() => ({ wch: 18 })) },
    { name: 'Antifraude · Afiliaciones', aoa: [headAfi, ...rowsAfi], cols: headAfi.map(() => ({ wch: 20 })) },
    { name: 'Antifraude · Estatus', aoa: [headEst, ...rowsEst], cols: headEst.map(() => ({ wch: 18 })) },
  ]);
  await bit(req, 'cumplimiento', `exportó reporte de cumplimiento ${anio}-${mes}`);
  enviarXLSX(res, `cumplimiento_${anio}-${String(mes).padStart(2, '0')}.xlsx`, buf);
});

app.get('/api/cortes/fechas', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const rows = (await db.query("select fecha_liq::text as fecha_liq, count(*)::int n from transacciones where fecha_liq is not null and upper(estatus)='APROBADO' group by fecha_liq order by fecha_liq")).rows;
  const sinLiq = (await db.query("select count(*)::int n from transacciones where fecha_liq is null and upper(estatus)='APROBADO'")).rows[0].n;
  res.json({ fechas: rows.map(r => ({ iso: r.fecha_liq, n: r.n })), sinLiq });
});

// Gancho con Cards (BSO): al hacerse un corte aquí se hace también el corte de comisiones de Cards (lib/cards-routes.js).
const cardsHooks = {};
// Genera un corte en Borrador para una fecha de liquidación (cálculo + ledger + alertas). Lo usan "Nuevo corte" y el rechazo de un corte.
async function crearCorteBorrador(iso, nombreUsuario) {
  const c = await computeCorte(iso);
  const ins = (await db.query('insert into cortes(fecha_liq,fecha_liq_iso,estado,creado_por,total_monto,total_comp,total_disp,n_trx,cuadra,bloqueos) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id_corte',
    [E.fmtFecha(E.parseFecha(iso)), iso, 'Borrador', nombreUsuario, c.total_monto, c.total_comp, c.total_disp, c.n_trx, c.cuadra, c.bloqueos])).rows[0];
  const idCorte = ins.id_corte;
  await insertMany('calculos', ['corte_id', 'cliente', 'afil', 'id_grupo', 'razon', 'concepto', 'clabe', 'codigo_banco', 'banco', 'beneficiario', 'calc', 'faltantes', 'ajustes', 'reparto'],
    c.calculos.map(cc => ({ corte_id: idCorte, cliente: cc.cliente, afil: cc.afil, id_grupo: cc.id_grupo, razon: cc.razon, concepto: cc.concepto, clabe: cc.clabe, codigo_banco: cc.codigo_banco, banco: cc.banco, beneficiario: cc.beneficiario, calc: JSON.stringify(cc.calc), faltantes: JSON.stringify(cc.faltantes), ajustes: JSON.stringify(cc.ajustes), reparto: cc.reparto ? JSON.stringify(cc.reparto) : null })));
  // LEDGER: aplica los cargos que computeCorte determinó cobrables (FIFO,
  // capados a la bolsa disponible por bloque) y espeja el estatus hacia las
  // tablas legacy (contracargos/financiamientos/disputa.chargebacks) para que
  // esas vistas sigan mostrando algo coherente.
  await L.aplicarEnCorte(db, idCorte, c.aplicaciones);
  const aplicadas = c.aplicaciones.length;
  const montoAplicado = E.round2(c.aplicaciones.reduce((s, a) => s + a.monto_aplicado, 0));
  // SOBRE TASA: asienta lo cobrado por cada convenio (queda 'Liquidada' al cubrir el monto financiado). El aviso por correo sale al notificar el corte.
  const sobretasa = await SB.aplicarEnCorte(db, idCorte, iso, c.sobretasas);
  // ALERTAS: compara cada grupo contra su promedio histórico (mismo tipo de
  // día) y notifica si algo cayó >30%. Best-effort — nunca debe tumbar la
  // generación del corte.
  const alertasTrans = await evaluarAlertasTransaccionalidad(idCorte, c.calculos, iso).catch(e => { console.error('[alertas_transaccionalidad]', e.message); return []; });
  return { idCorte, c, aplicadas, montoAplicado, alertasTrans, sobretasa };
}
app.post('/api/cortes', auth, requiereRol('admin', 'operador'), async (req, res) => {
  if (!dbReady(res)) return;
  const iso = (req.body || {}).fecha_liq; if (!iso) return res.status(400).json({ error: 'fecha_liq' });
  const { idCorte, c, aplicadas, montoAplicado, alertasTrans, sobretasa } = await crearCorteBorrador(iso, req.user.nombre);
  await bit(req, 'corte_generar', `${E.fmtFecha(E.parseFecha(iso))}, ${c.calculos.length} grupos${aplicadas?`, ledger: ${aplicadas} aplicaciones por ${montoAplicado}`:''}${sobretasa.aplicadas?`, sobre tasa TPV: ${sobretasa.aplicadas} cobro(s) por ${sobretasa.monto} + IVA ${sobretasa.iva}${sobretasa.liquidadas.length?` · liquidó ${sobretasa.liquidadas.map(x => x.folio).join(', ')}`:''}`:''}${alertasTrans.length?`, ⚠ ${alertasTrans.length} caída(s) de transaccionalidad`:''}`, { resource_type: 'corte', resource_id: idCorte });
  if (cardsHooks.alCortePOS) cardsHooks.alCortePOS({ idCorte, fecha_liq: iso, quien: req.user.nombre }).catch(() => { /* de mejor esfuerzo */ });
  res.json({ id_corte: idCorte, contracargos_no_aplicados: c.cc_no_aplicados, ledger_aplicaciones: aplicadas, ledger_monto_aplicado: montoAplicado, alertas_transaccionalidad: alertasTrans, sobretasa });
});

app.get('/api/cortes', auth, async (req, res) => {
  if (!dbReady(res)) return;
  // Por corte: grupos, comisión (pactada + costo por trx) e IVA de la comisión, sumados de sus cálculos. Monto − comisión − IVA = a compensar.
  const num = k => `coalesce((calc->>'${k}')::numeric,0)`;
  const grp = (await db.query(`select corte_id, array_agg(distinct razon order by razon) as grupos,
      sum(${['com_tdd', 'com_tdc', 'com_amex', 'com_int', 'com_trx'].map(num).join('+')}) as comision,
      sum(${['iva_com_tdd', 'iva_com_tdc', 'iva_com_amex', 'iva_com_int', 'iva_com_trx'].map(num).join('+')}) as iva
    from calculos group by corte_id`)).rows;
  const gruposDe = new Map(grp.map(g => [g.corte_id, g]));
  const rows = (await db.query('select *, fecha_liq_iso::text as fli from cortes order by id_corte desc')).rows.map(c => {
    const g = gruposDe.get(c.id_corte) || {};
    return { ...c, total_monto: Number(c.total_monto), total_comp: Number(c.total_comp), total_disp: Number(c.total_disp), grupos: (g.grupos || []).filter(Boolean), comision: E.round2(Number(g.comision) || 0), iva: E.round2(Number(g.iva) || 0) };
  });
  res.json(rows);
});
// Reporte por cliente de UN corte (?corte=) o HISTÓRICO (?desde=&hasta=&estado=), opcionalmente de un solo
// cliente (?cliente= razón del grupo). Va antes de /api/cortes/:id para que Express no lo tome como id.
// Cortes (y sus cálculos por grupo/afiliación) que pide la consulta: UN corte (?corte=) o HISTÓRICO
// (?desde=&hasta=&estado=), opcionalmente de un solo cliente (?cliente=). Lo comparten el reporte por cliente y el detalle transaccional.
async function cortesYCalculos(q) {
  const isoOk = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  const where = [], args = [];
  if (q.corte) { args.push(parseInt(q.corte, 10)); where.push(`id_corte=$${args.length}`); }
  else {
    if (isoOk(q.desde)) { args.push(q.desde); where.push(`fecha_liq_iso>=$${args.length}`); }
    if (isoOk(q.hasta)) { args.push(q.hasta); where.push(`fecha_liq_iso<=$${args.length}`); }
    if (q.estado) { args.push(String(q.estado)); where.push(`estado=$${args.length}`); }
    else where.push("estado<>'Rechazado'"); // un corte rechazado no cuenta en reportes (su reemplazo sí)
  }
  const cortes = (await db.query(`select *, fecha_liq_iso::text as fli from cortes${where.length ? ' where ' + where.join(' and ') : ''} order by fecha_liq_iso, id_corte`, args)).rows;
  if (!cortes.length) return { error: { status: 404, body: { error: 'sin_datos', mensaje: 'No hay cortes con esos filtros.' } } };
  const cliente = q.cliente ? String(q.cliente) : '';
  const porId = new Map(cortes.map(c => [c.id_corte, c]));
  let cal = (await db.query('select * from calculos where corte_id = any($1::int[]) order by corte_id, razon, afil', [cortes.map(c => c.id_corte)])).rows
    .map(x => ({ ...x, calc: typeof x.calc === 'string' ? JSON.parse(x.calc) : x.calc, _corte: x.corte_id, _fli: porId.get(x.corte_id).fli }));
  if (cliente) cal = cal.filter(x => nrm(x.razon) === nrm(cliente));
  if (!cal.length) return { error: { status: 404, body: { error: 'sin_datos', mensaje: 'Ese cliente no aparece en los cortes seleccionados.' } } };
  return { cortes, cal, cliente };
}
// Reporte por cliente de UN corte (?corte=) o HISTÓRICO (?desde=&hasta=&estado=), opcionalmente de un solo
// cliente (?cliente= razón del grupo). Va antes de /api/cortes/:id para que Express no lo tome como id.
app.get('/api/cortes/reporte-cliente.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const r = await cortesYCalculos(req.query || {});
  if (r.error) return res.status(r.error.status).json(r.error.body);
  const { cortes, cal, cliente } = r;
  const slug = cliente ? '_' + cliente.replace(/[^\w]+/g, '_').slice(0, 40) : '';
  if (cortes.length === 1) {
    const c = cortes[0];
    await bit(req, 'reporte', `exportó reporte por cliente corte #${c.id_corte}${cliente ? ' · ' + cliente : ''}`);
    const buf = await buildReporteXLSX(c, cal, cliente ? { cliente } : {});
    return enviarXLSX(res, `reporte_cliente_corte_${c.id_corte}_${c.fli}${slug}.xlsx`, buf);
  }
  // Rango y número de cortes según las filas que sí entran (con cliente, solo los cortes donde aparece).
  const usados = cortes.filter(c => cal.some(x => x._corte === c.id_corte));
  const desde = usados[0].fli, hasta = usados[usados.length - 1].fli;
  await bit(req, 'reporte', `exportó reporte por cliente histórico ${desde} a ${hasta} (${usados.length} cortes)${cliente ? ' · ' + cliente : ''}`);
  const buf = await buildReporteXLSX({ fli: null, creado_por: req.user.nombre }, cal, { historico: { desde, hasta, n: usados.length }, cliente });
  enviarXLSX(res, `reporte_cliente_historico_${desde}_a_${hasta}${slug}.xlsx`, buf);
});
// Detalle transaccional (cada transacción con su comisión pactada, IVA y monto a dispersar) de UN corte o HISTÓRICO,
// con los mismos filtros que el reporte por cliente. Un corte trae el mismo libro que /api/cortes/:id/detalle-transaccional.xlsx;
// el histórico trae una hoja de resumen y una sola hoja con todas las transacciones de los cortes del rango.
app.get('/api/cortes/detalle-transaccional.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const r = await cortesYCalculos(req.query || {});
  if (r.error) return res.status(r.error.status).json(r.error.body);
  const { cortes, cal, cliente } = r;
  const slug = cliente ? '_' + cliente.replace(/[^\w]+/g, '_').slice(0, 40) : '';
  const usados = cortes.filter(c => cal.some(x => x._corte === c.id_corte));
  const fechas = [...new Set(usados.map(c => c.fli))];
  const vals = [fechas]; let extra = '';
  if (cliente) { vals.push([...new Set(cal.map(x => x.cliente))]); extra = ' and cliente = any($2::text[])'; }   // el nombre con el que las ventas entraron al corte
  const sel ="from transacciones where fecha_liq = any($1::date[]) and upper(estatus)='APROBADO'" + extra;
  const n = (await db.query('select count(*)::int n ' + sel, vals)).rows[0].n;
  if (n > DETALLE_MAX_TX) return res.status(413).json({ error: 'periodo_muy_grande', total: n, maximo: DETALLE_MAX_TX, mensaje: `El detalle tiene ${n} transacciones y el máximo por descarga es ${DETALLE_MAX_TX}. Acota las fechas o elige un cliente.` });
  const txs = (await db.query('select fecha_liq::text as fl, fecha,hora,cliente,comercio,numero_afiliacion as afil,producto,monto,folio,referencia,autorizacion,terminal,creado_at ' + sel + ' order by fecha_liq, fecha, hora, id', vals)).rows;
  const cat = { params: await getParams(), grupos: await getGrupos(), afilGrupo: await getAfilGrupo(), costos: await getCostos(), cuentas: await getCuentas() };
  if (usados.length === 1) {
    const c = usados[0];
    await bit(req, 'reporte', `exportó detalle transaccional corte #${c.id_corte}${cliente ? ' · ' + cliente : ''}`);
    const buf = await buildDetalleTransaccionalXLSX(c, cal.filter(x => x._corte === c.id_corte), txs, cat);
    return enviarXLSX(res, `detalle_transaccional_corte_${c.id_corte}_${c.fli}${slug}.xlsx`, buf);
  }
  const desde = usados[0].fli, hasta = usados[usados.length - 1].fli;
  await bit(req, 'reporte', `exportó detalle transaccional histórico ${desde} a ${hasta} (${usados.length} cortes, ${n} transacciones)${cliente ? ' · ' + cliente : ''}`);
  const buf = await buildDetalleTransaccionalHistoricoXLSX({ cortes: usados, cal, txs, cat, cliente, desde, hasta, creado_por: req.user.nombre });
  enviarXLSX(res, `detalle_transaccional_historico_${desde}_a_${hasta}${slug}.xlsx`, buf);
});
// Layouts históricos (SPEI y recuperación) de UN corte (?corte=) o de un rango (?desde=&hasta=&estado=), opcionalmente de un solo cliente (?cliente=).
// Misma consulta y filtros que el reporte por cliente y el detalle transaccional. Un corte trae el mismo libro que /api/cortes/:id/layout.xlsx
// (o layout-pendientes.xlsx); el rango trae esas órdenes juntas y una hoja ORIGEN que dice de qué corte sale cada una. Un corte rechazado nunca
// genera layout (su reemplazo sí). Es una copia de lo calculado: no se vuelve a calcular nada ni se cambia el estado de ningún pendiente.
async function cortesParaLayout(q) {
  const r = await cortesYCalculos(q);
  if (r.error) return r;
  const cortes = r.cortes.filter(c => c.estado !== 'Rechazado');
  if (!cortes.length) return { error: { status: 409, body: { error: 'corte_rechazado', mensaje: 'Corte rechazado: no se genera layout de dispersión. Usa el corte nuevo.' } } };
  const ids = new Set(cortes.map(c => c.id_corte));
  const cal = r.cal.filter(x => ids.has(x._corte));
  if (!cal.length) return { error: { status: 404, body: { error: 'sin_datos', mensaje: 'Esos cortes no tienen grupos para el filtro elegido.' } } };
  return { cortes, cal, cliente: r.cliente };
}
function libroLayoutHistorico(nombreHoja, orders, historico) {
  const referencia = referenciaHoy();
  const hojas = [{ name: nombreHoja, aoa: [HEAD_LAYOUT, ...orders.map(o => [o.concepto, String(o.clabe || ''), Number(o.cod) || o.cod, o.razon, '', o.cant, referencia, ''])], cols: COLS_LAYOUT }];
  if (historico) {
    const total = E.round2(orders.reduce((s, o) => s + Number(o.cant || 0), 0));
    hojas.push({ name: 'ORIGEN', aoa: [['Corte', 'Fecha liq.', 'Corte de origen', 'Concepto', 'Beneficiario', 'Cuenta clabe', 'Cantidad'],
      ...orders.map(o => [o.corte, o.fli, o.origen == null ? '' : o.origen, o.concepto, o.razon, String(o.clabe || ''), o.cant]),
      [], ['', '', '', '', '', 'Total', total]], cols: [{ wch: 8 }, { wch: 12 }, { wch: 16 }, { wch: 28 }, { wch: 32 }, { wch: 24 }, { wch: 16 }] });
  }
  return X.buildXLSX(hojas);
}
const detalleBloqueo = o => ({ razon: o.razon, afil: o.afil, importe: o.cant, falta: !o.clabe ? 'CLABE' : 'codigo_banco', corte: o.corte });
app.get('/api/cortes/layout-spei.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const r = await cortesParaLayout(req.query || {});
  if (r.error) return res.status(r.error.status).json(r.error.body);
  const { cortes, cal, cliente } = r;
  const orders = [];
  for (const c of cortes) {
    const dom = [], amex = [];
    for (const x of cal.filter(z => z._corte === c.id_corte)) { const o = ordenesDeFila(x); dom.push(...o.dom); amex.push(...o.amex); }
    for (const o of [...dom, ...amex]) orders.push({ ...o, corte: c.id_corte, fli: c.fli });
  }
  if (!orders.length) return res.status(404).json({ error: 'sin_datos', mensaje: 'Esos cortes no tienen órdenes de dispersión.' });
  const bloq = orders.filter(o => !o.clabe || !o.cod);
  if (bloq.length) return res.status(409).json({ error: 'bloqueado', detalle: bloq.map(detalleBloqueo) });
  const slug = cliente ? '_' + cliente.replace(/[^\w]+/g, '_').slice(0, 40) : '';
  const usados = cortes.filter(c => cal.some(x => x._corte === c.id_corte));
  if (usados.length === 1) {
    const c = usados[0];
    await bit(req, 'layout', `exportó layout corte #${c.id_corte} (${orders.length} órdenes)${cliente ? ' · ' + cliente : ''}`);
    return enviarXLSX(res, `layout_spei_corte_${c.id_corte}_${c.fli}${slug}.xlsx`, libroLayoutHistorico('LAYOUT', orders, false));
  }
  const desde = usados[0].fli, hasta = usados[usados.length - 1].fli;
  await bit(req, 'layout', `exportó layout histórico ${desde} a ${hasta} (${usados.length} cortes, ${orders.length} órdenes)${cliente ? ' · ' + cliente : ''}`);
  enviarXLSX(res, `layout_spei_historico_${desde}_a_${hasta}${slug}.xlsx`, libroLayoutHistorico('LAYOUT', orders, true));
});
app.get('/api/cortes/layout-recuperacion.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const r = await cortesParaLayout(req.query || {});
  if (r.error) return res.status(r.error.status).json(r.error.body);
  const { cortes, cliente } = r;
  const vistos = new Set(); let orders = [];
  for (const c of cortes) {
    // Corte ya dispersado: solo lo que se recuperó en él; los pendientes que siguen abiertos hoy no son de ese corte.
    const o = await ordenesRecuperacion(c.id_corte, { soloAplicadas: ['Dispersado', 'Cerrado'].includes(c.estado) });
    if (o.bloqueado) return res.status(409).json({ error: 'bloqueado', detalle: o.detalle.map(d => ({ ...d, corte: c.id_corte })) });
    for (const x of o.orders) { if (vistos.has(x.id)) continue; vistos.add(x.id); orders.push({ ...x, corte: c.id_corte, fli: c.fli }); }
  }
  if (cliente) orders = orders.filter(o => nrm(o.razon_grupo) === nrm(cliente) || nrm(o.razon) === nrm(cliente));
  if (!orders.length) return res.status(404).json({ error: 'sin_pendientes', mensaje: 'Esos cortes no recuperaron montos pendientes de cortes anteriores.' });
  const slug = cliente ? '_' + cliente.replace(/[^\w]+/g, '_').slice(0, 40) : '';
  const usados = cortes.filter(c => orders.some(o => o.corte === c.id_corte));
  if (usados.length === 1) {
    const c = usados[0];
    await bit(req, 'layout_pendientes', `exportó layout de recuperación corte #${c.id_corte} (${orders.length} órdenes)${cliente ? ' · ' + cliente : ''}`);
    return enviarXLSX(res, `layout_RECUPERACION_corte_${c.id_corte}_${c.fli}${slug}.xlsx`, libroLayoutHistorico('RECUPERACION', orders, false));
  }
  const desde = usados[0].fli, hasta = usados[usados.length - 1].fli;
  await bit(req, 'layout_pendientes', `exportó layout de recuperación histórico ${desde} a ${hasta} (${usados.length} cortes, ${orders.length} órdenes)${cliente ? ' · ' + cliente : ''}`);
  enviarXLSX(res, `layout_RECUPERACION_historico_${desde}_a_${hasta}${slug}.xlsx`, libroLayoutHistorico('RECUPERACION', orders, true));
});
// Auditoría (solo lectura): cortes donde se retuvo de más por afiliaciones compartidas por varios grupos.
app.get('/api/cortes/auditoria-retenciones', auth, requiereRol('admin', 'tesoreria', 'bancos'), async (req, res) => {
  if (!dbReady(res)) return;
  const rows = (await db.query(L.SQL_AUDITORIA_RETENCIONES)).rows.map(r => ({
    corte_id: r.corte_id, fecha: r.fecha, estado: r.estado, afiliacion: r.afil, filas_con_retencion: r.n_filas_con_retencion,
    retenido_en_filas: E.round2(Number(r.retenido_en_filas)), registrado_en_libro: E.round2(Number(r.registrado)), exceso: E.round2(Number(r.exceso)),
  }));
  res.json({ cortes_afectados: new Set(rows.map(r => r.corte_id)).size, exceso_total: E.round2(rows.reduce((s, r) => s + r.exceso, 0)), detalle: rows });
});
app.get('/api/cortes/:id', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const c = (await db.query('select * from cortes where id_corte=$1', [parseInt(req.params.id, 10)])).rows[0];
  if (!c) return res.status(404).json({ error: 'no_existe' });
  const cal = (await db.query('select * from calculos where corte_id=$1 order by id', [c.id_corte])).rows;
  res.json({ corte: { ...c, total_monto: Number(c.total_monto), total_comp: Number(c.total_comp), total_disp: Number(c.total_disp) }, calculos: cal });
});

// Retención manual DESDE el corte: el operador elige una retención/contracargo pendiente y la aplica a una fila (grupo + afiliación)
// de un corte en Borrador, sin depender del piso de fecha, de que el nombre del grupo coincida ni de la afiliación.
// Solo se puede retener lo que la fila tiene disponible en sus bolsas (DOM / AMEX): el a dispersar nunca queda negativo.
// Se registra en corte_aplicaciones (igual que la automática), así que borrar el corte revierte la retención.
async function filaRetenible(idCorte, idCalculo) {
  const c = (await db.query('select id_corte, estado, fecha_liq_iso::text as fecha from cortes where id_corte=$1', [idCorte])).rows[0];
  if (!c) return { error: { status: 404, body: { error: 'no_existe' } } };
  if (c.estado !== 'Borrador') return { error: { status: 409, body: { error: 'corte_no_borrador', estado: c.estado, mensaje: `El corte está ${c.estado}: solo se puede retener mientras está en Borrador. Borra el corte y vuelve a generarlo, o registra el ajuste en el siguiente corte.` } } };
  const f = (await db.query('select * from calculos where corte_id=$1 and id=$2', [idCorte, idCalculo])).rows[0];
  if (!f) return { error: { status: 404, body: { error: 'fila_no_existe', mensaje: 'Ese grupo no pertenece a este corte.' } } };
  const j = v => (typeof v === 'string' ? JSON.parse(v) : (v || {}));
  return { corte: c, fila: { ...f, calc: j(f.calc), ajustes: j(f.ajustes) } };
}
const disponibleFila = calc => ({ dom: Math.max(E.round2(calc.disp_dom || 0), 0), amex: Math.max(E.round2(calc.disp_amex || 0), 0) });
app.get('/api/cortes/:id/retenibles', auth, requiereRol('admin', 'operador'), async (req, res) => {
  if (!dbReady(res)) return;
  const idCorte = parseInt(req.params.id, 10), idCalc = parseInt(req.query.calculo, 10);
  if (!idCorte || !idCalc) return res.status(400).json({ error: 'calculo_requerido' });
  const F = await filaRetenible(idCorte, idCalc);
  if (F.error) return res.status(F.error.status).json(F.error.body);
  const { fila } = F;
  const cargos = (await db.query(
    `select g.id, g.origen_ref as folio, g.tipo, g.bloque, g.grupo_cliente as grupo, g.numero_afiliacion as afil,
            (g.monto_original - g.monto_retenido) as pendiente, g.estatus, g.fecha_retencion_desde::text as desde,
            exists(select 1 from corte_aplicaciones a where a.corte_id=$1 and a.cargo_id=g.id) as ya_en_corte
       from comercio_ledger_cargos g
      where g.estatus in ('Pendiente','Parcial') and g.monto_original - g.monto_retenido > 0.004
      order by (g.numero_afiliacion = $2) desc, g.creado_at asc, g.id asc`, [idCorte, String(fila.afil)])).rows
    .map(r => ({ ...r, pendiente: E.round2(r.pendiente), coincide_afil: String(r.afil) === String(fila.afil), coincide_grupo: nrm(r.grupo) === nrm(fila.cliente) }));
  res.json({ fila: { id: fila.id, razon: fila.razon, cliente: fila.cliente, afil: fila.afil }, disponible: disponibleFila(fila.calc), cargos });
});
app.post('/api/cortes/:id/retener', auth, requiereRol('admin', 'operador'), async (req, res) => {
  if (!dbReady(res)) return;
  const idCorte = parseInt(req.params.id, 10);
  const b = req.body || {};
  const idCalc = parseInt(b.calculo_id, 10);
  let idCargo = parseInt(b.cargo_id, 10);
  const nueva = !idCargo;   // sin cargo_id: se da de alta una retención nueva con su concepto, ligada a la afiliación y al grupo de la fila
  if (!idCorte || !idCalc || (nueva && !String(b.concepto || '').trim())) return res.status(400).json({ error: 'datos_requeridos', mensaje: nueva ? 'Escribe el concepto de la retención.' : 'Indica el grupo del corte y la retención.' });
  const F = await filaRetenible(idCorte, idCalc);
  if (F.error) return res.status(F.error.status).json(F.error.body);
  const { fila, corte } = F;
  if (nueva) {
    const tipoN = ['financiamiento', 'revenue_share'].includes(b.tipo) ? b.tipo : 'financiamiento';
    const bloqueN = String(b.bloque || 'DOM').toUpperCase() === 'AMEX' ? 'AMEX' : 'DOM';
    const montoN = E.round2(Number(b.monto));
    if (!(montoN > 0)) return res.status(400).json({ error: 'monto_invalido', mensaje: 'El monto a retener debe ser mayor a cero.' });
    const dN = disponibleFila(fila.calc);
    const propioN = bloqueN === 'AMEX' ? dN.amex : dN.dom, otroN = bloqueN === 'AMEX' ? dN.dom : dN.amex;
    if (propioN + otroN <= 0.004) return res.status(409).json({ error: 'sin_saldo', mensaje: `Este grupo no tiene saldo por dispersar para retener (${dN.dom} DOM · ${dN.amex} AMEX).` });
    // Alta como cualquier retención nueva: aparece en Retenciones y en el libro de cargos con su folio. Lo que no quepa en el saldo queda pendiente.
    const concepto = String(b.concepto).trim().slice(0, 200);
    const folio = await folioFIN(db);
    await db.query(
      `insert into financiamientos(folio, cargado_en_fecha, numero_afiliacion, grupo_cliente, tipo, concepto, bloque, monto, moneda, estatus, archivo_origen, creado_por)
       values($1,$2,$3,$4,$5,$6,$7,$8,'MXN','Pendiente',$9,$10)`,
      [folio, corte.fecha, String(fila.afil), fila.cliente, tipoN, concepto, bloqueN, montoN, `manual desde corte #${idCorte}`, req.user.nombre]);
    const alta = await L.registrarCargo(db, {
      origen: 'financiamiento_legacy', origen_ref: folio, numero_afiliacion: String(fila.afil), grupo_cliente: fila.cliente, bloque: bloqueN,
      tipo: tipoN, monto: montoN, fecha_retencion_desde: corte.fecha,
      snapshot_correo: { grupo: fila.cliente, afil: fila.afil, concepto, tipo: tipoN, monto: montoN, manual_desde_corte: idCorte },
      creado_por: req.user.nombre });
    idCargo = alta.id;
  }
  const g = (await db.query('select * from comercio_ledger_cargos where id=$1', [idCargo])).rows[0];
  if (!g || !['Pendiente', 'Parcial'].includes(g.estatus)) return res.status(409).json({ error: 'cargo_no_pendiente', mensaje: 'Esa retención ya no está pendiente.' });
  if ((await db.query('select 1 from corte_aplicaciones where corte_id=$1 and cargo_id=$2', [idCorte, idCargo])).rows.length)
    return res.status(409).json({ error: 'ya_aplicado_en_corte', mensaje: 'Esa retención ya se aplicó (total o parcialmente) en este corte. Un corte registra una sola aplicación por retención.' });
  const pendiente = E.round2(Number(g.monto_original) - Number(g.monto_retenido));
  const pedido = b.monto == null || b.monto === '' ? pendiente : E.round2(Number(b.monto));
  if (!(pedido > 0)) return res.status(400).json({ error: 'monto_invalido', mensaje: 'El monto a retener debe ser mayor a cero.' });
  if (pedido > pendiente + 0.004) return res.status(400).json({ error: 'monto_excede', mensaje: `La retención solo tiene ${pendiente} pendiente.` });
  // Bolsas disponibles: contracargos y ajustes son de su marca (solo su bolsa); financiamientos y revenue share completan con la otra.
  const disp = disponibleFila(fila.calc);
  const propio = g.bloque === 'AMEX' ? 'amex' : 'dom', otro = propio === 'dom' ? 'amex' : 'dom';
  const sinMarca = ['financiamiento', 'revenue_share'].includes(g.tipo);
  const tope = disp[propio] + (sinMarca ? disp[otro] : 0);
  if (tope <= 0.004) return res.status(409).json({ error: 'sin_saldo', mensaje: `Este grupo no tiene saldo por dispersar en el bloque ${g.bloque} para retener (${disp.dom} DOM · ${disp.amex} AMEX).` });
  const monto = E.round2(Math.min(pedido, tope));
  const tomaPropio = E.round2(Math.min(monto, disp[propio])), tomaOtro = E.round2(monto - tomaPropio);
  const take = { dom: propio === 'dom' ? tomaPropio : tomaOtro, amex: propio === 'amex' ? tomaPropio : tomaOtro };
  // Actualiza la fila: el a dispersar baja lo retenido y el desglose lo muestra como retención de su tipo.
  const calc = { ...fila.calc }, aj = { ...fila.ajustes };
  calc.contracargos_dom = E.round2((calc.contracargos_dom || 0) + take.dom);   calc.contracargos_amex = E.round2((calc.contracargos_amex || 0) + take.amex);
  calc.disp_dom = E.round2((calc.disp_dom || 0) - take.dom);                   calc.disp_amex = E.round2((calc.disp_amex || 0) - take.amex);
  calc.disp_total = E.round2(calc.disp_dom + calc.disp_amex);                  calc.comprobacion = calc.disp_total; calc.diferencia = 0;
  aj.contracargos_dom = calc.contracargos_dom; aj.contracargos_amex = calc.contracargos_amex;
  const esCC = ['contracargo', 'ajuste_manual'].includes(g.tipo);
  const k = esCC ? 'contracargo_solo_' : 'financiamiento_';
  aj[k + 'dom'] = E.round2((aj[k + 'dom'] || 0) + take.dom); aj[k + 'amex'] = E.round2((aj[k + 'amex'] || 0) + take.amex);
  aj.manuales = (aj.manuales || []).concat([{ cargo_id: idCargo, folio: g.origen_ref, monto, por: req.user.nombre, fecha: new Date().toISOString() }]);
  // Con reparto por comercio, lo retenido también baja de las partes (en proporción a lo que cada una tenía).
  const repartoNuevo = fila.reparto ? RC.reescalar(typeof fila.reparto === 'string' ? JSON.parse(fila.reparto) : fila.reparto, calc) : null;
  await db.query('update calculos set calc=$1, ajustes=$2, reparto=$4 where id=$3', [JSON.stringify(calc), JSON.stringify(aj), fila.id, repartoNuevo ? JSON.stringify(repartoNuevo) : null]);
  await L.aplicarEnCorte(db, idCorte, [{ cargo_id: idCargo, monto_aplicado: monto, bloque: g.bloque }]);
  const tot = (await db.query("select coalesce(sum((calc->>'disp_total')::numeric),0) as d from calculos where corte_id=$1", [idCorte])).rows[0];
  await db.query('update cortes set total_disp=$1 where id_corte=$2', [E.round2(Number(tot.d)), idCorte]);
  const restante = E.round2(pendiente - monto);
  await bit(req, 'corte_retener', `retención ${nueva ? 'nueva' : 'manual'} ${g.origen_ref}${nueva ? ' «' + String(b.concepto).trim().slice(0, 60) + '»' : ''} por ${monto} en ${fila.razon || fila.cliente} · afil ${fila.afil}${restante > 0.004 ? ` (quedan ${restante} pendientes)` : ''}${String(g.numero_afiliacion) !== String(fila.afil) ? ` ⚠ la retención era de la afiliación ${g.numero_afiliacion}` : ''}`, { resource_type: 'corte', resource_id: idCorte });
  res.json({ ok: true, folio: g.origen_ref, nueva, retenido: monto, pendiente_restante: restante, a_dispersar_fila: calc.disp_total });
});

/* ---------- Rechazo de corte ("no fue validado") ----------
   Tesorería (o admin) rechaza un corte en Borrador/Validado: queda como "Rechazado" con su motivo, se libera todo lo que
   había aplicado (retenciones/contracargos vuelven a Pendiente, pendientes de dispersión se liberan), se genera
   AUTOMÁTICAMENTE un corte nuevo para la misma fecha de liquidación y se avisa por correo a los destinatarios. */
function armarRechazoCorteHTML(d, logoSrc) {
  const brand = '#051B3B', accent = '#3083F4', muted = '#667085', line = '#e5e7eb', ink = '#1A1A1A', rojo = '#B42318';
  const logo = logoSrc || 'cid:polipay-logo';
  const subject = `⛔ Corte #${d.idCorte} rechazado · liquidación ${d.fechaLiq}${d.idNuevo ? ` · nuevo corte #${d.idNuevo}` : ''}`;
  const campos = [
    ['Corte rechazado', `#${d.idCorte}`], ['Fecha de liquidación', d.fechaLiq], ['Estado en que estaba', d.estadoAnterior || '—'],
    ['Rechazado por', d.quien || '—'], ['Cuándo', d.cuando],
    ['A dispersar (rechazado)', fmtMXN(d.totalRechazado)],
    ['Corte nuevo', d.idNuevo ? `#${d.idNuevo} (Borrador, pendiente de validar)` : 'No se pudo generar automáticamente — genéralo desde Cortes'],
  ];
  if (d.idNuevo) campos.push(['A dispersar (nuevo)', fmtMXN(d.totalNuevo)]);
  const filas = campos.map(([k, v]) => `<tr><td width="170" style="color:${muted};padding:6px 0">${escapeHtml(k)}</td><td style="padding:6px 0"><b>${escapeHtml(String(v == null ? '—' : v))}</b></td></tr>`).join('');
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#f4f6fb;font-family:Montserrat,Arial,sans-serif;color:${ink}">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f6fb;padding:24px 0"><tr><td align="center">
    <table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;background:#fff;border:1px solid ${line};border-radius:12px;overflow:hidden">
      <tr><td style="background:#ffffff;padding:26px 32px;border-bottom:1px solid ${line}">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
          <td><img src="${logo}" alt="Polipay" height="34" style="display:block;height:34px;border:0"></td>
          <td align="right" style="font:700 11px/1 Montserrat,Arial,sans-serif;color:${brand};letter-spacing:.12em;text-transform:uppercase">Polipay POS Settlement</td>
        </tr></table>
      </td></tr>
      <tr><td style="height:6px;background:${rojo}"></td></tr>
      <tr><td style="padding:34px 40px 8px">
        <div style="font:700 12px/1 Montserrat,Arial,sans-serif;color:${rojo};letter-spacing:.14em;text-transform:uppercase;margin:0 0 10px">⛔ Corte rechazado</div>
        <div style="font:700 22px/1.25 Montserrat,Arial,sans-serif;color:${brand};margin:0 0 8px">El corte #${escapeHtml(String(d.idCorte))} no fue validado</div>
        <div style="font:400 14px/1.6 Montserrat,Arial,sans-serif;color:${muted};margin:0 0 22px">Este corte no se debe dispersar. ${d.idNuevo ? `Se generó el corte nuevo #${escapeHtml(String(d.idNuevo))} para la misma fecha de liquidación; queda en Borrador hasta que se valide.` : 'No se pudo generar el corte nuevo de forma automática.'}</div>
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #fecdca;background:#fef3f2;border-radius:10px;margin:0 0 20px"><tr><td style="padding:14px 18px">
          <div style="font:700 11px/1 Montserrat,Arial,sans-serif;color:${rojo};letter-spacing:.12em;text-transform:uppercase;margin:0 0 8px">Motivo del rechazo</div>
          <div style="font:400 14px/1.6 Montserrat,Arial,sans-serif;color:${ink};white-space:pre-wrap">${escapeHtml(d.motivo || '—')}</div>
        </td></tr></table>
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid ${line};border-radius:10px;overflow:hidden;margin:0 0 24px">
          <tr><td style="padding:14px 18px;background:#f9fafb;border-bottom:1px solid ${line};font:700 11px/1 Montserrat,Arial,sans-serif;color:${muted};letter-spacing:.12em;text-transform:uppercase">Detalle</td></tr>
          <tr><td style="padding:14px 18px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="font:400 13px/1.7 Montserrat,Arial,sans-serif;color:${ink}">${filas}</table></td></tr>
        </table>
        <div style="text-align:center;margin:8px 0 18px"><a href="https://polipay-conciliacion-liquidacion.onrender.com" style="display:inline-block;background:${accent};color:#fff;text-decoration:none;font:700 13px/1 Montserrat,Arial,sans-serif;padding:14px 26px;border-radius:8px;letter-spacing:.04em">Abrir Cortes en Polipay POS Settlement →</a></div>
        <div style="font:400 12px/1.6 Montserrat,Arial,sans-serif;color:${muted};margin:20px 0 0;padding:14px 16px;background:#f9fafb;border:1px solid ${line};border-radius:8px">Las retenciones y contracargos que se habían aplicado en el corte rechazado se liberaron y se volverán a aplicar en el corte nuevo.</div>
      </td></tr>
      <tr><td style="padding:22px 32px 26px;border-top:1px solid ${line};font:400 12px/1.6 Montserrat,Arial,sans-serif;color:${muted}">Aviso automático de Polipay POS Settlement.</td></tr>
      <tr><td style="background:${brand};padding:14px 32px;font:400 11px/1.4 Montserrat,Arial,sans-serif;color:#cbd5e1">Polipay · Conciliación y liquidación</td></tr>
    </table>
  </td></tr></table>
</body></html>`;
  const textFallback = `Corte #${d.idCorte} rechazado (liquidación ${d.fechaLiq}) por ${d.quien}. Motivo: ${d.motivo}. ${d.idNuevo ? 'Corte nuevo: #' + d.idNuevo : 'No se generó corte nuevo.'}`;
  return { subject, html, textFallback };
}
async function datosRechazoCorte(idCorte) {
  const c = (await db.query('select *, fecha_liq_iso::text as fli from cortes where id_corte=$1', [idCorte])).rows[0];
  if (!c) return null;
  const nuevo = c.reemplazado_por ? (await db.query('select id_corte, total_disp from cortes where id_corte=$1', [c.reemplazado_por])).rows[0] : null;
  return {
    idCorte: c.id_corte, fechaLiq: c.fecha_liq, estadoAnterior: c.estado_previo_rechazo, quien: c.rechazado_por, motivo: c.motivo_rechazo,
    cuando: c.rechazado_at ? new Date(c.rechazado_at).toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }) : new Date().toLocaleString('es-MX'),
    totalRechazado: Number(c.total_disp || 0), idNuevo: nuevo ? nuevo.id_corte : null, totalNuevo: nuevo ? Number(nuevo.total_disp || 0) : 0,
  };
}
// Correo "raíz" del hilo: la primera notificación que salió de ese corte. Si es anterior a que se guardara el id,
// se recupera de la bitácora ("corte #N enviado (… msg <id>)"). null = ese corte nunca se notificó.
async function raizNotificacionCorte(idCorte) {
  const c = (await db.query('select notif_message_id, notif_subject from cortes where id_corte=$1', [idCorte])).rows[0] || {};
  let id = c.notif_message_id, asunto = c.notif_subject;
  if (!id) {
    const b = (await db.query("select detalle from bitacora where accion='notificar' and detalle like $1 order by id asc limit 1", [`corte #${idCorte} enviado%`])).rows[0];
    const m = b && /msg ([\w.-]+)\)/.exec(b.detalle || '');
    if (m) { id = m[1]; try { asunto = (await armarInformeHTML(idCorte, {})).subject; } catch (_e) { asunto = null; } }
  }
  return id ? { id, asunto } : null;
}
async function enviarCorreoRechazoCorte(idCorte) {
  if (!sesEnabled()) return { enviado: false, motivo: 'ses_no_configurado' };
  const destRaw = (await db.query("select email,email_cifrado,nombre,nombre_cifrado,tipo from destinatarios where activo=true order by email")).rows;
  const dest = destRaw.map(d => ({ email: descifraTexto(d.email_cifrado, d.email), nombre: descifraTexto(d.nombre_cifrado, d.nombre), tipo: d.tipo }));
  const fmtAddr = d => d.nombre ? `"${d.nombre}" <${d.email}>` : d.email;
  const to = dest.filter(d => (d.tipo || 'to') === 'to').map(fmtAddr), cc = dest.filter(d => d.tipo === 'cc').map(fmtAddr), bcc = dest.filter(d => d.tipo === 'bcc').map(fmtAddr);
  if (!to.length) return { enviado: false, motivo: 'sin_destinatarios' };
  const datos = await datosRechazoCorte(idCorte);
  if (!datos) return { enviado: false, motivo: 'no_existe' };
  const logoBuf = require('fs').readFileSync(path.join(__dirname, 'public', 'logo.png'));
  const { subject, html, textFallback } = armarRechazoCorteHTML(datos, 'cid:polipay-logo');
  // Hilo: respuesta ("Re:" + In-Reply-To/References) al primer correo de notificación del corte.
  // SES entrega cada mensaje con Message-ID <MessageId@email.amazonses.com> (o <MessageId@región.amazonses.com> fuera de us-east-1).
  const raiz = await raizNotificacionCorte(idCorte).catch(() => null);
  const region = process.env.AWS_REGION || 'us-east-1', dominio = region === 'us-east-1' ? 'email.amazonses.com' : `${region}.amazonses.com`;
  const refId = raiz ? `<${raiz.id}@${dominio}>` : null;
  const asunto = raiz && raiz.asunto ? 'Re: ' + raiz.asunto : subject;
  const messageId = await sendSES({ to, cc, bcc, subject: asunto, html, textFallback, headers: refId ? { 'In-Reply-To': refId, References: refId } : undefined, inlineImages: [{ cid: 'polipay-logo', filename: 'polipay-logo.png', contentType: 'image/png', content: logoBuf }] });
  return { enviado: true, destinatarios: dest.length, messageId, en_hilo: !!refId };
}
app.get('/api/cortes/:id/rechazo/preview.html', auth, requiereRol('admin', 'tesoreria', 'bancos'), async (req, res) => {
  if (!dbReady(res)) return;
  const datos = await datosRechazoCorte(parseInt(req.params.id, 10));
  if (!datos || !datos.motivo) return res.status(404).send('Ese corte no está rechazado.');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(armarRechazoCorteHTML(datos, '/public/logo.png').html);
});
app.post('/api/cortes/:id/rechazar', auth, requiereRol('admin', 'tesoreria'), async (req, res) => {
  if (!dbReady(res)) return;
  const id = parseInt(req.params.id, 10);
  const motivo = String((req.body || {}).motivo || '').trim();
  if (motivo.length < 5) return res.status(400).json({ error: 'motivo_requerido', mensaje: 'Escribe el motivo del rechazo (mínimo 5 caracteres).' });
  const c = (await db.query('select *, fecha_liq_iso::text as fli from cortes where id_corte=$1', [id])).rows[0];
  if (!c) return res.status(404).json({ error: 'no_existe' });
  if (!['Borrador', 'Validado'].includes(c.estado)) return res.status(409).json({ error: 'transicion_invalida', estado: c.estado, mensaje: c.estado === 'Rechazado' ? 'Este corte ya fue rechazado.' : `Un corte ${c.estado} ya no se puede rechazar.` });
  // Libera todo lo que el corte había tomado: ledger (retenciones/contracargos → Pendiente) y pendientes de dispersión.
  await L.revertirCorte(db, id);
  await SB.revertirCorte(db, id);
  await db.query('delete from corte_aplicaciones where corte_id=$1', [id]);
  await DP.revertirCorte(db, id);
  await db.query('delete from alertas_transaccionalidad where corte_id=$1', [id]).catch(() => { /* tabla opcional */ });
  await db.query("update cortes set estado='Rechazado', estado_previo_rechazo=$1, motivo_rechazo=$2, rechazado_por=$3, rechazado_at=now() where id_corte=$4", [c.estado, motivo, req.user.nombre, id]);
  // Corte nuevo para la MISMA fecha de liquidación.
  let idNuevo = null, errNuevo = null;
  try {
    const r = await crearCorteBorrador(c.fli, req.user.nombre);
    idNuevo = r.idCorte;
    await db.query('update cortes set reemplazado_por=$1 where id_corte=$2', [idNuevo, id]);
    if (cardsHooks.alCortePOS) cardsHooks.alCortePOS({ idCorte: idNuevo, fecha_liq: c.fli, quien: req.user.nombre }).catch(() => { /* de mejor esfuerzo */ });
  } catch (e) { errNuevo = e.message; console.error('[rechazar corte] no se pudo regenerar:', e.message); }
  await bit(req, 'corte_rechazar', `corte #${id} (${c.estado}) rechazado: ${motivo}${idNuevo ? ` → nuevo corte #${idNuevo}` : ` · ⚠ no se pudo generar el nuevo: ${errNuevo}`}`, { resource_type: 'corte', resource_id: id });
  // Aviso por correo (de mejor esfuerzo: un fallo de SES nunca deshace el rechazo).
  const correo = await enviarCorreoRechazoCorte(id).catch(e => ({ enviado: false, motivo: 'error_envio', error: e.message }));
  await bit(req, 'corte_rechazar_correo', correo.enviado ? `aviso enviado a ${correo.destinatarios} destinatario(s)` : `aviso no enviado: ${correo.motivo}${correo.error ? ' · ' + correo.error : ''}`, { resource_type: 'corte', resource_id: id, success: !!correo.enviado });
  res.json({ ok: true, id_nuevo: idNuevo, error_nuevo: errNuevo, correo });
});

// Conciliar contra un layout ya dispersado: se sube el layout con lo que SÍ se pagó; lo que el corte mandaba pagar y no aparece es lo que NO se dispersó.
// Solo sugiere (no escribe nada): devuelve, por cada orden del corte y de la recuperación, si apareció en el archivo, y el usuario lo revisa en
// «Marcar dispersado» antes de confirmar. Debe definirse antes de la ruta genérica /api/cortes/:id/:accion.
app.post('/api/cortes/:id/layout-dispersado', auth, requiereRol('admin', 'bancos'), upload.single('archivo'), validaArchivo, async (req, res) => {
  if (!dbReady(res)) return;
  const c = (await db.query('select id_corte, estado from cortes where id_corte=$1', [parseInt(req.params.id, 10)])).rows[0];
  if (!c) return res.status(404).json({ error: 'no_existe' });
  if (c.estado !== 'Validado') return res.status(409).json({ error: 'transicion_invalida', estado: c.estado, mensaje: 'Solo se concilia un corte Validado (antes de marcarlo dispersado).' });
  if (!req.file) return res.status(400).json({ error: 'sin_archivo', mensaje: 'Sube el layout con lo que sí se dispersó (.xlsx).' });
  let filas;
  try {
    const XLSX = require('xlsx');
    const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
    // La hoja del layout: la primera que traiga el encabezado (el layout histórico trae además una hoja ORIGEN).
    for (const nombre of wb.SheetNames) {
      const aoa = XLSX.utils.sheet_to_json(wb.Sheets[nombre], { header: 1, raw: true, defval: '' });
      filas = LD.filasDeHoja(aoa);
      if (filas) break;
    }
  } catch (e) { return res.status(400).json({ error: 'archivo_ilegible', mensaje: 'No se pudo leer el archivo. Sube el .xlsx del layout.' }); }
  if (!filas) return res.status(400).json({ error: 'sin_encabezado', mensaje: 'No encontré las columnas del layout (Concepto, Cuenta clabe del beneficiario, Cantidad).' });
  const cal = (await db.query('select * from calculos where corte_id=$1', [c.id_corte])).rows
    .map(x => ({ ...x, calc: typeof x.calc === 'string' ? JSON.parse(x.calc) : x.calc }));
  const esperadas = [];
  for (const x of cal) {
    const o = ordenesDeFila(x);
    for (const q of [...o.dom, ...o.amex]) esperadas.push({ clave: { tipo: 'calculo', id: x.id, bloque: q.bloque, parte: q.parte }, clabe: q.clabe, cant: q.cant, concepto: q.concepto, etiqueta: `${q.razon} · Afil ${q.afil} · ${q.bloque}` });
  }
  const rec = await ordenesRecuperacion(c.id_corte);
  const avisos = [];
  if (rec.bloqueado) avisos.push('La recuperación tiene órdenes sin CLABE/banco; no se pudo cruzar con el archivo.');
  for (const q of (rec.orders || [])) esperadas.push({ clave: { tipo: 'pendiente', id: q.id }, clabe: q.clabe, cant: q.cant, concepto: q.concepto, etiqueta: `${q.razon} · Afil ${q.afil} · recuperación` });
  const { resultado, sobrantes, distintas } = LD.conciliar(esperadas, filas);
  const items = resultado.map((r, i) => ({ ...r.clave, dispersado: r.dispersado, etiqueta: esperadas[i].etiqueta, cantidad: esperadas[i].cant }));
  const nd = items.filter(i => !i.dispersado);
  const resumen = {
    filas_archivo: filas.length, ordenes: items.length, dispersadas: items.length - nd.length, no_dispersadas: nd.length,
    monto_dispersado: E.round2(items.filter(i => i.dispersado).reduce((s, i) => s + i.cantidad, 0)), monto_no_dispersado: E.round2(nd.reduce((s, i) => s + i.cantidad, 0)),
  };
  await bit(req, 'corte_conciliar_layout', `conciliación contra layout dispersado corte #${c.id_corte}: ${resumen.dispersadas}/${resumen.ordenes} órdenes encontradas, ${resumen.no_dispersadas} sin pago`, { resource_type: 'corte', resource_id: c.id_corte });
  res.json({ ok: true, items, resumen, sobrantes, distintas: distintas.map(d => ({ ...d, etiqueta: (esperadas.find(e => e.clave === d.clave) || {}).etiqueta })), avisos });
});

function transicionValida(estado, accion) {
  return (accion === 'validar' && estado === 'Borrador') || (accion === 'dispersar' && estado === 'Validado') || (accion === 'cerrar' && estado === 'Dispersado');
}
app.post('/api/cortes/:id/:accion', auth, async (req, res, next) => {
  // La ruta específica /notificar se define más abajo — dejarla pasar.
  if (req.params.accion === 'notificar') return next();
  if (!dbReady(res)) return;
  const accion = req.params.accion; if (!['validar', 'dispersar', 'cerrar'].includes(accion)) return res.status(404).json({ error: 'accion' });
  // Segregación de funciones: tesorería valida, bancos dispersa y cierra. Admin puede todo.
  const rolOk = accion === 'validar' ? ['admin', 'tesoreria'] : accion === 'dispersar' ? ['admin', 'bancos'] : ['admin', 'bancos'];
  if (!rolOk.includes(req.user.rol)) return res.status(403).json({ error: 'rol_no_autorizado', necesita: rolOk });
  const c = (await db.query('select * from cortes where id_corte=$1', [parseInt(req.params.id, 10)])).rows[0];
  if (!c) return res.status(404).json({ error: 'no_existe' });
  if (['Dispersado', 'Cerrado'].includes(c.estado) && accion !== 'cerrar') return res.status(409).json({ error: 'corte_inmutable', estado: c.estado });
  if (!transicionValida(c.estado, accion)) return res.status(409).json({ error: 'transicion_invalida', estado: c.estado });
  if (accion === 'validar') {
    if (!c.cuadra || c.bloqueos) return res.status(409).json({ error: 'no_cuadra_o_bloqueado' });
    await db.query('update cortes set estado=$1,validado_por=$2 where id_corte=$3', ['Validado', req.user.nombre, c.id_corte]);
    // NOTA: el ledger ya aplicó los cargos (FIFO, con espejo a legacy) al
    // CREAR el corte (Borrador) — no hay nada más que marcar aquí.
  }
  let noDispersados = 0, pendientesAsentadas = 0;
  if (accion === 'dispersar') {
    // items: [{tipo:'calculo', id, bloque:'DOM'|'AMEX', dispersado:bool, motivo?},
    //         {tipo:'pendiente', id, dispersado:bool}]
    // Por defecto (sin items) se asume TODO dispersado, igual que antes.
    const items = Array.isArray((req.body || {}).items) ? req.body.items : [];
    const cal = (await db.query('select * from calculos where corte_id=$1', [c.id_corte])).rows
      .map(x => ({ ...x, calc: typeof x.calc === 'string' ? JSON.parse(x.calc) : x.calc }));
    for (const it of items) {
      if (it.tipo === 'pendiente') {
        if (it.dispersado) { await DP.marcarAplicado(db, parseInt(it.id, 10), c.id_corte); pendientesAsentadas++; }
        continue; // si dispersado===false, se queda Pendiente tal cual (nada que hacer)
      }
      if (it.tipo !== 'calculo' || it.dispersado) continue; // default true: no tocar
      const fila = cal.find(x => x.id === parseInt(it.id, 10));
      if (!fila) continue;
      const bloque = String(it.bloque || '').toUpperCase();
      const monto = bloque === 'AMEX' ? fila.calc.disp_amex : fila.calc.disp_dom;
      if (!(Math.abs(monto) > 0.005)) continue; // nada que registrar si no había monto en ese bloque
      const col = bloque === 'AMEX' ? 'dispersado_amex' : 'dispersado_dom';
      await db.query(`update calculos set ${col}=false, motivo_no_dispersado=$1 where id=$2`, [it.motivo || null, fila.id]);
      // Con reparto por comercio el layout salió por cuenta (una orden por parte): el pendiente se guarda POR PARTE, con su comercio, para que la
      // recuperación pague a la misma cuenta y por el mismo importe. `it.parte` = índice de la parte; sin él (cliente viejo) se registran todas las partes.
      const rep = fila.reparto ? (typeof fila.reparto === 'string' ? JSON.parse(fila.reparto) : fila.reparto) : null;
      const campo = bloque === 'AMEX' ? 'disp_amex' : 'disp_dom', marca = bloque === 'AMEX' ? 'nd_amex' : 'nd_dom';
      if (rep && Array.isArray(rep.partes) && rep.partes.length) {
        const idx = it.parte != null && it.parte !== '' ? [parseInt(it.parte, 10)] : rep.partes.map((_, i) => i);
        for (const i of idx) {
          const p = rep.partes[i];
          if (!p || !(Math.abs(p[campo]) > 0.005)) continue;
          p[marca] = true;
          await DP.registrar(db, {
            origen_corte_id: c.id_corte, origen_calculo_id: fila.id,
            numero_afiliacion: fila.afil, grupo_cliente: fila.cliente, id_grupo: fila.id_grupo,
            bloque, monto: E.round2(p[campo]), motivo: it.motivo || null, creado_por: req.user.nombre, comercio: p.es_resto ? null : p.comercio,
          });
          noDispersados++;
        }
        await db.query('update calculos set reparto=$1 where id=$2', [JSON.stringify(rep), fila.id]);
        fila.reparto = rep; // la siguiente parte de la misma fila parte de lo ya marcado
        continue;
      }
      await DP.registrar(db, {
        origen_corte_id: c.id_corte, origen_calculo_id: fila.id,
        numero_afiliacion: fila.afil, grupo_cliente: fila.cliente, id_grupo: fila.id_grupo,
        bloque, monto, motivo: it.motivo || null, creado_por: req.user.nombre,
      });
      noDispersados++;
    }
    await db.query('update cortes set estado=$1,dispersado_por=$2 where id_corte=$3', ['Dispersado', req.user.nombre, c.id_corte]);
  }
  if (accion === 'cerrar') await db.query('update cortes set estado=$1 where id_corte=$2', ['Cerrado', c.id_corte]);
  await bit(req, 'corte_' + accion, `estado→${accion === 'validar' ? 'Validado' : accion === 'dispersar' ? 'Dispersado' : 'Cerrado'}${noDispersados ? `, ${noDispersados} bloque(s) marcados no dispersados` : ''}${pendientesAsentadas ? `, ${pendientesAsentadas} pendiente(s) anterior(es) saldadas` : ''}`, { resource_type: 'corte', resource_id: c.id_corte });
  res.json({ ok: true, no_dispersados: noDispersados, pendientes_asentadas: pendientesAsentadas });
});
app.delete('/api/cortes', auth, requiereRol('admin', 'operador'), async (req, res) => {
  if (!dbReady(res)) return;
  // Revertir en el ledger TODAS las aplicaciones de TODOS los cortes antes de
  // borrarlos (cascade borraría corte_aplicaciones sin darnos chance de leerlas).
  const ids = (await db.query('select id_corte from cortes')).rows.map(r => r.id_corte);
  for (const id of ids) { await L.revertirCorte(db, id); await SB.revertirCorte(db, id); await DP.revertirCorte(db, id); }
  // Las dispersiones_pendientes cuyo origen era uno de estos cortes pierden la
  // referencia (FK on delete set null) pero SIGUEN vivas — el monto no
  // dispersado no se pierde solo porque se borre el corte donde se originó.
  await db.query('delete from cortes'); await bit(req, 'corte', 'vació cortes'); res.json({ ok: true });
});
// Eliminar un corte individual (borra sus cálculos por FK cascade)
app.delete('/api/cortes/:id', auth, requiereRol('admin', 'operador'), async (req, res) => {
  if (!dbReady(res)) return;
  const id = parseInt(req.params.id, 10);
  const c = (await db.query('select estado from cortes where id_corte=$1', [id])).rows[0];
  if (!c) return res.status(404).json({ error: 'no_existe' });
  // Revertir en el ledger ANTES de borrar (delete cascadea corte_aplicaciones).
  await L.revertirCorte(db, id);
  await SB.revertirCorte(db, id);
  await DP.revertirCorte(db, id);
  await db.query('delete from cortes where id_corte=$1', [id]);
  await bit(req, 'corte_baja', `estado ${c.estado}`, { resource_type: 'corte', resource_id: id });
  res.json({ ok: true });
});

/* ---------- descargas .xlsx (generadas por el server) ---------- */
function enviarXLSX(res, filename, buffer) {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buffer);
}
// Órdenes SPEI de una fila del corte (grupo + afiliación). Sin reparto: una orden por bloque a la cuenta del grupo, como siempre. Con reparto por
// comercio (algún comercio con CLABE propia): una orden por cada parte con su CLABE y su banco; en "Nombre del beneficiario" va el NOMBRE DEL COMERCIO (no la razón
// social); el concepto es el mismo del grupo.
function ordenesDeFila(x, { prefijo = '', soloNoDispersado = false } = {}) {
  const dom = [], amex = [];
  const concDom = prefijo + x.concepto, concAmex = prefijo + `DISPERSION ${E.ult3(x.afil)}CPPXAMEX00${x.id_grupo}`;
  const rep = x.reparto ? (typeof x.reparto === 'string' ? JSON.parse(x.reparto) : x.reparto) : null;
  const quiereDom = !soloNoDispersado || !x.dispersado_dom, quiereAmex = !soloNoDispersado || !x.dispersado_amex;
  if (rep && Array.isArray(rep.partes)) {
    // Cortes dispersados con el marcado por cuenta: cada parte lleva su propia marca (nd_dom/nd_amex). Sin marcas por parte (cortes anteriores) vale la de la fila.
    const porParte = rep.partes.some(p => p.nd_dom || p.nd_amex);
    rep.partes.forEach((p, i) => {
      const base = { clabe: p.clabe, cod: p.codigo_banco, benef: p.beneficiario, razon: p.es_resto ? x.razon : p.comercio, afil: x.afil, comercio: p.es_resto ? null : p.comercio, calculo_id: x.id, parte: i };
      const qDom = soloNoDispersado && porParte ? !!p.nd_dom : quiereDom, qAmex = soloNoDispersado && porParte ? !!p.nd_amex : quiereAmex;
      if (qDom && Math.abs(p.disp_dom) > 0.005) dom.push({ ...base, bloque: 'DOM', concepto: concDom, cant: E.round2(p.disp_dom) });
      if (qAmex && Math.abs(p.disp_amex) > 0.005) amex.push({ ...base, bloque: 'AMEX', concepto: concAmex, cant: E.round2(p.disp_amex) });
    });
    return { dom, amex };
  }
  const r = x.calc, base = { clabe: x.clabe, cod: x.codigo_banco, benef: x.beneficiario, razon: x.razon, afil: x.afil, calculo_id: x.id, parte: null };
  if (quiereDom && Math.abs(r.disp_dom) > 0.005) dom.push({ ...base, bloque: 'DOM', concepto: concDom, cant: E.round2(r.disp_dom) });
  if (quiereAmex && Math.abs(r.disp_amex) > 0.005) amex.push({ ...base, bloque: 'AMEX', concepto: concAmex, cant: E.round2(r.disp_amex) });
  return { dom, amex };
}

app.get('/api/cortes/:id/layout.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const c = (await db.query('select *, fecha_liq_iso::text as fli from cortes where id_corte=$1', [parseInt(req.params.id, 10)])).rows[0];
  if (!c) return res.status(404).json({ error: 'no_existe' });
  if (c.estado === 'Rechazado') return res.status(409).json({ error: 'corte_rechazado', mensaje: 'Corte rechazado: no se genera layout de dispersión. Usa el corte nuevo.' });
  const cal = (await db.query('select * from calculos where corte_id=$1', [c.id_corte])).rows
    .map(x => ({ ...x, calc: typeof x.calc === 'string' ? JSON.parse(x.calc) : x.calc }));
  // Órdenes de dispersión SEPARADAS: primero doméstico (nacional/INT), luego AMEX (aparte).
  // AMEX usa concepto DISPERSION <ult3>CPPXAMEX00<id_grupo>.
  const dom = [], amex = [];
  for (const x of cal) { const o = ordenesDeFila(x); dom.push(...o.dom); amex.push(...o.amex); }
  const orders = [...dom, ...amex];
  const bloq = orders.filter(o => !o.clabe || !o.cod);
  if (bloq.length) return res.status(409).json({ error: 'bloqueado', detalle: bloq.map(o => ({ razon: o.razon, afil: o.afil, importe: o.cant, falta: !o.clabe ? 'CLABE' : 'codigo_banco' })) });
  // Referencia numérica: "1" + DDMMYY del día en que se genera (zona Mexico_City). Ej: 05/08/26 -> 1050826
  const pz = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: '2-digit', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const gp = t => (pz.find(p => p.type === t) || {}).value || '';
  const referencia = Number(`1${gp('day')}${gp('month')}${gp('year')}`);
  // Layout SPEI plano — sin banda POLIPAY, sin colores. Solo encabezado + filas.
  // Formato exacto que espera el dispersor bancario.
  const headL = [
    'Concepto',
    'Cuenta clabe del beneficiario',
    'Código del banco del beneficiario',
    'Nombre del beneficiario',
    'RFC o CURP del beneficiario',
    'Cantidad',
    'Referencia numérica',
    'Fecha de pago (Opcional, solo para transacciones futuras) Formato YYYY-mm-dd HH:mm',
  ];
  const rowsL = orders.map(o => [o.concepto, String(o.clabe || ''), Number(o.cod) || o.cod, o.razon, '', o.cant, referencia, '']);
  const buf = X.buildXLSX([{
    name: 'LAYOUT',
    aoa: [headL, ...rowsL],
    cols: [{ wch: 26 }, { wch: 24 }, { wch: 20 }, { wch: 32 }, { wch: 22 }, { wch: 16 }, { wch: 20 }, { wch: 40 }],
  }]);
  await bit(req, 'layout', `exportó layout corte #${c.id_corte} (${orders.length} órdenes: ${dom.length} dom + ${amex.length} AMEX)`);
  enviarXLSX(res, `layout_spei_corte_${c.id_corte}_${c.fli}.xlsx`, buf);
});

// Encabezado + anchos compartidos por los layouts SPEI derivados (no
// dispersado / pendientes) — mismo formato que el layout principal.
const HEAD_LAYOUT = ['Concepto', 'Cuenta clabe del beneficiario', 'Código del banco del beneficiario', 'Nombre del beneficiario', 'RFC o CURP del beneficiario', 'Cantidad', 'Referencia numérica', 'Fecha de pago (Opcional, solo para transacciones futuras) Formato YYYY-mm-dd HH:mm'];
const COLS_LAYOUT = [{ wch: 26 }, { wch: 24 }, { wch: 20 }, { wch: 32 }, { wch: 22 }, { wch: 16 }, { wch: 20 }, { wch: 40 }];
function referenciaHoy() {
  const pz = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: '2-digit', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const gp = t => (pz.find(p => p.type === t) || {}).value || '';
  return Number(`1${gp('day')}${gp('month')}${gp('year')}`);
}

// Faltantes de ESTE corte: bloques marcados dispersado_dom/amex=false, más
// las pendientes de OTROS cortes anteriores que siguen sin pagarse para las
// afiliaciones que participan aquí (candidatas al layout de recuperación).
app.get('/api/cortes/:id/faltantes', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const idCorte = parseInt(req.params.id, 10);
  const c = (await db.query('select id_corte from cortes where id_corte=$1', [idCorte])).rows[0];
  if (!c) return res.status(404).json({ error: 'no_existe' });
  const cal = (await db.query('select * from calculos where corte_id=$1', [idCorte])).rows
    .map(x => ({ ...x, calc: typeof x.calc === 'string' ? JSON.parse(x.calc) : x.calc }));
  const propios = [];
  for (const x of cal) {
    if (!x.dispersado_dom && Math.abs(x.calc.disp_dom) > 0.005) propios.push({ calculo_id: x.id, afil: x.afil, razon: x.razon, bloque: 'DOM', monto: E.round2(x.calc.disp_dom), motivo: x.motivo_no_dispersado });
    if (!x.dispersado_amex && Math.abs(x.calc.disp_amex) > 0.005) propios.push({ calculo_id: x.id, afil: x.afil, razon: x.razon, bloque: 'AMEX', monto: E.round2(x.calc.disp_amex), motivo: x.motivo_no_dispersado });
  }
  const afiliaciones = [...new Set(cal.map(x => x.afil))];
  const pendientesAnteriores = (await DP.pendientesDeAfiliaciones(db, afiliaciones)).filter(p => p.origen_corte_id !== idCorte);
  // `dividible`: pendiente guardado por el total del grupo cuyo corte de origen pagó por cuenta (reparto por comercio) → se puede dividir por cuenta.
  for (const p of pendientesAnteriores) p.dividible = !!(await partesParaDividir(p));
  res.json({ propios, pendientes_anteriores: pendientesAnteriores });
});

// Partes (por cuenta) en que se divide un pendiente registrado por el total del grupo, o null si no aplica: ya es de un comercio, no tiene
// corte de origen con reparto, o las partes no suman el pendiente (p. ej. hubo una retención): en ese caso no se adivina.
async function partesParaDividir(p) {
  if (p.comercio || !p.origen_calculo_id) return null;
  const f = (await db.query('select reparto from calculos where id=$1', [p.origen_calculo_id])).rows[0];
  const rep = f && f.reparto ? (typeof f.reparto === 'string' ? JSON.parse(f.reparto) : f.reparto) : null;
  if (!rep || !Array.isArray(rep.partes)) return null;
  const campo = p.bloque === 'AMEX' ? 'disp_amex' : 'disp_dom';
  const partes = rep.partes.filter(x => x[campo] > 0.005);
  if (partes.length < 2 || !partes.some(x => !x.es_resto)) return null;
  if (Math.abs(partes.reduce((s, x) => s + E.round2(x[campo]), 0) - Number(p.monto)) > 0.02) return null;
  return partes.map(x => ({ comercio: x.es_resto ? null : x.comercio, monto: E.round2(x[campo]) }));
}
// Divide por cuenta pendientes guardados por el total del grupo: cada uno se cancela (queda en el historial) y se crean sus partes, una por
// comercio, a nombre de su cuenta. No toca lo ya recuperado.
app.post('/api/dispersiones-pendientes/dividir', auth, requiereRol('admin', 'bancos'), async (req, res) => {
  if (!dbReady(res)) return;
  const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.map(x => parseInt(x, 10)).filter(Number.isFinite) : [];
  if (!ids.length) return res.status(400).json({ error: 'ids' });
  const rows = (await db.query("select * from dispersiones_pendientes where id = any($1::int[]) and estatus='Pendiente'", [ids])).rows.map(r => ({ ...r, monto: Number(r.monto) }));
  const plan = [];
  for (const p of rows) { const partes = await partesParaDividir(p); if (partes) plan.push({ p, partes }); }
  if (!plan.length) return res.status(409).json({ error: 'nada_que_dividir', mensaje: 'Esos pendientes no se pueden dividir por cuenta (ya están por comercio o no coinciden con el reparto).' });
  let creados = 0;
  for (const { p, partes } of plan) {
    for (const x of partes) {
      await db.query(
        `insert into dispersiones_pendientes(origen_corte_id, origen_calculo_id, numero_afiliacion, grupo_cliente, id_grupo, bloque, monto, motivo, creado_por, creado_at, comercio)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [p.origen_corte_id, p.origen_calculo_id, p.numero_afiliacion, p.grupo_cliente, p.id_grupo, p.bloque, x.monto, p.motivo, p.creado_por, p.creado_at, x.comercio]);
      creados++;
    }
    await db.query("update dispersiones_pendientes set estatus='Cancelado', motivo=coalesce(motivo||' · ','')||'Dividido por cuenta de comercio' where id=$1 and estatus='Pendiente'", [p.id]);
  }
  await bit(req, 'dispersion_pendiente_dividir', `dividió ${plan.length} pendiente(s) por cuenta de comercio (${creados} nuevos): ${plan.map(x => '#' + x.p.id).join(', ')}`);
  res.json({ ok: true, divididos: plan.length, creados });
});

// Layout de REGISTRO/AUDITORÍA de lo que se marcó NO dispersado en este
// corte. NO se sube al banco — el pago real sale en el layout de
// "pendientes" del siguiente corte con actividad para esa afiliación.
app.get('/api/cortes/:id/layout-no-dispersado.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const c = (await db.query('select *, fecha_liq_iso::text as fli from cortes where id_corte=$1', [parseInt(req.params.id, 10)])).rows[0];
  if (!c) return res.status(404).json({ error: 'no_existe' });
  const cal = (await db.query('select * from calculos where corte_id=$1', [c.id_corte])).rows
    .map(x => ({ ...x, calc: typeof x.calc === 'string' ? JSON.parse(x.calc) : x.calc }));
  const orders = [];
  for (const x of cal) { const o = ordenesDeFila(x, { prefijo: 'NO DISPERSADO: ', soloNoDispersado: true }); orders.push(...o.dom, ...o.amex); }
  const referencia = referenciaHoy();
  const rowsL = orders.map(o => [o.concepto, String(o.clabe || ''), Number(o.cod) || o.cod, o.razon, '', o.cant, referencia, '']);
  const buf = X.buildXLSX([{
    name: 'REGISTRO NO DISPERSADO',
    aoa: [['⚠ REGISTRO DE AUDITORÍA — NO REENVIAR AL BANCO. El pago real se recupera en el layout de "pendientes" del próximo corte con actividad de cada afiliación.'], [], HEAD_LAYOUT, ...rowsL],
    cols: COLS_LAYOUT,
    merges: [{ s: { r: 0, c: 0 }, e: { r: 0, c: 7 } }],
  }]);
  await bit(req, 'layout_no_dispersado', `exportó registro de no dispersado corte #${c.id_corte} (${orders.length} bloques)`);
  enviarXLSX(res, `layout_NO_DISPERSADO_corte_${c.id_corte}_${c.fli}.xlsx`, buf);
});

// Reporte de cliente con SOLO los grupos/afiliaciones que quedaron con algún
// bloque marcado no dispersado — para comunicar al cliente qué falta.
app.get('/api/cortes/:id/reporte-no-dispersado.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const c = (await db.query('select *, fecha_liq_iso::text as fli from cortes where id_corte=$1', [parseInt(req.params.id, 10)])).rows[0];
  if (!c) return res.status(404).json({ error: 'no_existe' });
  const cal = (await db.query('select * from calculos where corte_id=$1', [c.id_corte])).rows
    .map(x => ({ ...x, calc: typeof x.calc === 'string' ? JSON.parse(x.calc) : x.calc }))
    .filter(x => !x.dispersado_dom || !x.dispersado_amex);
  if (!cal.length) return res.status(404).json({ error: 'sin_faltantes', mensaje: 'Este corte no tiene bloques marcados como no dispersados.' });
  await bit(req, 'reporte_no_dispersado', `exportó reporte de faltantes corte #${c.id_corte} (${cal.length} filas)`);
  const buf = await buildReporteXLSX(c, cal);
  enviarXLSX(res, `reporte_FALTANTE_corte_${c.id_corte}_${c.fli}.xlsx`, buf);
});

// Cancela manualmente un pendiente de dispersión (ej. comercio dado de baja).
app.delete('/api/dispersiones-pendientes/:id', auth, requiereRol('admin', 'bancos'), async (req, res) => {
  if (!dbReady(res)) return;
  const ok = await DP.cancelar(db, parseInt(req.params.id, 10), (req.body || {}).motivo);
  if (!ok) return res.status(404).json({ error: 'no_existe_o_ya_resuelto' });
  await bit(req, 'dispersion_pendiente_cancelar', `canceló pendiente #${req.params.id}`);
  res.json({ ok: true });
});

// Layout SEPARADO de recuperación: pendientes de cortes ANTERIORES que
// siguen sin pagarse, para las afiliaciones con actividad en ESTE corte.
// Se sube al banco como un lote propio, distinto del layout normal del día
// (así queda claro que es un pago de recuperación, no la dispersión ordinaria).
// Construye el layout SEPARADO de recuperación para un corte: pendientes de
// cortes ANTERIORES (Pendiente) para las afiliaciones con actividad en este
// corte. Reusado por el endpoint de descarga y por el adjunto del correo.
// Devuelve null si no hay pendientes o bloqueado:true si falta CLABE/banco.
// Órdenes de recuperación de un corte → { orders } (vacío si no hay) o { bloqueado, detalle } si falta CLABE/banco.
// opts.soloAplicadas: solo lo recuperado en ese corte (histórico de cortes ya dispersados).
async function ordenesRecuperacion(idCorte, opts) {
  const cal = (await db.query('select * from calculos where corte_id=$1', [idCorte])).rows;
  const afiliaciones = [...new Set(cal.map(x => x.afil))];
  const pendientes = await DP.pendientesORecuperadasEnCorte(db, afiliaciones, idCorte, opts);
  if (!pendientes.length) return { orders: [] };
  // La cuenta de liquidación (CLABE/banco/beneficiario) depende del par
  // (id_grupo, numero_afiliacion), NO solo de la afiliación: un mismo
  // numero_afiliacion puede estar compartido por varios grupos (comercios),
  // cada uno con su propia cuenta — buscar solo por afiliación en `cal`
  // (como se hacía antes) podía devolver la cuenta de OTRO grupo que
  // comparte esa misma afiliación y también tuvo actividad en este corte.
  const [cuentas, bancos] = [await getCuentas(), await getBancos()];
  const bancoCod = nombre => { const b = bancos.find(x => nrm(x.nombre) === nrm(nombre)); return b ? b.codigo_spei : null; };
  const cuentasGenerales = cuentas.filter(c => !c.comercio);   // las cuentas de comercio no son la cuenta general del grupo
  const cuentaDe = (idg, afil) => {
    if (idg == null) return null;
    if (afil) { const m = cuentasGenerales.find(c => String(c.id_grupo) === String(idg) && String(c.numero_afiliacion || '') === String(afil)); if (m) return m; }
    return cuentasGenerales.find(c => String(c.id_grupo) === String(idg));
  };
  // Fallback (solo para pendientes antiguas registradas sin id_grupo): el
  // comportamiento previo, ambiguo si la afiliación es compartida.
  const cuentaDeAfil = afil => cal.find(x => x.afil === afil);
  // Pendiente de un comercio con CLABE propia (reparto): se paga a ESA cuenta, la misma del layout original (con la CLABE vigente en catálogo).
  // Si ya no existe la cuenta del comercio NO se manda a la general: queda bloqueado para corregirlo.
  const cuentaComercio = (idg, nombre) => cuentas.find(c => c.comercio && String(c.id_grupo) === String(idg) && RC.norm(c.comercio) === RC.norm(nombre));
  const orders = pendientes.map(p => {
    if (p.comercio) {
      const cc = cuentaComercio(p.id_grupo, p.comercio);
      const idg = p.id_grupo || '';
      const concepto = p.bloque === 'AMEX' ? `DISPERSION ${E.ult3(p.numero_afiliacion)}CPPXAMEX00${idg}` : E.concepto(p.numero_afiliacion, idg);
      const cod = cc ? (cc.codigo_banco || bancoCod(cc.banco)) : null;
      return { concepto, clabe: cc ? cc.clabe : null, cod, benef: p.comercio, cant: p.monto, razon: p.comercio, razon_grupo: DP.razonDePendiente(p, cal) || p.grupo_cliente || '', afil: p.numero_afiliacion, id: p.id, origen: p.origen_corte_id, comercio: p.comercio };
    }
    const cuenta = cuentaDe(p.id_grupo, p.numero_afiliacion);
    const legacy = cuenta ? null : (cuentaDeAfil(p.numero_afiliacion) || {});
    const idGrupo = p.id_grupo || (legacy && legacy.id_grupo) || '';
    const concepto = p.bloque === 'AMEX'
      ? `DISPERSION ${E.ult3(p.numero_afiliacion)}CPPXAMEX00${idGrupo}`
      : (idGrupo ? E.concepto(p.numero_afiliacion, idGrupo) : ((legacy && legacy.concepto) || ''));
    const clabe = cuenta ? cuenta.clabe : (legacy && legacy.clabe);
    const cod = cuenta ? (cuenta.codigo_banco || bancoCod(cuenta.banco)) : (legacy && legacy.codigo_banco);
    const benef = cuenta ? (cuenta.razon_social_beneficiario || cuenta.nombre_comercial) : (legacy && legacy.beneficiario);
    const razon = p.grupo_cliente || benef || (legacy && legacy.razon) || '';
    return { concepto, clabe, cod, benef, cant: p.monto, razon, razon_grupo: DP.razonDePendiente(p, cal) || razon, afil: p.numero_afiliacion, id: p.id, origen: p.origen_corte_id };
  });
  const bloqueadas = orders.filter(o => !o.clabe || !o.cod);
  if (bloqueadas.length) return { bloqueado: true, detalle: bloqueadas.map(o => ({ razon: o.razon, afil: o.afil, importe: o.cant, falta: !o.clabe ? 'CLABE' : 'codigo_banco' })) };
  return { orders };
}
async function construirLayoutPendientes(idCorte) {
  const r = await ordenesRecuperacion(idCorte);
  if (r.bloqueado) return r;
  if (!r.orders.length) return null;
  const orders = r.orders;
  const referencia = referenciaHoy();
  const rowsL = orders.map(o => [o.concepto, String(o.clabe || ''), Number(o.cod) || o.cod, o.razon, '', o.cant, referencia, '']);
  const buf = X.buildXLSX([{
    name: 'RECUPERACION',
    aoa: [HEAD_LAYOUT, ...rowsL],
    cols: COLS_LAYOUT,
  }]);
  return { buf, count: orders.length };
}

app.get('/api/cortes/:id/layout-pendientes.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const idCorte = parseInt(req.params.id, 10);
  const c = (await db.query('select *, fecha_liq_iso::text as fli from cortes where id_corte=$1', [idCorte])).rows[0];
  if (!c) return res.status(404).json({ error: 'no_existe' });
  if (c.estado === 'Rechazado') return res.status(409).json({ error: 'corte_rechazado', mensaje: 'Corte rechazado: no se genera layout de dispersión. Usa el corte nuevo.' });
  const resultado = await construirLayoutPendientes(idCorte);
  if (!resultado) return res.status(404).json({ error: 'sin_pendientes', mensaje: 'No hay montos pendientes de cortes anteriores para las afiliaciones de este corte.' });
  if (resultado.bloqueado) return res.status(409).json({ error: 'bloqueado', detalle: resultado.detalle });
  await bit(req, 'layout_pendientes', `exportó layout de recuperación corte #${c.id_corte} (${resultado.count} órdenes)`);
  enviarXLSX(res, `layout_RECUPERACION_corte_${c.id_corte}_${c.fli}.xlsx`, resultado.buf);
});

// «Corte» de la sobre tasa por financiamiento de TPV de UN corte: lo cobrado por convenio, lo acumulado y lo que falta (el mismo libro que se adjunta al correo).
app.get('/api/cortes/:id/sobretasa.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const c = (await db.query('select *, fecha_liq_iso::text as fli from cortes where id_corte=$1', [parseInt(req.params.id, 10)])).rows[0];
  if (!c) return res.status(404).json({ error: 'no_existe' });
  const buf = await reporteSobretasaCorte(c);
  if (!buf) return res.status(404).json({ error: 'sin_sobretasa', mensaje: 'Este corte no cobró sobre tasa de financiamiento de TPV.' });
  await bit(req, 'reporte', `exportó corte de sobre tasa TPV, corte #${c.id_corte}`, { resource_type: 'corte', resource_id: c.id_corte });
  enviarXLSX(res, `sobretasa_tpv_corte_${c.id_corte}_${c.fli}.xlsx`, buf);
});
app.get('/api/cortes/:id/reporte.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const c = (await db.query('select *, fecha_liq_iso::text as fli from cortes where id_corte=$1', [parseInt(req.params.id, 10)])).rows[0];
  if (!c) return res.status(404).json({ error: 'no_existe' });
  const cal = (await db.query('select * from calculos where corte_id=$1', [c.id_corte])).rows.map(x => ({ ...x, calc: typeof x.calc === 'string' ? JSON.parse(x.calc) : x.calc }));
  await bit(req, 'reporte', `exportó reporte corte #${c.id_corte}`);
  const buf = await buildReporteXLSX(c, cal);
  enviarXLSX(res, `reporte_cliente_corte_${c.id_corte}_${c.fli}.xlsx`, buf);
});

// Detalle transaccional: una pestaña por grupo cliente listando cada transacción
// que compone el corte, con Monto · Comisión pactada · IVA · Monto a dispersar.
app.get('/api/cortes/:id/detalle-transaccional.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const c = (await db.query('select *, fecha_liq_iso::text as fli from cortes where id_corte=$1', [parseInt(req.params.id, 10)])).rows[0];
  if (!c) return res.status(404).json({ error: 'no_existe' });
  const cal = (await db.query('select * from calculos where corte_id=$1 order by razon, afil', [c.id_corte])).rows
    .map(x => ({ ...x, calc: typeof x.calc === 'string' ? JSON.parse(x.calc) : x.calc }));
  const txs = (await db.query(
    "select fecha,hora,cliente,comercio,numero_afiliacion as afil,producto,monto,folio,referencia,autorizacion,terminal,creado_at from transacciones where fecha_liq=$1 and upper(estatus)='APROBADO' order by fecha,hora,id",
    [c.fli]
  )).rows;
  const [params, grupos, afilGrupo, costos, cuentas] = [await getParams(), await getGrupos(), await getAfilGrupo(), await getCostos(), await getCuentas()];
  await bit(req, 'reporte', `exportó detalle transaccional corte #${c.id_corte}`);
  const buf = await buildDetalleTransaccionalXLSX(c, cal, txs, { params, grupos, afilGrupo, costos, cuentas });
  enviarXLSX(res, `detalle_transaccional_corte_${c.id_corte}_${c.fli}.xlsx`, buf);
});

// Construye el .xlsx con "Resumen" + una hoja por grupo cliente (agrupado por
// cliente/afiliación tal como lo agrupa el motor). Muestra sólo la información
// que un cliente debe ver: monto, comisión pactada, IVA y monto a dispersar.
const DETALLE_MAX_TX = 50000;   // tope de transacciones por descarga de detalle (se leen a memoria; el libro sale por flujo)
// Tasas pactadas de HOY por grupo/afiliación/producto. En el detalle transaccional solo sirven de peso para repartir lo que el corte guardó entre comercios.
function ayudaDetalleTx(cat) {
  const { params, grupos, afilGrupo, cuentas } = cat;
  const IVA = Number(params.iva) || 0.16;
  const grupoPorNombre = nombre => grupos.find(g => nrm(g.nombre_cliente) === nrm(nombre));
  const tasasDe = (idg, afil) => afilGrupo.find(a => String(a.id_grupo) === String(idg) && String(a.numero_afiliacion) === String(afil));
  // Comercios con tasas propias de cada grupo+afiliación (se calculan una vez por fila del corte).
  const propiasCache = new Map();
  const propiasDe = (idg, afil) => { const k = idg + '||' + afil; if (!propiasCache.has(k)) propiasCache.set(k, cuentas ? TC.comerciosDeFila(RC.cuentasDeFila(cuentas, idg, afil)) : []); return propiasCache.get(k); };
  const tasaPACPorProducto = (idg, afil, producto, comercio) => {
    const t = idg ? tasasDe(idg, afil) : null; if (!t) return 0;
    const k = E.prodKey(producto);
    const propia = comercio && idg && ['tdd', 'tdc', 'amex', 'int'].includes(k) ? TC.tasaDeProducto(propiasDe(idg, afil), comercio, k) : null;
    if (propia !== null) return propia;                                                      // tasa propia del comercio (si la definieron para este producto)
    if (k === 'tdd') return Number(t.tasa_pac_tdd) || 0;
    if (k === 'tdc') return Number(t.tasa_pac_tdc) || 0;
    if (k === 'amex') return Number(t.tasa_pac_amex) || 0;
    if (k === 'int') return Number(t.tasa_pac_int) || 0;
    return 0;
  };
  // Costo por transacción (MXN, sin IVA) de una trx: el propio del comercio si lo definieron; si no, el de la afiliación del grupo. Igual que en el motor.
  const cuotaPorTrx = (idg, afil, comercio) => {
    const t = idg ? tasasDe(idg, afil) : null; if (!t) return 0;
    const c = comercio && idg ? propiasDe(idg, afil).find(x => E.normComercio(x.comercio) === E.normComercio(comercio)) : null;
    const v = c && c.tasas.costo_x_trx !== undefined ? c.tasas.costo_x_trx : t.costo_x_trx;
    return Number(v) || 0;
  };
  return { IVA, grupoPorNombre, tasaPACPorProducto, cuotaPorTrx };
}
// Sobre tasa TPV (financiamiento) de cada transacción: reparte lo que la fila pagó entre sus transacciones; el redondeo es acumulado, así la suma de las
// transacciones da exactamente lo cobrado. Devuelve null si la fila no pagó sobre tasa; si no, una función a la que se pasa cada transacción EN ORDEN (sin IVA).
function sobretasaPorTrx(cc) {
  const a = cc.ajustes ? (typeof cc.ajustes === 'string' ? JSON.parse(cc.ajustes) : cc.ajustes) : null;
  const asig = a && a.sobretasas; if (!asig || !asig.length) return null;
  let raw = 0, out = 0;
  return t => { raw += SB.deTransaccion(asig, t); const objetivo = E.round2(raw), v = E.round2(objetivo - out); out = objetivo; return v; };
}
// Ventas de una fila del corte con SU parte de lo que el corte guardó (lib/detalle-corte.js): el detalle no se vuelve a calcular.
// Las tasas de hoy (`ayuda`) solo pesan el reparto cuando hay comercios con tasas distintas; los totales son los guardados.
function filaDetalle(cc, ventas, corteCreado, ayuda) {
  const v = DC.ventasDelCorte(cc.calc, ventas, corteCreado, E.prodKey);
  const lineas = DC.lineasDeFila(cc.calc, v.txs, {
    prodKey: E.prodKey, ok: v.ok, sob: sobretasaPorTrx(cc),
    tasa: t => ayuda.tasaPACPorProducto(cc.id_grupo, cc.afil, t.producto, t.comercio),
    cuota: t => ayuda.cuotaPorTrx(cc.id_grupo, cc.afil, t.comercio),
  });
  const T = DC.totalesGuardados(cc.calc);
  const aviso = v.ok ? '' : `Las ventas cargadas hoy (${v.txs.length}) no son las que entraron al corte (${T.n})`;
  return { lineas, T, aviso };
}
// Columnas de importes del detalle. Cuota, sobre tasa, banca, retenciones y la observación solo salen donde aplican.
const colImporte = (header, width) => ({ header, width, numFmt: 'mxn' });
const colsImportes = (hay, ancho) => [colImporte('Comisión pactada', ancho), ...(hay.cuota ? [colImporte('Cuota por trx', ancho - 2)] : []), ...(hay.sob ? [colImporte('Sobre tasa TPV', ancho - 1)] : []), ...(hay.banca ? [colImporte('Banca', ancho - 2)] : []), colImporte('IVA', ancho - 4)];
const valImportes = (hay, x) => [x.comision, ...(hay.cuota ? [x.cuota] : []), ...(hay.sob ? [x.sobretasa] : []), ...(hay.banca ? [x.banca] : []), x.iva];
const colNeto = hay => colImporte(hay.ret ? 'Neto antes de retenciones' : 'Monto a dispersar', hay.ret ? 24 : 18);
const queHay = totales => ({ cuota: totales.some(T => T.cuota), sob: totales.some(T => T.sobretasa), banca: totales.some(T => T.banca), ret: totales.some(T => T.retenciones) });
const sumaDe = (filas, k) => E.round2(filas.reduce((s, x) => s + (Number(x[k]) || 0), 0));
// Columnas y valores del RESUMEN: lo guardado en el corte; «Monto a dispersar» es lo mismo que paga el layout.
const colsResumen = (hay, conAviso) => [
  { header: 'Transacciones', width: 14, align: 'right' }, colImporte('Monto operado', 18), ...colsImportes(hay, 18),
  ...(hay.ret ? [colImporte('Retenciones', 16)] : []), colImporte('Monto a dispersar', 18), ...(conAviso ? [{ header: 'Observación', width: 62, align: 'left' }] : []),
];
const valResumen = (hay, conAviso, T, aviso) => [T.n, T.monto, ...valImportes(hay, T), ...(hay.ret ? [T.retenciones] : []), T.dispersion, ...(conAviso ? [aviso] : [])];
const totalResumen = (hay, conAviso, ts) => valResumen(hay, conAviso, Object.fromEntries(['n', 'monto', 'comision', 'cuota', 'sobretasa', 'banca', 'iva', 'retenciones', 'dispersion'].map(k => [k, sumaDe(ts, k)])), '');

async function buildDetalleTransaccionalXLSX(corte, calculos, txs, cat) {
  const ayuda = ayudaDetalleTx(cat);
  // Agrupar tx por (cliente, afil) — la misma llave con la que computeCorte() armó cada fila
  const grupTx = new Map();
  for (const t of txs) {
    const k = `${t.cliente}||${t.afil}`;
    if (!grupTx.has(k)) grupTx.set(k, []);
    grupTx.get(k).push(t);
  }
  const usadoName = new Set();
  const uniqueSheetName = (base) => {
    let n = String(base || 'Grupo').replace(/[\\/?*[\]:]/g, ' ').slice(0, 31) || 'Grupo';
    let s = n, i = 2;
    while (usadoName.has(s.toLowerCase())) { const suf = ` (${i++})`; s = (n.slice(0, 31 - suf.length) + suf); }
    usadoName.add(s.toLowerCase()); return s;
  };
  const meta = X.metaCorte(corte);
  const metaComun = `Corte ${corte.id_corte}   ·   ${meta.fechaLarga}   ·   Generado ${meta.hoy}`;
  const footer = `Polipay POS Settlement · Generado ${meta.hoy} por ${corte.creado_por || '—'}   ·   Todas las cifras en MXN`;
  // Cuota, sobre tasa y banca (sin IVA) solo aparecen donde el corte las cobró; su IVA entra en la columna IVA.
  // Monto − comisión − cuota − sobre tasa − banca − IVA = neto de la venta; las retenciones se restan en el Resumen.
  const colsGrupoDe = hay => [
    { header: 'Fecha', width: 12, align: 'center' },
    { header: 'Hora', width: 10, align: 'center' },
    { header: 'Grupo cliente', width: 24, align: 'left' },
    { header: 'Afiliación', width: 14, align: 'left' },
    { header: 'Producto', width: 12, align: 'center' },
    { header: 'Referencia', width: 18, align: 'left' },
    { header: 'Autorización', width: 14, align: 'center' },
    { header: 'Comercio', width: 26, align: 'left' },
    colImporte('Monto', 14), ...colsImportes(hay, 16), colNeto(hay),
  ];
  const resumen = [];
  const hojasGrupo = [];
  for (const cc of calculos) {
    const nombreGrupo = cc.razon || cc.cliente || 'Sin grupo';
    const { lineas, T, aviso } = filaDetalle(cc, grupTx.get(`${cc.cliente}||${cc.afil}`) || [], corte.creado_at, ayuda);
    const hay = queHay([T]);
    // Cada afiliación en su propia pestaña. Nombre: "<Grupo> <Afil>"
    // (uniqueSheetName trunca a 31 chars por Excel y desambigua duplicados).
    hojasGrupo.push({
      name: uniqueSheetName(nombreGrupo + ' ' + cc.afil),
      columns: colsGrupoDe(hay),
      rows: lineas.map(l => [l.t.fecha || '', l.t.hora || '', nombreGrupo, l.t.afil || '', l.t.producto || '', l.t.referencia || '', l.t.autorizacion || '', l.t.comercio || '', l.monto, ...valImportes(hay, l), l.neto]),
      total: ['', '', '', '', '', '', '', 'TOTAL', sumaDe(lineas, 'monto'), ...valImportes(hay, Object.fromEntries(['comision', 'cuota', 'sobretasa', 'banca', 'iva'].map(k => [k, sumaDe(lineas, k)]))), sumaDe(lineas, 'neto')],
    });
    resumen.push({ nombreGrupo, afil: cc.afil, T, aviso });
  }
  const hay = queHay(resumen.map(r => r.T)), conAviso = resumen.some(r => r.aviso);
  // Detalle bancario — mismas órdenes SPEI que el layout, filtradas al grupo.
  // DOM: concepto por afiliación + monto disp_dom. AMEX: concepto CPPXAMEX + disp_amex.
  const bancoCols = [
    { header: 'Concepto', width: 30, align: 'left' },
    { header: 'Cuenta CLABE del beneficiario', width: 24, align: 'left' },
    { header: 'Código del banco', width: 16, align: 'center' },
    { header: 'Nombre del beneficiario', width: 32, align: 'left' },
    { header: 'RFC o CURP', width: 20, align: 'left' },
    { header: 'Cantidad', width: 16, numFmt: 'mxn' },
    { header: 'Referencia', width: 16, align: 'center' },
    { header: 'Fecha de pago', width: 18, align: 'center' },
  ];
  const bancoRows = [];
  const pz = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: '2-digit', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const gp = t => (pz.find(p => p.type === t) || {}).value || '';
  const refNum = Number(`1${gp('day')}${gp('month')}${gp('year')}`);
  let totBanco = 0;
  for (const cc of calculos) {
    const { dom, amex } = ordenesDeFila(cc);      // con reparto por comercio salen las mismas cuentas e importes que en el layout
    for (const o of [...dom, ...amex]) {
      bancoRows.push([o.concepto || `DISPERSION ${E.ult3(cc.afil)}CPPX00${cc.id_grupo || ''}`, String(o.clabe || '—'), Number(o.cod) || (o.cod || '—'), o.razon || '—', '', o.cant, refNum, '']);
      totBanco += o.cant;
    }
  }
  const hojaBanco = {
    name: 'Detalle bancario',
    columns: bancoCols,
    rows: bancoRows,
    total: ['', '', '', '', 'TOTAL', E.round2(totBanco), '', ''],
  };
  return X.buildPolipayXLSX({
    title: 'Detalle de corte de liquidación · por grupo y transacción',
    meta: metaComun,
    footer,
    sheets: [
      { name: 'Resumen', columns: [{ header: 'Grupo cliente', width: 30, align: 'left' }, { header: 'Afiliación', width: 14, align: 'left' }, ...colsResumen(hay, conAviso)],
        rows: resumen.map(r => [r.nombreGrupo, r.afil, ...valResumen(hay, conAviso, r.T, r.aviso)]),
        total: ['TOTAL', '', ...totalResumen(hay, conAviso, resumen.map(r => r.T))] },
      ...hojasGrupo,
      hojaBanco,
    ],
  });
}

// Detalle transaccional HISTÓRICO: varios cortes en un solo libro. "Resumen" por corte, grupo y afiliación,
// y "Detalle" con cada transacción (columnas Corte y Fecha liq. al inicio). Misma cuenta que el detalle de un corte.
async function buildDetalleTransaccionalHistoricoXLSX({ cortes, cal, txs, cat, cliente, desde, hasta, creado_por }) {
  const ayuda = ayudaDetalleTx(cat);
  const txPor = new Map();   // fecha de liquidación + cliente + afiliación -> transacciones
  for (const t of txs) {
    const k = `${t.fl}||${t.cliente}||${t.afil}`;
    if (!txPor.has(k)) txPor.set(k, []);
    txPor.get(k).push(t);
  }
  const creadoDe = new Map(cortes.map(c => [c.id_corte, c.creado_at]));
  const nombreDe = cc => cc.razon || cc.cliente || 'Sin grupo';
  const detalleDe = cc => filaDetalle(cc, txPor.get(`${cc._fli}||${cc.cliente}||${cc.afil}`) || [], creadoDe.get(cc._corte), ayuda);
  // Primera pasada: el resumen y los totales. El detalle no se guarda: se vuelve a recorrer al escribir (el libro sale por flujo).
  const resumen = [], sumas = { monto: 0, comision: 0, cuota: 0, sobretasa: 0, banca: 0, iva: 0, neto: 0 };
  for (const cc of cal) {
    const { lineas, T, aviso } = detalleDe(cc);
    for (const l of lineas) for (const k of Object.keys(sumas)) sumas[k] += l[k];
    resumen.push({ base: [`#${cc._corte}`, cc._fli, nombreDe(cc), cc.afil], T, aviso });
  }
  for (const k of Object.keys(sumas)) sumas[k] = E.round2(sumas[k]);
  const hay = queHay(resumen.map(r => r.T)), conAviso = resumen.some(r => r.aviso);
  const filasTx = function* () {
    for (const cc of cal) {
      const nombreGrupo = nombreDe(cc);
      for (const l of detalleDe(cc).lineas) yield [`#${cc._corte}`, cc._fli, l.t.fecha || '', l.t.hora || '', nombreGrupo, l.t.afil || '', l.t.producto || '', l.t.referencia || '', l.t.autorizacion || '', l.t.comercio || '', l.monto, ...valImportes(hay, l), l.neto];
    }
  };
  const meta = X.metaCorte({ fli: null });
  return X.buildPolipayXLSXStream({
    title: 'Detalle transaccional · histórico de cortes' + (cliente ? ' · ' + cliente : ''),
    meta: `Cortes ${desde} a ${hasta}   ·   ${cortes.length} corte(s)   ·   Generado ${meta.hoy}`,
    footer: `Polipay POS Settlement · Generado ${meta.hoy} por ${creado_por || '—'}   ·   Todas las cifras en MXN`,
    sheets: [
      { name: 'Resumen', columns: [
        { header: 'Corte', width: 9, align: 'center' }, { header: 'Fecha liq.', width: 12, align: 'center' },
        { header: 'Grupo cliente', width: 30, align: 'left' }, { header: 'Afiliación', width: 14, align: 'left' }, ...colsResumen(hay, conAviso),
      ], rows: resumen.map(r => [...r.base, ...valResumen(hay, conAviso, r.T, r.aviso)]),
        total: ['TOTAL', '', '', '', ...totalResumen(hay, conAviso, resumen.map(r => r.T))] },
      { name: 'Detalle transaccional', columns: [
        { header: 'Corte', width: 9, align: 'center' }, { header: 'Fecha liq.', width: 12, align: 'center' },
        { header: 'Fecha', width: 12, align: 'center' }, { header: 'Hora', width: 10, align: 'center' },
        { header: 'Grupo cliente', width: 24, align: 'left' }, { header: 'Afiliación', width: 14, align: 'left' },
        { header: 'Producto', width: 12, align: 'center' }, { header: 'Referencia', width: 18, align: 'left' },
        { header: 'Autorización', width: 14, align: 'center' }, { header: 'Comercio', width: 26, align: 'left' },
        colImporte('Monto', 14), ...colsImportes(hay, 16), colNeto(hay),
      ], rows: filasTx(),
        total: ['', '', '', '', '', '', '', '', '', 'TOTAL', sumas.monto, ...valImportes(hay, sumas), sumas.neto] },
    ],
  });
}

// Reporte por cliente con el formato+estilo de PLANTILLA REPORTE.xlsx.
// Se usa exceljs (soporta estilos: fill/font/align/border/numFmt/freeze).
async function buildReporteXLSX(c, cal, opts = {}) {
  const hist = opts.historico || null;           // { desde, hasta, n }: varias filas de distintos cortes
  const sumarFilas = !!(hist || opts.cliente);  // con filtro, el total sale de las filas, no del corte
  // Fecha larga en español: "06 de agosto de 2026"
  const MESES = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
  const iso = c.fli || (c.fecha_liq_iso && String(c.fecha_liq_iso).slice(0,10));
  const [ay, am, ad] = String(iso || '').split('-');
  const fechaLarga = ay ? `${ad} de ${MESES[+am - 1]} de ${ay}` : (c.fecha_liq || '');
  const N = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' });
  const hoyStr = (function(){ const p=N.formatToParts(new Date()); const g=t=>(p.find(x=>x.type===t)||{}).value; return `${g('day')}/${g('month')}/${g('year')}`; })();

  // Débitos aplicados al grupo/afil (contracargos + retenciones por bloque).
  const aj = x => (x.ajustes ? (typeof x.ajustes === 'string' ? JSON.parse(x.ajustes) : x.ajustes) : {});
  const ccOf  = x => { const a = aj(x); return (Number(a.contracargo_solo_dom || 0) + Number(a.contracargo_solo_amex || 0)); };
  const finOf = x => { const a = aj(x); return (Number(a.financiamiento_dom || 0) + Number(a.financiamiento_amex || 0)); };
  const pre = hist ? ['Corte','Fecha liq.'] : [];
  // Sobre tasa por financiamiento de TPV (tasa pactada + sobre tasa, + IVA): la columna y la hoja con su detalle solo salen si algún grupo del reporte la pagó.
  const sobOf = x => Number(x.calc.sobretasa || 0) + Number(x.calc.iva_sobretasa || 0);
  const haySob = cal.some(x => sobOf(x) > 0.004);
  const head = [...pre, 'Grupo','Afiliación','Concepto','Monto','Débito','Crédito','American Express','Internacional','A Compensar','Banca + IVA',...(haySob ? ['Sobre tasa TPV + IVA'] : []),'Contracargos','Retenciones','A Dispersar','Diferencia'];
  const dataRows = cal.map(x => { const r = x.calc; return [
    ...(hist ? [`#${x._corte}`, x._fli] : []),
    x.razon,
    String(x.afil),
    x.concepto,
    E.round2(r.m_tdd + r.m_tdc + r.m_amex + r.m_int),
    E.round2(r.m_tdd),
    E.round2(r.m_tdc),
    E.round2(r.m_amex),
    E.round2(r.m_int),
    E.round2(r.comp_total),
    E.round2(r.banca + r.iva_banca),
    ...(haySob ? [E.round2(sobOf(x))] : []),
    E.round2(ccOf(x)),
    E.round2(finOf(x)),
    E.round2(r.disp_total),
    E.round2(r.diferencia),
  ]; });
  // Fila TOTAL
  const sumaBanca = cal.reduce((s, x) => s + (Number(x.calc.banca||0) + Number(x.calc.iva_banca||0)), 0);
  const sumaCC    = cal.reduce((s, x) => s + ccOf(x), 0);
  const sumaFin   = cal.reduce((s, x) => s + finOf(x), 0);
  const sum = f => E.round2(cal.reduce((s, x) => s + Number(f(x.calc) || 0), 0));
  const totalRow = [...pre.map(() => ''), 'TOTAL','','',
    sumarFilas ? sum(r => r.m_tdd + r.m_tdc + r.m_amex + r.m_int) : Number(c.total_monto),
    E.round2(cal.reduce((s,x)=>s+Number(x.calc.m_tdd||0),0)),
    E.round2(cal.reduce((s,x)=>s+Number(x.calc.m_tdc||0),0)),
    E.round2(cal.reduce((s,x)=>s+Number(x.calc.m_amex||0),0)),
    E.round2(cal.reduce((s,x)=>s+Number(x.calc.m_int||0),0)),
    sumarFilas ? sum(r => r.comp_total) : Number(c.total_comp),
    E.round2(sumaBanca),
    ...(haySob ? [E.round2(cal.reduce((s, x) => s + sobOf(x), 0))] : []),
    E.round2(sumaCC),
    E.round2(sumaFin),
    sumarFilas ? sum(r => r.disp_total) : Number(c.total_disp),
    '',
  ];
  const NC = head.length, TXT = pre.length + 3;          // columnas totales / columnas de texto
  const ULT = String.fromCharCode(64 + NC);               // última columna (N, o P en histórico)

  // Colores/estilos de la plantilla original
  const AZUL_MARINO = 'FF051B3B';  // fila POLIPAY
  const AZUL_HEADER = 'FF3083F4';  // banda header + subtítulo
  const GRIS_META   = 'FF667085';  // corte + fecha, pie
  const NEGRO_TXT   = 'FF1A1A1A';  // texto datos
  const BLANCO      = 'FFFFFFFF';
  const FONT_NAME   = 'Montserrat';
  const NUMFMT      = '"$"#,##0.00;[Red]("$"#,##0.00);-';

  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Polipay POS Settlement';
  const ws = wb.addWorksheet('Reporte por cliente', { views: [{ state: 'frozen', ySplit: 5 }] });

  // Anchos de columna (los de la plantilla + Contracargos + Retenciones)
  ws.columns = [
    ...(hist ? [{ width: 9 }, { width: 12 }] : []),
    { width: 24 }, { width: 13 }, { width: 24 }, { width: 15 },
    { width: 14 }, { width: 13 }, { width: 13 }, { width: 13 },
    { width: 15 }, { width: 14 }, ...(haySob ? [{ width: 16 }] : []), { width: 14 }, { width: 14 },
    { width: 15 }, { width: 13 },
  ];

  const fill = c => ({ type: 'pattern', pattern: 'solid', fgColor: { argb: c } });
  const setStyle = (row, opts) => {
    if (opts.height) row.height = opts.height;
    for (let col = 1; col <= NC; col++) {
      const cell = row.getCell(col);
      if (opts.fill) cell.fill = fill(opts.fill);
      if (opts.font) cell.font = Object.assign({ name: FONT_NAME }, opts.font);
      if (opts.align) cell.alignment = opts.align;
      if (opts.numFmt) cell.numFmt = opts.numFmt;
    }
  };

  // Fila 1: POLIPAY
  const r1 = ws.addRow(['POLIPAY']); ws.mergeCells(`A1:${ULT}1`);
  setStyle(r1, { height: 33.75, fill: AZUL_MARINO, font: { color: { argb: BLANCO }, bold: true, size: 20, name: FONT_NAME }, align: { horizontal: 'left', vertical: 'middle', indent: 1 } });

  // Fila 2: subtítulo
  const r2 = ws.addRow(['Reporte por Cliente  ·  Agregado por grupo y afiliación']); ws.mergeCells(`A2:${ULT}2`);
  setStyle(r2, { height: 21.75, fill: BLANCO, font: { color: { argb: AZUL_HEADER }, bold: true, size: 12, name: FONT_NAME }, align: { horizontal: 'left', vertical: 'middle', indent: 1 } });

  // Fila 3: corte + fecha
  const largo = iso => { const [y, m, d] = String(iso || '').split('-'); return y ? `${d} de ${MESES[+m - 1]} de ${y}` : ''; };
  const alcance = hist ? `Histórico · ${hist.n} cortes · ${largo(hist.desde)} a ${largo(hist.hasta)}` : `Corte ${c.id_corte}   |   ${fechaLarga}`;
  const r3 = ws.addRow([`${alcance}${opts.cliente ? '   |   Cliente: ' + opts.cliente : ''}   |   Generado ${hoyStr}`]); ws.mergeCells(`A3:${ULT}3`);
  setStyle(r3, { height: 15.75, fill: BLANCO, font: { color: { argb: GRIS_META }, size: 9, name: FONT_NAME }, align: { horizontal: 'left', vertical: 'middle', indent: 1 } });

  // Fila 4: separador
  const r4 = ws.addRow(['']); ws.mergeCells(`A4:${ULT}4`);
  setStyle(r4, { height: 3.75, fill: BLANCO });

  // Fila 5: encabezados
  const r5 = ws.addRow(head);
  r5.height = 30;
  for (let col = 1; col <= NC; col++) {
    const cell = r5.getCell(col);
    cell.fill = fill(AZUL_HEADER);
    cell.font = { name: FONT_NAME, color: { argb: BLANCO }, bold: true, size: 10 };
    cell.alignment = { horizontal: col <= TXT ? 'left' : 'center', vertical: 'middle', indent: col <= TXT ? 1 : 0 };
  }

  // Filas de datos
  for (const dr of dataRows) {
    const rr = ws.addRow(dr); rr.height = 18;
    for (let col = 1; col <= NC; col++) {
      const cell = rr.getCell(col);
      cell.fill = fill(BLANCO);
      cell.font = { name: FONT_NAME, color: { argb: NEGRO_TXT }, size: 10 };
      if (col <= TXT) cell.alignment = { horizontal: 'left', vertical: 'middle', indent: 1 };
      else { cell.alignment = { horizontal: 'right', vertical: 'middle' }; cell.numFmt = NUMFMT; }
    }
  }

  // Fila TOTAL
  const rt = ws.addRow(totalRow); rt.height = 22;
  for (let col = 1; col <= NC; col++) {
    const cell = rt.getCell(col);
    cell.fill = fill(BLANCO);
    cell.font = { name: FONT_NAME, color: { argb: NEGRO_TXT }, bold: true, size: 10 };
    if (col <= TXT) cell.alignment = { horizontal: 'left', vertical: 'middle', indent: 1 };
    else { cell.alignment = { horizontal: 'right', vertical: 'middle' }; cell.numFmt = NUMFMT; }
    cell.border = { top: { style: 'thin', color: { argb: 'FFE4E6E7' } } };
  }

  // Separador antes del pie
  ws.addRow(['']).height = 8;

  // Pie
  const rp = ws.addRow([`Polipay POS Settlement · Generado ${hoyStr} por ${c.creado_por || '—'}   ·   Todas las cifras en MXN`]);
  const pieRow = rp.number; ws.mergeCells(`A${pieRow}:${ULT}${pieRow}`);
  setStyle(rp, { height: 25.5, font: { color: { argb: GRIS_META }, size: 8, name: FONT_NAME }, align: { horizontal: 'left', vertical: 'top', indent: 1 } });

  // Hoja con el detalle de la sobre tasa por convenio (financiamiento de TPV): qué se cobró, cuánto falta y cuáles se liquidaron en el corte.
  if (haySob) {
    const w2 = wb.addWorksheet('Sobre tasa TPV', { views: [{ state: 'frozen', ySplit: 1 }] });
    const h2 = [...pre, 'Grupo', 'Afiliación', 'Folio', 'Comercio', 'Monto operado', 'Sobre tasa', 'Sobre tasa cobrada', 'IVA', 'Total descontado', 'Saldo por recuperar', 'Estatus'];
    w2.columns = [...(hist ? [{ width: 9 }, { width: 12 }] : []), { width: 26 }, { width: 13 }, { width: 18 }, { width: 22 }, { width: 16 }, { width: 11 }, { width: 17 }, { width: 13 }, { width: 17 }, { width: 18 }, { width: 14 }];
    const hr = w2.addRow(h2); hr.height = 26;
    h2.forEach((_, i) => { const cl = hr.getCell(i + 1); cl.fill = fill(AZUL_HEADER); cl.font = { name: FONT_NAME, color: { argb: BLANCO }, bold: true, size: 10 }; cl.alignment = { horizontal: i < TXT - 1 + 2 ? 'left' : 'center', vertical: 'middle', indent: 1 }; });
    let tS = 0, tI = 0;
    for (const x of cal) for (const a of (aj(x).sobretasas || [])) {
      tS += a.monto; tI += a.iva;
      const rw = w2.addRow([...(hist ? [`#${x._corte}`, x._fli] : []), x.razon, String(x.afil), a.folio || '', a.comercio || 'Todos', E.round2(a.base_dom + a.base_amex), a.tasa, E.round2(a.monto), E.round2(a.iva), E.round2(a.monto + a.iva), E.round2(a.saldo_despues), a.liquida ? 'Liquidada' : 'Activa']);
      rw.eachCell((cl, col) => { cl.font = { name: FONT_NAME, color: { argb: NEGRO_TXT }, size: 10 }; const num = col > pre.length + 4; if (num && col <= pre.length + 10) cl.numFmt = col === pre.length + 6 ? '0.000%' : NUMFMT; if (num) cl.alignment = { horizontal: 'right' }; });
    }
    const tr = w2.addRow([...pre.map(() => ''), 'TOTAL', '', '', '', '', '', E.round2(tS), E.round2(tI), E.round2(tS + tI), '', '']);
    tr.eachCell((cl, col) => { cl.font = { name: FONT_NAME, color: { argb: NEGRO_TXT }, bold: true, size: 10 }; if (col > pre.length + 6 && col <= pre.length + 10) cl.numFmt = NUMFMT; cl.border = { top: { style: 'thin', color: { argb: 'FFE4E6E7' } } }; });
    w2.addRow(['']).height = 8;
    w2.addRow(['La sobre tasa se descuenta además de la tasa pactada, más IVA, hasta recuperar el monto financiado de las terminales (el IVA no abona al monto).']).font = { name: FONT_NAME, color: { argb: GRIS_META }, size: 8 };
  }

  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

/* ============================================================================
   CONTABLE — Registro contable (pólizas) por rango de fecha de liquidación
   Ingresos por comisión (tasa pactada + IVA) por producto (TDD/TDC/AMEX/INT),
   dispersión, e ingreso por banca (Telematic) + IVA. Por FECHA + AFILIACIÓN.
   ========================================================================= */
// Valor de filtro para "No identificada": la afiliación no está ligada a ningún grupo del catálogo / el cliente no coincide con ningún grupo.
const NO_IDENT = '__no_identificada__';
function filtroTx(afilFiltro, clienteFiltro, vals) {
  let extra = '';
  if (afilFiltro === NO_IDENT) extra += ' and not exists (select 1 from afil_grupo ag where ag.numero_afiliacion = transacciones.numero_afiliacion)';
  else if (afilFiltro) { vals.push(afilFiltro); extra += ' and numero_afiliacion=$' + vals.length; }
  if (clienteFiltro === NO_IDENT) extra += ' and not exists (select 1 from grupos g where lower(trim(g.nombre_cliente)) = lower(trim(transacciones.cliente)))';
  else if (clienteFiltro) { vals.push(clienteFiltro); extra += ' and lower(trim(cliente))=$' + vals.length; }   // grupo de cliente (mismo criterio que nrm)
  return extra;
}
// Cada grupo (día × cliente × afiliación) se calcula por separado, así que el periodo se procesa por TRAMOS de días completos: nunca se
// cargan en memoria más de ~CONTABLE_TX_POR_TRAMO transacciones a la vez y el resultado es idéntico sin importar qué tan largo sea el periodo
// (el histórico completo). Lo único que se acumula son las filas ya calculadas, una por día × cliente × afiliación.
// HISTÓRICO SIN RECALCULAR: lo que ya tiene corte sale de lo que el corte guardó; solo lo que aún no está en un corte se calcula con las
// tasas de hoy y sale marcado `estimado` (ver lib/contable-corte.js).
const CONTABLE_TX_POR_TRAMO = 40000;
const { tramosDeDias } = require('./lib/tramos-dias.js');
async function computeContable(desde, hasta, afilFiltro, clienteFiltro) {
  const vals = [desde, hasta];
  const extra = filtroTx(afilFiltro, clienteFiltro, vals);
  const porDia = (await db.query("select fecha_liq::text as fl, count(*)::int n from transacciones where fecha_liq between $1 and $2 and upper(estatus)='APROBADO'" + extra + ' group by fecha_liq order by fecha_liq', vals)).rows;
  const [params, grupos, afilGrupo, costos, afiliaciones, cuentas] = [await getParams(), await getGrupos(), await getAfilGrupo(), await getCostos(), await getAfiliaciones(), await getCuentas()];
  const grupoPorNombre = nombre => grupos.find(g => nrm(g.nombre_cliente) === nrm(nombre));
  // Lo guardado: las filas del corte vigente de cada fecha, con los mismos filtros que las ventas.
  const vigentes = CC.cortesVigentes((await db.query('select id_corte, fecha_liq_iso::text as fli, estado, obsoleto, creado_at from cortes where fecha_liq_iso between $1 and $2', [desde, hasta])).rows);
  const corteDe = new Map([...vigentes.values()].map(c => [c.id_corte, c]));
  const pasaFiltro = x => (afilFiltro === NO_IDENT ? !afilGrupo.some(a => String(a.numero_afiliacion) === String(x.afil)) : !afilFiltro || String(x.afil) === String(afilFiltro))
    && (clienteFiltro === NO_IDENT ? !grupoPorNombre(x.cliente) : !clienteFiltro || nrm(x.cliente) === clienteFiltro);
  const guardado = new Map();   // fecha de liquidación → Map(llave → { calc, creado_at })
  if (corteDe.size) {
    for (const x of (await db.query('select corte_id, cliente, afil, calc from calculos where corte_id = any($1::int[])', [[...corteDe.keys()]])).rows) {
      if (!pasaFiltro(x)) continue;
      const c = corteDe.get(x.corte_id);
      if (!guardado.has(c.fli)) guardado.set(c.fli, new Map());
      guardado.get(c.fli).set(`${c.fli}||${x.cliente}||${x.afil}`, { calc: typeof x.calc === 'string' ? JSON.parse(x.calc) : x.calc, creado_at: c.creado_at });
    }
  }
  // Días a procesar: los que tienen ventas y los que tienen corte (aunque sus ventas ya no estén cargadas).
  const nPorDia = new Map(porDia.map(d => [d.fl, d.n]));
  for (const fl of guardado.keys()) if (!nPorDia.has(fl)) nPorDia.set(fl, 0);
  const dias = [...nPorDia].map(([fl, n]) => ({ fl, n })).sort((a, b) => (a.fl < b.fl ? -1 : 1));
  const tramos = tramosDeDias(dias, CONTABLE_TX_POR_TRAMO);
  const tasasDe = (idg, afil) => afilGrupo.find(a => String(a.id_grupo) === String(idg) && String(a.numero_afiliacion) === String(afil));
  const costosDe = afil => costos.find(c => String(c.numero_afiliacion) === String(afil));
  const razonDe = afil => { const a = afiliaciones.find(x => String(x.numero_afiliacion) === String(afil)); return a ? (a.razon_social || '') : ''; };
  const rows = [];
  for (const tr of tramos) {
  const vt = [...vals]; vt[0] = tr.desde; vt[1] = tr.hasta;
  const txs = (await db.query("select fecha_liq::text as fl, cliente, numero_afiliacion, comercio, producto, monto, creado_at from transacciones where fecha_liq between $1 and $2 and upper(estatus)='APROBADO'" + extra + ' order by fecha_liq', vt)).rows;
  const vivas = new Map();
  for (const t of txs) { const k = `${t.fl}||${t.cliente}||${t.numero_afiliacion}`; if (!vivas.has(k)) vivas.set(k, []); vivas.get(k).push({ producto: t.producto, monto: Number(t.monto), comercio: t.comercio, creado_at: t.creado_at }); }
  const delTramo = new Map();
  for (const [fl, filas] of guardado) if (fl >= tr.desde && fl <= tr.hasta) for (const [k, v] of filas) delTramo.set(k, v);
  for (const fila of CC.unirFilas(delTramo, vivas, E.prodKey)) {
    const sep = fila.llave.split('||'); const fl = sep[0], cliente = sep[1], afil = sep[2];
    const g = grupoPorNombre(cliente); const idGrupo = g ? g.id_grupo : null;
    const tasas = idGrupo ? tasasDe(idGrupo, afil) : null; const co = costosDe(afil);
    const cat = {
      tasas: tasas ? { pac_tdd: Number(tasas.tasa_pac_tdd), pac_tdc: Number(tasas.tasa_pac_tdc), pac_amex: Number(tasas.tasa_pac_amex), pac_int: Number(tasas.tasa_pac_int), costo_x_trx: Number(tasas.costo_x_trx), pct_banca: Number(tasas.pct_banca) } : {},
      costos: co ? { int_tdd: Number(co.int_tdd), int_tdc: Number(co.int_tdc), int_amex: co.int_amex == null ? null : Number(co.int_amex), int_int: co.int_int == null ? null : Number(co.int_int), fee_broxel: co.fee_broxel == null ? null : Number(co.fee_broxel) } : {},
    };
    cat.comercios = idGrupo ? TC.comerciosDeFila(RC.cuentasDeFila(cuentas, idGrupo, afil)) : [];     // tasas propias de los comercios con CLABE (igual que el corte)
    // Con corte: lo guardado (mismo importe a dispersar que el layout). Sin corte: estimado con las tasas de hoy.
    const r = fila.calc || E.calcularCompensacion(fila.txs, cat, params, {});
    const disp = fila.calc ? E.round2(E.round2(r.disp_dom) + E.round2(r.disp_amex)) : r.disp_total;
    const devs = fila.txs.filter(x => x.monto < 0);   // devoluciones: monto en negativo (restan del monto, la comisión y el intercambio)
    rows.push({ fl, afil, cliente, grupo: g ? g.nombre_cliente : null, razon: razonDe(afil) || cliente, monto: r.m_tdd + r.m_tdc + r.m_amex + r.m_int, n_trx: r.num_trx,
      estimado: !fila.calc, noCuadra: !fila.ok,
      devol_n: devs.length, devol_monto: devs.reduce((a, x) => a + x.monto, 0), com_trx_iva: r.com_trx + r.iva_com_trx,
      alertas: UTIL.alertasCostos({ grupo: g, tasas, costos: co, m: { tdd: r.m_tdd, tdc: r.m_tdc, amex: r.m_amex, int: r.m_int } }),
      com_tdd: r.com_tdd, iva_tdd: r.iva_com_tdd, com_tdc: r.com_tdc, iva_tdc: r.iva_com_tdc,
      com_amex: r.com_amex, iva_amex: r.iva_com_amex, com_int: r.com_int, iva_int: r.iva_com_int,
      disp, banca: r.banca, iva_banca: r.iva_banca,
      // Costos operativos y utilidad (misma definición que el corte): intercambio por producto y fee Broxel sobre lo transaccionado.
      int_tdd: r.int_tdd, int_tdc: r.int_tdc, int_amex: r.int_amex, int_int: r.int_int, broxel: r.broxel, utilidad: r.utilidad });
  }
  }   // fin del tramo
  rows.sort((a, b) => a.fl < b.fl ? -1 : a.fl > b.fl ? 1 : (String(a.afil) < String(b.afil) ? -1 : 1));
  return rows;
}
app.get('/api/contable/resumen', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const { desde, hasta } = req.query; if (!desde || !hasta) return res.status(400).json({ error: 'rango' });
  const rows = await computeContable(desde, hasta);
  const S = k => E.round2(rows.reduce((a, r) => a + (r[k] || 0), 0));
  res.json({ nRows: rows.length, afiliaciones: new Set(rows.map(r => r.afil)).size, ...CC.avisos(rows),
    totales: { com_tdd: S('com_tdd'), iva_tdd: S('iva_tdd'), com_tdc: S('com_tdc'), iva_tdc: S('iva_tdc'), com_amex: S('com_amex'), iva_amex: S('iva_amex'), com_int: S('com_int'), iva_int: S('iva_int'), disp: S('disp'), banca: S('banca'), iva_banca: S('iva_banca') } });
});
app.get('/api/contable.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const { desde, hasta } = req.query; if (!desde || !hasta) return res.status(400).json({ error: 'rango' });
  await bit(req, 'contable', `registro contable ${desde}..${hasta}`);
  const buf = await armarAdjuntoContable(desde, hasta);
  enviarXLSX(res, `registro_contable_${desde}_a_${hasta}.xlsx`, buf);
});

/* ============================================================================
   CONTABILIDAD — Cortes semanales del mes (SEMANA 1..4 = 1-10, 11-17, 18-24, 25-fin)
   Envío automático semanal + resumen mensual el día 1.
   ========================================================================= */
// Resumen del dashboard general: monto transaccionado, comisión pactada, IVA y monto dispersado
// (neto), por rango de FECHA DE LIQUIDACIÓN y afiliación opcional. Usa el mismo cálculo que
// Registro contable (computeContable) para que las cifras cuadren con contabilidad.
// Filtros del Panel (fechas de liquidación, afiliación y grupo de cliente) → valores listos para consultar, o {error:{status,body}}.
const resultadoDe = rows => UTIL.resultadoDe(rows, E.round2);   // utilidad del ingreso (ver lib/utilidad-panel.js)
async function panelFiltros(q, opt = {}) {
  const fechaOk = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  const hoy = hoyISOmx();
  const desde = fechaOk(q.desde) ? q.desde : hoy.slice(0, 8) + '01';
  const hasta = fechaOk(q.hasta) ? q.hasta : new Date(Date.UTC(+hoy.slice(0, 4), +hoy.slice(5, 7), 0)).toISOString().slice(0, 10);
  if (desde > hasta) return { error: { status: 400, body: { error: 'rango_invalido', mensaje: 'La fecha "desde" no puede ser posterior a "hasta".' } } };
  // "ninguna" / "ninguno" = las transacciones que no se pueden ligar al catálogo (afiliación sin grupo / cliente sin grupo).
  const afilQ = String(q.afiliacion || '');
  const afil = afilQ === 'ninguna' ? NO_IDENT : afilQ.replace(/\D/g, '');
  const [grupos, afilGrupo] = [await getGrupos(), await getAfilGrupo()];
  const grupoQ = String(q.grupo || '');
  const sinGrupo = grupoQ === 'ninguno';
  const idGrupo = sinGrupo ? '' : grupoQ.replace(/\D/g, '');
  const grupo = idGrupo ? grupos.find(g => String(g.id_grupo) === idGrupo) : null;
  if (idGrupo && !grupo) return { error: { status: 400, body: { error: 'grupo_invalido', mensaje: 'El grupo de cliente no existe.' } } };
  const cliente = sinGrupo ? NO_IDENT : (grupo ? nrm(grupo.nombre_cliente) : '');
  return { desde, hasta, afil, sinGrupo, grupo, cliente, grupos, afilGrupo };
}
// ===== DATOS DEL NEGOCIO (Panel): KPIs dentro del mismo Resumen del periodo =====
// Comercios activos, volumen mensual y anual, canal, marca, contracargos, giros (MCC) y share por tipo de tarjeta. Usan los MISMOS filtros del Resumen
// (fechas de liquidación, grupo de cliente y afiliación) y la misma base, así que cuadran con "Monto transaccionado". Ver lib/datos-negocio.js.
function filtroCC(afilFiltro, clienteFiltro, vals) {
  let extra = '';
  if (afilFiltro === NO_IDENT) extra += ' and not exists (select 1 from afil_grupo ag where ag.numero_afiliacion = contracargos.numero_afiliacion)';
  else if (afilFiltro) { vals.push(afilFiltro); extra += ' and numero_afiliacion=$' + vals.length; }
  if (clienteFiltro === NO_IDENT) extra += ' and not exists (select 1 from grupos g where lower(trim(g.nombre_cliente)) = lower(trim(contracargos.grupo_cliente)))';
  else if (clienteFiltro) { vals.push(clienteFiltro); extra += ' and lower(trim(grupo_cliente))=$' + vals.length; }
  return extra;
}
async function negocioDatos(q) {
  const P = await panelFiltros(q, { sinTope: true });
  if (P.error) return { error: P.error };
  if (DN.isoMenosDias(P.hasta, 366 * 6) > P.desde) return { error: { status: 400, body: { error: 'rango_muy_grande', mensaje: 'El periodo máximo es de 6 años.' } } };
  const vals = [], extra = filtroTx(P.afil, P.cliente, vals);
  const valsCC = [P.desde, P.hasta], extraCC = filtroCC(P.afil, P.cliente, valsCC);
  const d = await DN.datosNegocio(db, { desde: P.desde, hasta: P.hasta, extra, vals, extraCC, valsCC });
  return { P, d: { ...d, grupo: P.grupo ? { id: P.grupo.id_grupo, nombre: P.grupo.nombre_cliente } : (P.sinGrupo ? 'ninguno' : null), afiliacion: P.afil === NO_IDENT ? 'ninguna' : (P.afil || null) } };
}
app.get('/api/dashboard/negocio', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const r = await negocioDatos(req.query || {});
  if (r.error) return res.status(r.error.status).json(r.error.body);
  res.json(r.d);
});
app.get('/api/dashboard/negocio.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const r = await negocioDatos(req.query || {});
  if (r.error) return res.status(r.error.status).json(r.error.body);
  const { P, d } = r;
  const resumen = [
    ['Datos del negocio'], [P.grupo ? 'Grupo: ' + P.grupo.nombre_cliente : (P.sinGrupo ? 'Clientes sin grupo en el catálogo' : 'Todos los grupos de cliente') + (P.afil ? ' · Afiliación: ' + (P.afil === NO_IDENT ? 'no identificada' : P.afil) : '')], ['Periodo (fecha de liquidación)', `${d.periodo.desde} a ${d.periodo.hasta}`],
    ['Base', 'Transacciones aprobadas, por fecha de liquidación (la misma del Panel). Contracargos por fecha del reporte en que se cargaron (sin cancelados).'], [],
    ['Comercios'], ['Comercios activos (con ventas en los 30 días previos al corte del periodo)', d.comercios.activos_30_dias], ['Comercios con ventas en el periodo', d.comercios.activos_en_periodo],
    ['Comercios en el histórico', d.comercios.historicos], ['Primer dato en el sistema', d.comercios.primer_dato || '—'],
    ['Altas en los últimos 12 meses (ritmo para proyectar el año)', d.comercios.nuevos_ultimos_12_meses == null ? 'Sin 12 meses de historial' : d.comercios.nuevos_ultimos_12_meses], [],
    ['Volumen'], ['Monto procesado en el periodo', d.volumen.monto], ['Transacciones aprobadas', d.volumen.n_trx], ['Ticket promedio', d.volumen.ticket_promedio],
    [`Monto últimos 12 meses (${d.volumen.ultimos_12_meses.desde} a ${d.volumen.ultimos_12_meses.hasta})`, d.volumen.ultimos_12_meses.monto], [],
    ['Contracargos'], ['Contracargos del periodo (cantidad)', d.contracargos.n], ['Contracargos del periodo (monto)', d.contracargos.monto],
    ['Tasa de contracargos (monto contracargos / monto procesado, %)', d.contracargos.tasa_pct_monto], ['Tasa de contracargos (cantidad / transacciones, %)', d.contracargos.tasa_pct_trx],
  ];
  const share = (tit, arr) => ({ name: tit, aoa: [[tit === 'Tarjetas' ? 'Tipo de tarjeta' : 'Marca', 'Monto', '% del monto', 'Transacciones', '% de transacciones'], ...arr.map(x => [x.etiqueta, x.monto, x.pct_monto, x.n, x.pct_trx])], cols: [{ wch: 22 }, { wch: 20 }, { wch: 14 }, { wch: 16 }, { wch: 20 }] });
  const sheets = [
    { name: 'Resumen', aoa: resumen, cols: [{ wch: 70 }, { wch: 22 }] },
    { name: 'Volumen mensual', aoa: [['Mes', 'Monto procesado', 'Transacciones', 'Comercios con ventas'], ...d.volumen.mensual.map(x => [x.mes, x.monto, x.n, x.comercios])], cols: [{ wch: 12 }, { wch: 20 }, { wch: 16 }, { wch: 20 }] },
    { name: 'Volumen anual', aoa: [['Año', 'Monto procesado', 'Transacciones', 'Cobertura'], ...d.volumen.anual.map(x => [x.anio, x.monto, x.n, x.parcial ? 'Año parcial dentro del periodo' : 'Año completo'])], cols: [{ wch: 10 }, { wch: 20 }, { wch: 16 }, { wch: 32 }] },
    { name: 'Comercios nuevos', aoa: [['Año de su primera venta', 'Comercios', 'Nota'], ...d.comercios.nuevos_por_anio.map(x => [x.anio, x.n, x.base_inicial ? 'Año en que empieza el histórico: es la base inicial, no son altas' : ''])], cols: [{ wch: 26 }, { wch: 14 }, { wch: 70 }] },
    share('Tarjetas', d.tarjetas), share('Marcas', d.marcas),
    { name: 'Canales', aoa: [['Canal', 'Monto', '% del monto', 'Transacciones', '% de transacciones'], ...d.canales.agrupado.map(x => [x.etiqueta, x.monto, x.pct_monto, x.n, x.pct_trx]), [], ['Detalle por modo de entrada'], ['Modo de entrada', 'Canal asignado', 'Monto', 'Transacciones'], ...d.canales.detalle.map(x => [x.modo, x.canal, x.monto, x.n])], cols: [{ wch: 30 }, { wch: 28 }, { wch: 20 }, { wch: 16 }, { wch: 20 }] },
    { name: 'Giros MCC', aoa: [['MCC', 'Giro', 'Monto', '% del monto', 'Transacciones', 'Comercios'], ...[...d.giros.principales, ...(d.giros.otros ? [d.giros.otros] : []), ...(d.giros.sin_mcc ? [d.giros.sin_mcc] : [])].map(x => [x.mcc || '', x.giro || '', x.monto, x.pct_monto, x.n, x.comercios])], cols: [{ wch: 8 }, { wch: 52 }, { wch: 20 }, { wch: 14 }, { wch: 16 }, { wch: 12 }] },
    { name: 'Contracargos', aoa: [['Mes', 'Contracargos', 'Monto', 'Tasa sobre el monto del mes (%)'], ...d.contracargos.mensual.map(x => [x.mes, x.n, x.monto, x.tasa_pct])], cols: [{ wch: 12 }, { wch: 16 }, { wch: 20 }, { wch: 32 }] },
  ];
  await bit(req, 'reporte', `exportó datos del negocio ${d.periodo.desde} a ${d.periodo.hasta}${P.grupo ? ' · ' + P.grupo.nombre_cliente : ''}`);
  enviarXLSX(res, `datos_negocio_${d.periodo.desde}_a_${d.periodo.hasta}.xlsx`, X.buildXLSX(sheets));
});

app.get('/api/dashboard/resumen', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const P = await panelFiltros(req.query || {});
  if (P.error) return res.status(P.error.status).json(P.error.body);
  const { desde, hasta, afil, sinGrupo, grupo, cliente, grupos, afilGrupo } = P;
  const rows = await computeContable(desde, hasta, afil, cliente);
  const S = k => E.round2(rows.reduce((a, r) => a + (r[k] || 0), 0));
  const monto = S('monto');
  const comision = E.round2(S('com_tdd') + S('com_tdc') + S('com_amex') + S('com_int'));
  const iva = E.round2(S('iva_tdd') + S('iva_tdc') + S('iva_amex') + S('iva_int'));
  const resultado = resultadoDe(rows);
  const afiliaciones = await getAfiliaciones();
  const gruposDe = a => afilGrupo.filter(x => String(x.numero_afiliacion) === String(a)).map(x => x.id_grupo);   // para angostar la lista de afiliaciones al elegir un grupo
  // Las opciones salen del catálogo (grupos y sus afiliaciones), no de todas las afiliaciones que existan en la base.
  // Lo que no se pueda ligar al catálogo se ofrece como "No identificada", con su número de transacciones del periodo.
  const razonDeAfil = new Map(afiliaciones.map(a => [String(a.numero_afiliacion), a.razon_social || '']));
  const enCatalogo = [...new Set(afilGrupo.map(x => String(x.numero_afiliacion)))];
  if (afil && afil !== NO_IDENT && !enCatalogo.includes(afil)) enCatalogo.push(afil);   // una afiliación pedida que ya no está en el catálogo no desaparece del selector
  const opciones = enCatalogo.map(a => ({ afil: a, razon: razonDeAfil.get(a) || '', grupos: gruposDe(a) })).sort((x, y) => x.afil < y.afil ? -1 : 1);
  const ni = (await db.query(
    `select count(*) filter (where not exists (select 1 from afil_grupo ag where ag.numero_afiliacion = transacciones.numero_afiliacion))::int as afil,
            count(*) filter (where not exists (select 1 from grupos g where lower(trim(g.nombre_cliente)) = lower(trim(transacciones.cliente))))::int as grupo
       from transacciones where fecha_liq between $1 and $2 and upper(estatus)='APROBADO'`, [desde, hasta])).rows[0];
  res.json({
    desde, hasta, afiliacion: afil === NO_IDENT ? 'ninguna' : (afil || null), grupo: sinGrupo ? 'ninguno' : (grupo ? grupo.id_grupo : null), n_trx: rows.reduce((a, r) => a + (r.n_trx || 0), 0),
    monto, comision, iva, banca: E.round2(S('banca') + S('iva_banca')), dispersado: S('disp'), ...CC.avisos(rows),
    costos: resultado.costos, utilidad: resultado.utilidad, margen_pct: resultado.margen_pct, utilidad_pct_monto: resultado.utilidad_pct_monto,
    costos_incompletos: UTIL.costosIncompletos(rows).slice(0, 30),
    opciones, no_identificadas: { afiliacion: ni.afil, grupo: ni.grupo },
    opciones_grupos: grupos.filter(g => g.activo !== false).map(g => ({ id: g.id_grupo, nombre: g.nombre_cliente })).sort((x, y) => String(x.nombre).localeCompare(String(y.nombre), 'es')),
  });
});

// Reporte de los KPIs del Panel en Excel: mismos filtros que el resumen (fechas de liquidación, grupo y afiliación) y un desglose
// por día, semana contable (1-10, 11-17, 18-24, 25-fin), mes, grupo de cliente o afiliación.
const PANEL_AGRUPAR = {
  dia:        { titulo: 'Fecha de liquidación', hoja: 'Por día' },
  semana:     { titulo: 'Semana contable',  hoja: 'Por semana contable' },
  mes:        { titulo: 'Mes',              hoja: 'Por mes' },
  grupo:      { titulo: 'Grupo de cliente', hoja: 'Por grupo de cliente' },
  afiliacion: { titulo: 'Afiliación',       hoja: 'Por afiliación' },
};
function claveDesglose(modo, r) {
  const [y, m, d] = r.fl.split('-');
  if (modo === 'dia') return { k: r.fl, label: r.fl, orden: r.fl };
  if (modo === 'mes') return { k: `${y}-${m}`, label: `${nombreMes(+m)} ${y}`, orden: `${y}-${m}` };
  if (modo === 'semana') {
    const sem = +d <= 10 ? 1 : +d <= 17 ? 2 : +d <= 24 ? 3 : 4;
    const rng = ['01-10', '11-17', '18-24', '25-fin'][sem - 1];
    return { k: `${y}-${m}-${sem}`, label: `${nombreMes(+m)} ${y} · Semana ${sem} (${rng})`, orden: `${y}-${m}-${sem}` };
  }
  if (modo === 'grupo') { const g = r.grupo || 'No identificado'; return { k: g, label: g, orden: null }; }
  return { k: String(r.afil), label: `${r.afil}${r.razon ? ' · ' + r.razon : ''}`, orden: null };   // afiliacion
}
app.get('/api/dashboard/reporte.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const modo = PANEL_AGRUPAR[req.query.agrupar] ? req.query.agrupar : 'dia';
  const P = await panelFiltros(req.query || {});
  if (P.error) return res.status(P.error.status).json(P.error.body);
  const { desde, hasta, afil, sinGrupo, grupo, cliente } = P;
  const rows = await computeContable(desde, hasta, afil, cliente);
  if (!rows.length) return res.status(404).json({ error: 'sin_datos', mensaje: 'No hay transacciones aprobadas con esos filtros en el periodo. Revisa que la ingesta de esas fechas ya esté cargada y que el rango sea por fecha de liquidación.' });
  const R2 = E.round2;
  const suma = (rs, k) => R2(rs.reduce((a, r) => a + (r[k] || 0), 0));
  const kpis = rs => {
    const comision = R2(suma(rs, 'com_tdd') + suma(rs, 'com_tdc') + suma(rs, 'com_amex') + suma(rs, 'com_int'));
    const iva = R2(suma(rs, 'iva_tdd') + suma(rs, 'iva_tdc') + suma(rs, 'iva_amex') + suma(rs, 'iva_int'));
    const res = resultadoDe(rs);
    return { n: rs.reduce((a, r) => a + (r.n_trx || 0), 0), monto: suma(rs, 'monto'), comision, iva, banca: R2(suma(rs, 'banca') + suma(rs, 'iva_banca')), disp: suma(rs, 'disp'),
      intercambio: res.costos.intercambio.total, broxel: res.costos.fee_broxel, utilidad: res.utilidad,
      trx_iva: suma(rs, 'com_trx_iva'), devol_n: rs.reduce((a, r) => a + (r.devol_n || 0), 0), devol_monto: suma(rs, 'devol_monto') };
  };
  const T = kpis(rows);
  // Desglose
  const cub = new Map();
  for (const r of rows) { const c = claveDesglose(modo, r); const e = cub.get(c.k) || { ...c, rs: [] }; e.rs.push(r); cub.set(c.k, e); }
  const lineas = [...cub.values()].map(e => ({ label: e.label, orden: e.orden, ...kpis(e.rs) }));
  if (['dia', 'semana', 'mes'].includes(modo)) lineas.sort((a, b) => a.orden < b.orden ? -1 : a.orden > b.orden ? 1 : 0);
  else lineas.sort((a, b) => b.monto - a.monto || String(a.label).localeCompare(String(b.label), 'es'));
  // Además del desglose elegido, el reporte SIEMPRE trae una hoja por afiliación (número, razón social, grupo, costos y marca de costos completos), de mayor a menor monto.
  const porAfil = new Map();
  for (const r of rows) {
    const e = porAfil.get(String(r.afil)) || { afil: String(r.afil), razon: r.razon || '', grupo: null, alertas: new Set(), rs: [] };
    if (!e.grupo && r.grupo) e.grupo = r.grupo;
    (r.alertas || []).forEach(x => e.alertas.add(x)); e.rs.push(r); porAfil.set(e.afil, e);
  }
  const lineasAfil = [...porAfil.values()].map(e => ({ ...e, ...kpis(e.rs) })).sort((x, y) => y.monto - x.monto || x.afil.localeCompare(y.afil, 'es', { numeric: true }));
  const filtroTxt = [
    sinGrupo ? 'Grupo: No identificado' : grupo ? `Grupo: ${grupo.nombre_cliente}` : 'Todos los grupos',
    afil === NO_IDENT ? 'Afiliación: No identificada' : afil ? `Afiliación: ${afil}` : 'Todas las afiliaciones',
  ].join(' · ');
  const ahora = new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' });
  const numCols = [
    { header: 'Transacciones', width: 15, numFmt: '#,##0' },
    { header: 'Monto transaccionado', width: 22, numFmt: 'mxn' },
    { header: 'Ingreso por comisión', width: 20, numFmt: 'mxn' },
    { header: 'Costo de intercambio', width: 22, numFmt: 'mxn' },
    { header: 'Costo Broxel', width: 16, numFmt: 'mxn' },
    { header: 'Utilidad operativa', width: 21, numFmt: 'mxn' },
    { header: 'Comisión / monto', width: 17, numFmt: '0.00%' },
    { header: 'Margen operativo (utilidad / comisión)', width: 24, numFmt: '0.00%' },
    { header: 'Utilidad / monto', width: 16, numFmt: '0.00%' },
    { header: 'Ticket promedio', width: 17, numFmt: 'mxn' },
    { header: 'IVA', width: 16, numFmt: 'mxn' },
    { header: 'Costo por transacción + IVA', width: 22, numFmt: 'mxn' },
    { header: 'Banca (Telematic) + IVA', width: 22, numFmt: 'mxn' },
    { header: 'Monto a dispersar', width: 22, numFmt: 'mxn' },
    { header: 'Devoluciones (n)', width: 15, numFmt: '#,##0' },
    { header: 'Monto devuelto', width: 17, numFmt: 'mxn' },
  ];
  const vals = k => [k.n, k.monto, k.comision, k.intercambio, k.broxel, k.utilidad,
    k.monto ? k.comision / k.monto : 0, k.comision ? k.utilidad / k.comision : 0, k.monto ? k.utilidad / k.monto : 0, k.n ? k.monto / k.n : 0,
    k.iva, k.trx_iva, k.banca, k.disp, k.devol_n, k.devol_monto];
  const sheets = [
    { name: 'Resumen',
      columns: [{ header: 'Periodo (fecha de liquidación)', width: 30, align: 'left' }, { header: 'Grupo', width: 28, align: 'left' }, { header: 'Afiliación', width: 24, align: 'left' }, ...numCols],
      rows: [[`${desde} a ${hasta}`, sinGrupo ? 'No identificado' : grupo ? grupo.nombre_cliente : 'Todos', afil === NO_IDENT ? 'No identificada' : afil || 'Todas', ...vals(T)]] },
  ];
  if (modo !== 'afiliacion') sheets.push({ name: PANEL_AGRUPAR[modo].hoja, autofilter: true,
    columns: [{ header: PANEL_AGRUPAR[modo].titulo, width: modo === 'semana' ? 46 : 32, align: 'left' }, ...numCols],
    rows: lineas.map(l => [l.label, ...vals(l)]), total: ['TOTAL', ...vals(T)] });
  sheets.push({ name: PANEL_AGRUPAR.afiliacion.hoja, autofilter: true,
    columns: [{ header: 'Núm. afiliación', width: 16, align: 'left' }, { header: 'Razón social', width: 38, align: 'left' }, { header: 'Grupo de cliente', width: 28, align: 'left' }, ...numCols, { header: 'Costos completos', width: 46, align: 'left' }],
    rows: lineasAfil.map(l => [l.afil, l.razon, l.grupo || 'No identificado', ...vals(l), l.alertas.size ? 'Revisar: ' + [...l.alertas].join('; ') : 'Sí']),
    total: ['TOTAL', '', '', ...vals(T), lineasAfil.filter(l => l.alertas.size).length ? `${lineasAfil.filter(l => l.alertas.size).length} afiliación(es) por revisar` : 'Sí'] });
  const buf = await X.buildPolipayXLSX({
    title: 'Panel POS · Indicadores del periodo',
    meta: `Fecha de liquidación del ${desde} al ${hasta}   ·   ${filtroTxt}   ·   Hojas: Resumen${modo !== 'afiliacion' ? ' · ' + PANEL_AGRUPAR[modo].hoja : ''} · Por afiliación   ·   Generado ${ahora} por ${req.user.nombre || '—'}${CC.textoAvisos(CC.avisos(rows)) ? '   ·   ' + CC.textoAvisos(CC.avisos(rows)) : ''}`,
    footer: 'Polipay POS Settlement · Solo transacciones aprobadas por fecha de liquidación (incluye fechas por liquidar y el día en curso); las devoluciones, con monto negativo, restan · Las cifras salen de lo guardado en cada corte; lo que aún no está en un corte se calcula con las tasas de hoy · Monto a dispersar = el del corte, ya con retenciones, contracargos y sobre tasa ·Utilidad operativa = ingreso por comisión (sin IVA) − costo de intercambio − costo Broxel; no incluye IVA, costo por transacción ni banca · Una afiliación con costos en 0 o sin tasas se marca «Revisar» porque su utilidad puede estar inflada · La suma de las líneas puede diferir del total por ±$0.02 de redondeo · Todas las cifras en MXN',
    sheets,
  });
  await bit(req, 'reporte', `exportó indicadores del panel ${desde}..${hasta} por ${modo}${modo !== 'afiliacion' ? ' (+ hoja por afiliación)' : ''}${grupo ? ' · ' + grupo.nombre_cliente : ''}${afil && afil !== NO_IDENT ? ' · afil ' + afil : ''}`);
  enviarXLSX(res, `panel_indicadores_${desde}_a_${hasta}_por_${modo}.xlsx`, buf);
});

function semanasDelMes(anio, mes) {
  // mes: 1..12. Devuelve [{semana, desde:'YYYY-MM-DD', hasta:'YYYY-MM-DD'}]
  const pad = n => String(n).padStart(2, '0');
  const ultDia = new Date(Date.UTC(anio, mes, 0)).getUTCDate();
  return [
    { semana: 1, desde: `${anio}-${pad(mes)}-01`, hasta: `${anio}-${pad(mes)}-10` },
    { semana: 2, desde: `${anio}-${pad(mes)}-11`, hasta: `${anio}-${pad(mes)}-17` },
    { semana: 3, desde: `${anio}-${pad(mes)}-18`, hasta: `${anio}-${pad(mes)}-24` },
    { semana: 4, desde: `${anio}-${pad(mes)}-25`, hasta: `${anio}-${pad(mes)}-${pad(ultDia)}` },
  ];
}
function nombreMes(m) { return ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'][m - 1] || ''; }
async function computeSemanaContable(desde, hasta) {
  const rows = await computeContable(desde, hasta);
  const S = k => E.round2(rows.reduce((a, r) => a + (r[k] || 0), 0));
  const com_mceb   = S('com_tdd') + S('com_tdc') + S('com_amex') + S('com_int');
  const iva_com    = S('iva_tdd') + S('iva_tdc') + S('iva_amex') + S('iva_int');
  const banca      = S('banca');
  const iva_banca  = S('iva_banca');
  const disp       = S('disp');
  const total_fact = E.round2(com_mceb + iva_com + banca + iva_banca);
  return { com_mceb: E.round2(com_mceb), iva_com_mceb: E.round2(iva_com), banca_telematic: E.round2(banca), iva_banca: E.round2(iva_banca), disp_total: E.round2(disp), total_facturar: total_fact, n_rows: rows.length, avisos: CC.textoAvisos(CC.avisos(rows)) };
}
function hoyISOmx() {
  const N = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const g = t => (N.find(x => x.type === t) || {}).value;
  return `${g('year')}-${g('month')}-${g('day')}`;
}
app.get('/api/contabilidad/mes', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const y = parseInt(req.query.y, 10), m = parseInt(req.query.m, 10);
  if (!y || !m || m < 1 || m > 12) return res.status(400).json({ error: 'y_m' });
  const semanas = semanasDelMes(y, m);
  const hoy = hoyISOmx();
  const guardadas = (await db.query('select * from cortes_contables where anio=$1 and mes=$2', [y, m])).rows;
  const out = [];
  for (const s of semanas) {
    const g = guardadas.find(r => r.semana === s.semana);
    const yaCerro = s.hasta < hoy;
    let totales;
    if (g) {
      totales = { com_mceb: Number(g.com_mceb), iva_com_mceb: Number(g.iva_com_mceb), banca_telematic: Number(g.banca_telematic), iva_banca: Number(g.iva_banca), disp_total: Number(g.disp_total), total_facturar: Number(g.total_facturar), n_rows: null };
    } else if (yaCerro || s.desde <= hoy) {
      totales = await computeSemanaContable(s.desde, s.hasta);
    } else {
      totales = null;
    }
    out.push({
      semana: s.semana, desde: s.desde, hasta: s.hasta,
      periodo: `${Number(s.desde.slice(8,10))} – ${Number(s.hasta.slice(8,10))} ${nombreMes(m).toUpperCase()} ${y}`,
      totales,
      estado: g ? g.estado : (yaCerro ? 'Pendiente' : 'Aún no cierra'),
      enviado_at: g ? g.enviado_at : null,
      enviado_por: g ? g.enviado_por : null,
    });
  }
  const total_mes = out.reduce((s, x) => ({
    com_mceb: s.com_mceb + (x.totales?.com_mceb || 0),
    iva_com_mceb: s.iva_com_mceb + (x.totales?.iva_com_mceb || 0),
    disp_total: s.disp_total + (x.totales?.disp_total || 0),
    total_facturar: s.total_facturar + (x.totales?.total_facturar || 0),
  }), { com_mceb: 0, iva_com_mceb: 0, disp_total: 0, total_facturar: 0 });
  res.json({ anio: y, mes: m, semanas: out, total_mes });
});

function armarInformeContableHTML({ anio, mes, semanas, esMensual }) {
  const brand = '#04003A', accent = '#157BF6', muted = '#707070', line = '#E4E6E7', ink = '#04003A';
  const N = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const g = t => (N.find(x => x.type === t) || {}).value;
  const hoy = `${g('day')}/${g('month')}/${g('year')}`;
  const fmt = v => (v || 0).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const subject = esMensual
    ? `Resumen contable · ${nombreMes(mes)} de ${anio}`
    : `Registro contable · Semana ${semanas[0].semana} · ${nombreMes(mes)} ${anio}`;
  let filas;
  if (esMensual) {
    filas = [
      ['Facturación de ' + nombreMes(mes) + ' ' + anio, '$ ' + fmt(semanas.reduce((s, x) => s + (x.totales?.com_mceb || 0) + (x.totales?.iva_com_mceb || 0), 0)) + ' MXN'],
      ...semanas.map(x => ['SEMANA ' + x.semana, x.periodo + ' · $' + fmt((x.totales?.com_mceb || 0) + (x.totales?.iva_com_mceb || 0))]),
      ['Dispersión del mes', '$ ' + fmt(semanas.reduce((s, x) => s + (x.totales?.disp_total || 0), 0)) + ' MXN'],
    ];
  } else {
    const s = semanas[0];
    filas = [
      ['Semana', `SEMANA ${s.semana} · ${s.periodo}`],
      ['Comisión MCEB', '$ ' + fmt(s.totales.com_mceb) + ' MXN'],
      ['IVA comisión', '$ ' + fmt(s.totales.iva_com_mceb) + ' MXN'],
      ['Ingreso Telematic (banca)', '$ ' + fmt(s.totales.banca_telematic) + ' MXN'],
      ['IVA banca', '$ ' + fmt(s.totales.iva_banca) + ' MXN'],
      ['Dispersión total', '$ ' + fmt(s.totales.disp_total) + ' MXN'],
      ['TOTAL A FACTURAR', '$ ' + fmt(s.totales.total_facturar) + ' MXN'],
    ];
  }
  // Si algo del periodo todavía no está en un corte (o ya no cuadra), el correo lo dice.
  for (const x of semanas) if (x.totales?.avisos) filas.push([esMensual ? 'Aviso · SEMANA ' + x.semana : 'Aviso', x.totales.avisos]);
  const filasHtml = filas.map(([k, v]) => `<tr><td width="45%" style="padding:11px 14px;border-top:1px solid ${line};font:400 13px/1.4 Montserrat,Arial,sans-serif;color:${muted}">${escapeHtml(k)}</td><td style="padding:11px 14px;border-top:1px solid ${line};font:700 13px/1.4 Montserrat,Arial,sans-serif;color:${ink}">${escapeHtml(v)}</td></tr>`).join('');
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#EFF2F5;font-family:Montserrat,Arial,sans-serif;color:${ink}">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#EFF2F5;padding:24px 0"><tr><td align="center">
<table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;background:#fff;border:1px solid ${line};border-radius:14px;overflow:hidden">
<tr><td style="padding:28px 36px 0"><img src="cid:polipay-logo" alt="Polipay" height="26" style="display:block;height:26px;border:0"></td></tr>
<tr><td style="padding:14px 36px 0"><div style="height:4px;background:${accent};border-radius:2px;width:64px"></div></td></tr>
<tr><td style="padding:20px 36px 0;font:400 14px/1.5 Montserrat,Arial,sans-serif;color:${muted}">${escapeHtml(esMensual ? 'Resumen contable · ' + nombreMes(mes) + ' ' + anio : 'Registro contable · Semana ' + semanas[0].semana + ' · ' + nombreMes(mes) + ' ' + anio)}</td></tr>
<tr><td style="padding:28px 36px 0;font:400 14px/1.6 Montserrat,Arial,sans-serif;color:${ink}">Estimados,</td></tr>
<tr><td style="padding:16px 36px 8px;font:400 14px/1.6 Montserrat,Arial,sans-serif;color:${ink}">${esMensual
    ? 'Cierre del mes de <b>' + nombreMes(mes) + ' de ' + anio + '</b>. Adjuntamos el consolidado con las 4 semanas del mes.'
    : 'Les compartimos el <b>registro contable semanal</b> con los ingresos por comisión, IVA y dispersión del periodo. Adjuntamos el detalle por afiliación.'}</td></tr>
<tr><td style="padding:20px 36px 0"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse">${filasHtml}</table></td></tr>
<tr><td style="padding:20px 36px 0"><div style="background:#EDEEF7;border:1px solid #ABCAE9;color:#0F56AC;padding:12px 16px;border-radius:12px;font:400 13px/1.55 Montserrat,Arial,sans-serif">Adjunto: <b>${esMensual ? 'registro_contable_' + nombreMes(mes) + '_' + anio + '.xlsx' : 'registro_contable_' + semanas[0].desde + '_a_' + semanas[0].hasta + '.xlsx'}</b> con el detalle por afiliación.</div></td></tr>
<tr><td style="padding:24px 36px 32px;font:400 12px/1.55 Montserrat,Arial,sans-serif;color:${muted}">Este correo se generó automáticamente por la plataforma de conciliación. Generado ${hoy}.</td></tr>
</table>
<div style="max-width:640px;margin:12px auto 0;padding:0 8px;font:400 11px/1.4 Montserrat,Arial,sans-serif;color:${muted};text-align:center">Polipay POS Settlement · MCEB · ops.agregador@polipay.io</div>
</td></tr></table></body></html>`;
  return { subject, html };
}

async function armarAdjuntoContable(desde, hasta) {
  const rowsDia = await computeContable(desde, hasta);
  // Agrupar por AFILIACIÓN (sumar todos los días del rango).
  const map = new Map();
  for (const r of rowsDia) {
    const k = String(r.afil);
    const cur = map.get(k) || { afil: r.afil, razon: r.razon, com_tdd: 0, iva_tdd: 0, com_tdc: 0, iva_tdc: 0, com_amex: 0, iva_amex: 0, com_int: 0, iva_int: 0, disp: 0, banca: 0, iva_banca: 0 };
    cur.com_tdd += r.com_tdd; cur.iva_tdd += r.iva_tdd;
    cur.com_tdc += r.com_tdc; cur.iva_tdc += r.iva_tdc;
    cur.com_amex += r.com_amex; cur.iva_amex += r.iva_amex;
    cur.com_int += r.com_int; cur.iva_int += r.iva_int;
    cur.disp += r.disp; cur.banca += r.banca; cur.iva_banca += r.iva_banca;
    map.set(k, cur);
  }
  const agrupadas = [...map.values()].sort((a, b) => String(a.afil).localeCompare(String(b.afil)));
  const rows = agrupadas.map(r => [String(r.afil), r.razon, E.round2(r.com_tdd), E.round2(r.iva_tdd), E.round2(r.com_tdc), E.round2(r.iva_tdc), E.round2(r.com_amex), E.round2(r.iva_amex), E.round2(r.com_int), E.round2(r.iva_int), E.round2(r.disp), E.round2(r.banca), E.round2(r.iva_banca)]);
  const tot = agrupadas.reduce((s, r) => ({
    com_tdd: s.com_tdd + r.com_tdd, iva_tdd: s.iva_tdd + r.iva_tdd,
    com_tdc: s.com_tdc + r.com_tdc, iva_tdc: s.iva_tdc + r.iva_tdc,
    com_amex: s.com_amex + r.com_amex, iva_amex: s.iva_amex + r.iva_amex,
    com_int: s.com_int + r.com_int, iva_int: s.iva_int + r.iva_int,
    disp: s.disp + r.disp, banca: s.banca + r.banca, iva_banca: s.iva_banca + r.iva_banca,
  }), { com_tdd:0,iva_tdd:0,com_tdc:0,iva_tdc:0,com_amex:0,iva_amex:0,com_int:0,iva_int:0,disp:0,banca:0,iva_banca:0 });
  const total = ['TOTAL', '', E.round2(tot.com_tdd), E.round2(tot.iva_tdd), E.round2(tot.com_tdc), E.round2(tot.iva_tdc), E.round2(tot.com_amex), E.round2(tot.iva_amex), E.round2(tot.com_int), E.round2(tot.iva_int), E.round2(tot.disp), E.round2(tot.banca), E.round2(tot.iva_banca)];
  // Meta: rango de fechas en español.
  const MESES = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
  const fmtFechaLarga = iso => { const [y,m,d] = String(iso).split('-'); return `${Number(d)} de ${MESES[Number(m)-1]} de ${y}`; };
  const N = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const g = t => (N.find(x => x.type === t) || {}).value;
  const hoy = `${g('day')}/${g('month')}/${g('year')}`;
  return X.buildPolipayXLSX({
    title: 'Registro contable · Ingresos por comisión y dispersión',
    meta: `Rango: ${fmtFechaLarga(desde)}   →   ${fmtFechaLarga(hasta)}   ·   ${agrupadas.length} afiliación(es)   ·   Generado ${hoy}${CC.textoAvisos(CC.avisos(rowsDia)) ? '   ·   ' + CC.textoAvisos(CC.avisos(rowsDia)) : ''}`,
    footer: `Polipay POS Settlement · Todas las cifras en MXN   ·   Agrupado por afiliación (suma del rango)`,
    sheets: [{
      name: 'REGISTRO CONTABLE',
      columns: [
        { header: 'Afiliación', width: 14, align: 'left' },
        { header: 'Razón social', width: 32, align: 'left' },
        { header: 'Com. TDD', width: 13, numFmt: 'mxn' },
        { header: 'IVA TDD', width: 13, numFmt: 'mxn' },
        { header: 'Com. TDC', width: 13, numFmt: 'mxn' },
        { header: 'IVA TDC', width: 13, numFmt: 'mxn' },
        { header: 'Com. AMEX', width: 13, numFmt: 'mxn' },
        { header: 'IVA AMEX', width: 13, numFmt: 'mxn' },
        { header: 'Com. Internacional', width: 15, numFmt: 'mxn' },
        { header: 'IVA Internacional', width: 15, numFmt: 'mxn' },
        { header: 'Dispersión MCEB', width: 18, numFmt: 'mxn' },
        { header: 'Banca Telematic', width: 15, numFmt: 'mxn' },
        { header: 'IVA banca', width: 13, numFmt: 'mxn' },
      ],
      rows,
      total,
    }],
  });
}

async function enviarContabilidad({ req, anio, mes, semanas, esMensual, semanaN }) {
  if (!sesEnabled()) throw new Error('ses_no_configurado');
  const destRaw = (await db.query("select email,email_cifrado,nombre,nombre_cifrado,tipo from destinatarios_contabilidad where activo=true")).rows;
  const dest = destRaw.map(d => ({ email: descifraTexto(d.email_cifrado, d.email), nombre: descifraTexto(d.nombre_cifrado, d.nombre), tipo: d.tipo }));
  if (!dest.length) throw new Error('sin_destinatarios');
  const fmt = d => d.nombre ? `"${d.nombre}" <${d.email}>` : d.email;
  const to  = dest.filter(d => (d.tipo || 'to') === 'to').map(fmt);
  const cc  = dest.filter(d => (d.tipo || 'to') === 'cc').map(fmt);
  const bcc = dest.filter(d => (d.tipo || 'to') === 'bcc').map(fmt);
  if (!to.length) throw new Error('sin_to');
  const { subject, html } = armarInformeContableHTML({ anio, mes, semanas, esMensual });
  const logoBuf = require('fs').readFileSync(path.join(__dirname, 'public', 'logo.png'));
  const inlineImages = [{ cid: 'polipay-logo', filename: 'polipay-logo.png', contentType: 'image/png', content: logoBuf }];
  let attachments;
  if (esMensual) {
    // 4 hojas — una por semana
    attachments = [];
    for (const s of semanas) {
      const buf = await armarAdjuntoContable(s.desde, s.hasta);
      attachments.push({ filename: `registro_contable_semana_${s.semana}_${s.desde}_a_${s.hasta}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', content: buf });
    }
  } else {
    const s = semanas[0];
    const buf = await armarAdjuntoContable(s.desde, s.hasta);
    attachments = [{ filename: `registro_contable_${s.desde}_a_${s.hasta}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', content: buf }];
  }
  const messageId = await sendSES({ to, cc, bcc, subject, html, attachments, inlineImages });
  // Persistir estado
  if (!esMensual) {
    const s = semanas[0];
    await db.query(`insert into cortes_contables(anio, mes, semana, periodo_desde, periodo_hasta, com_mceb, iva_com_mceb, banca_telematic, iva_banca, disp_total, total_facturar, estado, enviado_at, enviado_por, message_id)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'Enviado',now(),$12,$13)
      on conflict(anio,mes,semana) do update set com_mceb=excluded.com_mceb, iva_com_mceb=excluded.iva_com_mceb, banca_telematic=excluded.banca_telematic, iva_banca=excluded.iva_banca, disp_total=excluded.disp_total, total_facturar=excluded.total_facturar, estado='Enviado', enviado_at=now(), enviado_por=excluded.enviado_por, message_id=excluded.message_id`,
      [anio, mes, semanaN, s.desde, s.hasta, s.totales.com_mceb, s.totales.iva_com_mceb, s.totales.banca_telematic, s.totales.iva_banca, s.totales.disp_total, s.totales.total_facturar, req.user.nombre, messageId]);
  }
  return { ok: true, enviados: dest.length, messageId };
}

app.post('/api/contabilidad/enviar', auth, requiereRol('admin', 'tesoreria', 'bancos'), async (req, res) => {
  if (!dbReady(res)) return;
  const { anio, mes, semana } = req.body || {};
  if (!anio || !mes || !semana) return res.status(400).json({ error: 'anio_mes_semana' });
  const s = semanasDelMes(anio, mes).find(x => x.semana === Number(semana));
  if (!s) return res.status(400).json({ error: 'semana_invalida' });
  try {
    const totales = await computeSemanaContable(s.desde, s.hasta);
    const r = await enviarContabilidad({ req, anio, mes, semanas: [{ ...s, totales, periodo: `${Number(s.desde.slice(8,10))} – ${Number(s.hasta.slice(8,10))} ${nombreMes(mes).toUpperCase()} ${anio}` }], esMensual: false, semanaN: s.semana });
    await bit(req, 'contabilidad_enviar', `SEMANA ${s.semana} ${anio}-${mes}`, { resource_type: 'contable', resource_id: `${anio}-${mes}-${s.semana}` });
    res.json(r);
  } catch (e) { res.status(500).json({ error: e.message, mensaje: e.message }); }
});
app.post('/api/contabilidad/enviar-mensual', auth, requiereRol('admin', 'tesoreria', 'bancos'), async (req, res) => {
  if (!dbReady(res)) return;
  const { anio, mes } = req.body || {};
  if (!anio || !mes) return res.status(400).json({ error: 'anio_mes' });
  try {
    const arr = [];
    for (const s of semanasDelMes(anio, mes)) {
      const totales = await computeSemanaContable(s.desde, s.hasta);
      arr.push({ ...s, totales, periodo: `${Number(s.desde.slice(8,10))} – ${Number(s.hasta.slice(8,10))} ${nombreMes(mes).toUpperCase()} ${anio}` });
    }
    const r = await enviarContabilidad({ req, anio, mes, semanas: arr, esMensual: true });
    await bit(req, 'contabilidad_enviar_mensual', `${anio}-${mes}`, { resource_type: 'contable', resource_id: `${anio}-${mes}` });
    res.json(r);
  } catch (e) { res.status(500).json({ error: e.message, mensaje: e.message }); }
});

/* --- Destinatarios de contabilidad --- */
app.get('/api/destinatarios-contabilidad', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const rows = (await db.query('select * from destinatarios_contabilidad order by activo desc, email')).rows;
  res.json(rows.map(d => ({ ...d, email: descifraTexto(d.email_cifrado, d.email), nombre: descifraTexto(d.nombre_cifrado, d.nombre) })));
});
app.post('/api/destinatarios-contabilidad', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const b = req.body || {};
  const email = String(b.email || '').trim().toLowerCase();
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'email_invalido' });
  const tipo = ['to', 'cc', 'bcc'].includes(String(b.tipo || '').toLowerCase()) ? String(b.tipo).toLowerCase() : 'to';
  const nombreD = String(b.nombre || '').trim();
  const eHash = C.hmacEmail(email), eCif = C.encrypt(email), nCif = C.encrypt(nombreD);
  if (b.id) {
    await db.query('update destinatarios_contabilidad set email=$1,nombre=$2,tipo=$3,activo=$4,email_hash=$5,email_cifrado=$6,nombre_cifrado=$7 where id=$8', [email, nombreD, tipo, !!b.activo, eHash, eCif, nCif, b.id]);
  } else {
    await db.query('insert into destinatarios_contabilidad(email,nombre,tipo,activo,creado_por,email_hash,email_cifrado,nombre_cifrado) values($1,$2,$3,$4,$5,$6,$7,$8) on conflict(email_hash) do update set nombre=excluded.nombre, tipo=excluded.tipo, activo=excluded.activo, email_cifrado=excluded.email_cifrado, nombre_cifrado=excluded.nombre_cifrado',
      [email, nombreD, tipo, b.activo !== false, req.user.nombre, eHash, eCif, nCif]);
  }
  await bit(req, b.id ? 'destinatario_contab_editar' : 'destinatario_contab_alta', `${email} (${tipo})`, { resource_type: 'destinatario_contab', resource_id: b.id });
  res.json({ ok: true });
});
app.delete('/api/destinatarios-contabilidad/:id', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  await db.query('delete from destinatarios_contabilidad where id=$1', [parseInt(req.params.id, 10)]);
  await bit(req, 'destinatario_contab_baja', '', { resource_type: 'destinatario_contab', resource_id: req.params.id });
  res.json({ ok: true });
});

/* ============================================================================
   CONTRACARGOS — Sección Operación → Contracargos.
   Se suben los reportes de "contracargos a retener" que ya genera el sistema
   externo. Cada reporte se guarda con su cargado_en_fecha (default: hoy MX,
   editable). El corte requiere que exista al menos una carga (aunque venga
   con 0 renglones) para su fecha.
   ========================================================================= */
function bloqueFromMarca(m) {
  const s = E.normStr(m || '');
  return (s === 'amex' || s === 'american express' || s === 'americanexpress' || s === 'ax') ? 'AMEX' : 'DOM';
}
function limpiaGrupo(g) {
  return String(g || '').replace(/^(grupo|group)\s+/i, '').trim();
}
// Homologa el nombre del grupo contra el catálogo `grupos` para que coincida
// exactamente con el nombre_cliente registrado (case-insensitive + sin acentos).
// Así el corte no truena por diferencia de mayúsculas/acentos entre el nombre
// que viene en el reporte y el que está capturado en el catálogo.
let _cacheGrupos = null, _cacheGruposTs = 0;
async function _grupos() {
  const ahora = Date.now();
  if (_cacheGrupos && (ahora - _cacheGruposTs) < 30000) return _cacheGrupos;
  const rows = (await db.query('select id_grupo, nombre_cliente from grupos')).rows;
  _cacheGrupos = rows;
  _cacheGruposTs = ahora;
  return rows;
}
function _keyNorm(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}
async function homologarGrupo(nombreRecibido) {
  const limpio = limpiaGrupo(nombreRecibido);
  if (!limpio) return '';
  const key = _keyNorm(limpio);
  const grupos = await _grupos();
  const match = grupos.find(g => _keyNorm(g.nombre_cliente) === key);
  return match ? match.nombre_cliente : limpio;
}
async function getContracargoResumen(fecha) {
  const rep = (await db.query('select * from contracargos_reporte_dia where fecha=$1', [fecha])).rows[0];
  const items = (await db.query('select * from contracargos where cargado_en_fecha=$1 order by id', [fecha])).rows
    .map(x => ({ ...x, monto: Number(x.monto) }));
  return { fecha, reporte: rep || null, items };
}
app.get('/api/contracargos', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const fecha = req.query.fecha; if (!fecha) return res.status(400).json({ error: 'fecha' });
  res.json(await getContracargoResumen(fecha));
});
// Descarga XLSX del reporte del día en el MISMO formato del archivo original
// (mismo layout que se sube, para editar y reimportar sin fricción).
app.get('/api/contracargos/xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const fecha = req.query.fecha;
  if (!fecha || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return res.status(400).json({ error: 'fecha' });
  const { items } = await getContracargoResumen(fecha);
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Polipay POS Settlement';
  const ws = wb.addWorksheet('Contracargos a retener');
  // Anchos de columna (18)
  ws.columns = [
    { width: 14 }, { width: 14 }, { width: 12 }, { width: 26 }, { width: 22 }, { width: 12 },
    { width: 12 }, { width: 12 }, { width: 20 }, { width: 14 }, { width: 8 }, { width: 12 },
    { width: 14 }, { width: 10 }, { width: 14 }, { width: 12 }, { width: 18 }, { width: 12 },
  ];
  // F1: título
  const r1 = ws.addRow([`Reporte de contracargos a retener — ${fecha}`]);
  ws.mergeCells(1, 1, 1, 18);
  r1.getCell(1).font = { bold: true, size: 12, color: { argb: 'FF051B3B' } };
  // F2: rango (día previo inclusive → día del reporte exclusivo, T-1 estándar)
  const d = new Date(fecha + 'T00:00:00');
  const prev = new Date(d); prev.setDate(prev.getDate() - 3);
  const rangeMsg = `Registros del ${prev.toISOString().slice(0,10)} (inclusive) al ${fecha} (exclusivo)`;
  const r2 = ws.addRow([rangeMsg]);
  ws.mergeCells(2, 1, 2, 18);
  r2.getCell(1).font = { size: 9, color: { argb: 'FF667085' } };
  // F3: vacía
  ws.addRow([]);
  // F4: headers
  const headers = ['Folio','Fecha registro','Afiliación','Comercio','Grupo de cliente','Marca','Canal','Código razón','Categoría','Monto a retener','Moneda','Ticket','Autorización','Últimos 4','Caso / ARN','Fecha CBK','Límite representment','Estado'];
  const r4 = ws.addRow(headers);
  r4.eachCell(c => {
    c.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF3083F4' } };
    c.alignment = { horizontal: 'center', vertical: 'middle' };
  });
  // Datos
  let total = 0;
  for (const it of items) {
    const monto = Number(it.monto) || 0;
    total += monto;
    ws.addRow([
      it.origen_folio || '',
      it.fecha_registro || '',
      it.numero_afiliacion || '',
      it.comercio || '',
      it.grupo_cliente || '',
      it.marca || '',
      it.canal || '',
      it.codigo_razon || '',
      it.categoria || '',
      monto,
      it.moneda || 'MXN',
      it.ticket || '',
      it.autorizacion || '',
      it.ultimos_4 || '',
      it.caso_arn || '',
      it.fecha_cbk || '',
      it.limite_representment || '',
      it.estado_origen || '',
    ]);
  }
  // Fila TOTAL (col I "TOTAL" · col J monto sumado)
  const rt = ws.addRow([]);
  rt.getCell(9).value = 'TOTAL';
  rt.getCell(9).font = { bold: true };
  rt.getCell(10).value = Number(total.toFixed(2));
  rt.getCell(10).font = { bold: true };
  // Formato moneda en col J
  ws.getColumn(10).numFmt = '#,##0.00';
  const buf = await wb.xlsx.writeBuffer();
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="Contracargos_a_Retener_${fecha}.xlsx"`);
  res.end(Buffer.from(buf));
});

app.get('/api/contracargos/dias', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const rows = (await db.query('select r.fecha::text as fecha, r.n_contracargos, r.monto_total, r.cargado_por, r.cargado_at, (select count(*)::int from contracargos c where c.cargado_en_fecha=r.fecha and c.estatus=\'Pendiente\') as pendientes, (select count(*)::int from contracargos c where c.cargado_en_fecha=r.fecha and c.estatus=\'Aplicado\') as aplicados from contracargos_reporte_dia r order by r.fecha desc')).rows;
  res.json(rows);
});
// NOTA: la ruta GET /api/contracargos/huerfanos vive más abajo, junto al resto
// de endpoints de contracargos, y ahora lee del ledger (comercio_ledger_cargos)
// en vez de agrupar por `cargado_en_fecha` — con el ledger ya no hay "huérfanos
// por fecha pasada", solo cargos con saldo pendiente que el próximo corte retoma.
// (Antes había DOS registros de esta misma ruta — el de aquí siempre ganaba y
// dejaba muerto al de abajo; se quitó ese duplicado.)
// Ingesta del reporte (multipart: archivo + fecha)
// Extraído a función nombrada para poder reusarlo desde el endpoint unificado
// /api/retenciones/ingesta (detecta el formato del archivo y llama aquí o a
// handleIngestaFinanciamientos según corresponda).
async function handleIngestaContracargos(req, res) {
  if (!dbReady(res)) return;
  const fecha = (req.body && req.body.fecha) || null;
  if (!fecha || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return res.status(400).json({ error: 'fecha' });
  if (!req.file) return res.status(400).json({ error: 'archivo' });
  // Leer el buffer con SheetJS directamente (encabezados en fila 4, no aoaToObjects estándar)
  const XLSXlib = require('xlsx');
  const wb = XLSXlib.read(req.file.buffer, { type: 'buffer', cellDates: true });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const aoa = XLSXlib.utils.sheet_to_json(ws, { header: 1, defval: '', raw: true });
  // Buscar la fila del header (que contiene "Folio")
  let hdrRow = -1;
  for (let i = 0; i < Math.min(aoa.length, 10); i++) {
    if (aoa[i] && aoa[i].some(v => String(v || '').trim().toLowerCase() === 'folio')) { hdrRow = i; break; }
  }
  if (hdrRow < 0) return res.status(400).json({ error: 'formato_reporte' });
  const head = aoa[hdrRow].map(h => E.normStr(h).replace(/\s+/g, ' '));
  const col = name => head.indexOf(E.normStr(name).replace(/\s+/g, ' '));
  const iFolio = col('Folio'), iFecReg = col('Fecha registro'), iAfil = col('Afiliación'), iComercio = col('Comercio'),
        iGrupo = col('Grupo de cliente'), iMarca = col('Marca'), iCanal = col('Canal'), iCodRazon = col('Código razón'),
        iCat = col('Categoría'), iMonto = col('Monto a retener'), iMoneda = col('Moneda'), iTicket = col('Ticket'),
        iAut = col('Autorización'), iU4 = col('Últimos 4'), iCaso = col('Caso / ARN'), iFecCbk = col('Fecha CBK'),
        iLim = col('Límite representment'), iEstado = col('Estado');
  const filas = [];
  // Precarga catálogo de grupos para homologar nombres.
  _cacheGrupos = null;  // fuerza refresh
  await _grupos();
  const grupoNoMatch = new Set();  // grupos que no encontraron match exacto en catálogo
  for (let i = hdrRow + 1; i < aoa.length; i++) {
    const r = aoa[i]; if (!r) continue;
    const folio = String(r[iFolio] || '').trim();
    if (!folio || folio.toLowerCase() === 'total') continue;
    if (!/^cb/i.test(folio)) continue;
    const monto = E.parseMonto(iMonto >= 0 ? r[iMonto] : 0);
    const marca = String(r[iMarca] || '').trim().toUpperCase();
    const grupoRaw = limpiaGrupo(r[iGrupo] || '');
    const grupoCanon = await homologarGrupo(grupoRaw);
    if (grupoRaw && grupoCanon === grupoRaw && !_cacheGrupos.find(g => _keyNorm(g.nombre_cliente) === _keyNorm(grupoRaw))) {
      grupoNoMatch.add(grupoRaw);
    }
    filas.push({
      folio, fecha_registro: String(r[iFecReg] || ''), afil: String(r[iAfil] || '').replace(/\D/g, ''),
      comercio: String(r[iComercio] || ''), grupo: grupoCanon, marca,
      bloque: bloqueFromMarca(marca), canal: String(r[iCanal] || ''), codigo_razon: String(r[iCodRazon] || ''),
      categoria: String(r[iCat] || ''), monto, moneda: String(r[iMoneda] || ''),
      ticket: String(r[iTicket] || ''), aut: String(r[iAut] || ''), u4: String(r[iU4] || ''),
      caso: String(r[iCaso] || ''), fecha_cbk: String(r[iFecCbk] || ''), limite: String(r[iLim] || ''),
      estado: String(r[iEstado] || ''),
    });
  }
  // Upsert reporte-del-día (constancia)
  const total = filas.reduce((s, f) => s + f.monto, 0);
  // Dual-write: bytea claro + bytea cifrado (mismo Buffer, cifrado por lib/crypto).
  const archivoCif = C.ready() ? Buffer.from(C.encrypt(req.file.buffer), 'utf8') : null;
  await db.query(
    `insert into contracargos_reporte_dia(fecha,n_contracargos,monto_total,archivo_origen,archivo_bytes,archivo_bytes_cifrado,archivo_mime,cargado_por,cargado_at)
     values($1,$2,$3,$4,$5,$6,$7,$8,now())
     on conflict (fecha) do update set n_contracargos=excluded.n_contracargos, monto_total=excluded.monto_total, archivo_origen=excluded.archivo_origen, archivo_bytes=excluded.archivo_bytes, archivo_bytes_cifrado=excluded.archivo_bytes_cifrado, archivo_mime=excluded.archivo_mime, cargado_por=excluded.cargado_por, cargado_at=now()`,
    [fecha, filas.length, E.round2(total), req.file.originalname || '', req.file.buffer, archivoCif, req.file.mimetype || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', req.user.nombre]
  );
  // Upsert contracargos por origen_folio
  let insertados = 0, actualizados = 0, ignorados = 0;
  for (const f of filas) {
    // Si ya está Aplicado, no toca (avisa)
    const exist = (await db.query('select estatus from contracargos where origen_folio=$1', [f.folio])).rows[0];
    if (exist && exist.estatus === 'Aplicado') { ignorados++; continue; }
    const cols = ['origen_folio', 'cargado_en_fecha', 'fecha_registro', 'numero_afiliacion', 'comercio', 'grupo_cliente', 'marca', 'bloque', 'canal', 'codigo_razon', 'categoria', 'monto', 'moneda', 'ticket', 'autorizacion', 'ultimos_4', 'ultimos_4_cifrada', 'caso_arn', 'fecha_cbk', 'limite_representment', 'estado_origen', 'archivo_origen', 'creado_por', 'ledger_origen'];
    const vals = [f.folio, fecha, f.fecha_registro, f.afil, f.comercio, f.grupo, f.marca, f.bloque, f.canal, f.codigo_razon, f.categoria, f.monto, f.moneda, f.ticket, f.aut, f.u4, C.encrypt(f.u4), f.caso, f.fecha_cbk, f.limite, f.estado, req.file.originalname || '', req.user.nombre, 'reporte_xlsx'];
    if (exist) {
      const sets = cols.slice(1).map((c, i) => c + '=$' + (i + 2)).join(',');
      await db.query('update contracargos set ' + sets + ' where origen_folio=$1', vals);
      actualizados++;
    } else {
      const ph = cols.map((_, i) => '$' + (i + 1)).join(',');
      await db.query('insert into contracargos(' + cols.join(',') + ') values(' + ph + ')', vals);
      insertados++;
    }
    // LEDGER: dual-write. `fecha` (la del reporte) queda como piso de cobro —
    // no cobrar antes de ese día — pero ya NO expira si el corte de ese día
    // ya existía: el ledger lo cobra en el siguiente corte que tenga bolsa.
    await L.registrarCargo(db, {
      origen: 'reporte_xlsx', origen_ref: f.folio,
      numero_afiliacion: f.afil, grupo_cliente: f.grupo, bloque: f.bloque,
      tipo: 'contracargo', monto: f.monto, fecha_retencion_desde: fecha,
      snapshot_correo: { grupo: f.grupo, afil: f.afil, marca: f.marca, monto: f.monto, motivo: f.categoria, codigo_razon: f.codigo_razon, canal: f.canal },
      creado_por: req.user.nombre,
    });
  }
  await bit(req, 'contracargos', `carga ${fecha}: ${insertados} nuevos, ${actualizados} actualizados, ${ignorados} ya aplicados (total ${filas.length}, monto ${E.round2(total)})`);
  const grupos_sin_match = [...grupoNoMatch];
  res.json({ tipo_detectado: 'contracargos', fecha, filas: filas.length, insertados, actualizados, ignorados, monto_total: E.round2(total), grupos_sin_match });
}
app.post('/api/contracargos/ingesta', auth, requiereRol('admin', 'operador'), upload.single('archivo'), validaArchivo, handleIngestaContracargos);

// Diagnóstico: por qué los contracargos de una fecha no se aplican al corte.
//   Cruza los contracargos Pendientes de la fecha con las transacciones del mismo día
//   por (grupo_cliente normalizado, numero_afiliacion) y reporta cuáles matchean.
// Diagnóstico ledger-aware: para la fecha de un corte, muestra TODOS los
// cargos con saldo pendiente y si son "cobrables hoy" (ya llegaron a su piso
// de fecha Y la afiliación tiene transacciones aprobadas ese día). Ya NO
// depende de homologar el nombre del grupo — el ledger matchea solo por
// número de afiliación, así que un "Grupo SFI" mal escrito no es un motivo
// de bloqueo aquí (sí puede seguir siendo un problema de display/catálogo,
// pero no le impide cobrarse).
// Nota: "cobrable hoy" no garantiza que se cubra COMPLETO — si la bolsa del
// bloque no alcanza, se aplica lo que quepa y el resto sigue pendiente para
// el siguiente corte (nunca se pierde).
app.get('/api/contracargos/diagnostico', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const fecha = req.query.fecha;
  if (!fecha || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return res.status(400).json({ error: 'fecha' });
  const txAfils = new Set((await db.query(
    "select distinct numero_afiliacion from transacciones where fecha_liq=$1 and upper(estatus)='APROBADO'",
    [fecha]
  )).rows.map(r => String(r.numero_afiliacion)));
  const cargos = (await db.query(`
    select id, origen_ref as folio, grupo_cliente as grupo, numero_afiliacion as afil, bloque, tipo,
           (monto_original - monto_retenido) as monto, estatus,
           fecha_retencion_desde::text as fecha_retencion_desde
      from comercio_ledger_cargos
     where estatus in ('Pendiente','Parcial')
     order by creado_at asc
  `)).rows;
  const detalle = cargos.map(c => {
    const alcanzoPiso = !c.fecha_retencion_desde || c.fecha_retencion_desde <= fecha;
    const hayTx = txAfils.has(String(c.afil));
    const matchea = alcanzoPiso && hayTx;
    let motivo = null;
    if (!alcanzoPiso) motivo = `piso de cobro ${c.fecha_retencion_desde} (aún no llega)`;
    else if (!hayTx) motivo = 'sin transacciones aprobadas ese día para esta afiliación — se retomará cuando las haya, sin fecha límite';
    return { id: c.id, folio: c.folio, grupo: c.grupo, afil: c.afil, bloque: c.bloque, monto: Number(c.monto), estatus: c.estatus, matchea, motivo };
  });
  const pendientes = detalle.length;
  const matcheables = detalle.filter(d => d.matchea).length;
  res.json({
    fecha, total_contracargos: pendientes, pendientes, matcheables,
    no_matchean: pendientes - matcheables,
    transacciones_del_dia: txAfils.size,
    detalle,
  });
});

// Re-homologa el grupo_cliente de todos los contracargos Pendientes contra el catálogo grupos.
// Útil cuando ya tenías contracargos cargados y ahora quieres normalizarlos sin borrar y resubir.
app.post('/api/contracargos/homologar-grupos', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const rows = (await db.query("select id, grupo_cliente from contracargos where estatus='Pendiente'")).rows;
  _cacheGrupos = null;
  await _grupos();
  let cambios = 0;
  const sinMatch = new Set();
  for (const r of rows) {
    const canon = await homologarGrupo(r.grupo_cliente || '');
    if (canon && canon !== r.grupo_cliente) {
      await db.query('update contracargos set grupo_cliente=$1 where id=$2', [canon, r.id]);
      cambios++;
    }
    if (r.grupo_cliente && !_cacheGrupos.find(g => _keyNorm(g.nombre_cliente) === _keyNorm(r.grupo_cliente))) {
      sinMatch.add(r.grupo_cliente);
    }
  }
  await bit(req, 'contracargos', `homologacion ${cambios} filas renombradas · ${sinMatch.size} grupos sin match`);
  res.json({ ok: true, revisados: rows.length, cambios, grupos_sin_match: [...sinMatch] });
});

app.delete('/api/contracargos/:id', auth, requiereRol('admin', 'operador'), async (req, res) => {
  if (!dbReady(res)) return;
  const id = parseInt(req.params.id, 10);
  const c = (await db.query('select estatus, origen_folio, ledger_origen from contracargos where id=$1', [id])).rows[0];
  if (!c) return res.status(404).json({ error: 'no_existe' });
  if (c.estatus === 'Aplicado') return res.status(409).json({ error: 'ya_aplicado' });
  await db.query('delete from contracargos where id=$1', [id]);
  // Cancela el saldo pendiente en el ledger también (fuente de verdad del corte).
  // `ledger_origen` se guarda explícito desde el alta — el prefijo del folio NO
  // sirve para inferirlo (un folio real de reporte también puede empezar "CB-").
  const origen = c.ledger_origen || (String(c.origen_folio || '').startsWith('MAN-') ? 'manual' : 'reporte_xlsx');
  await L.cancelarCargo(db, { origen, origen_ref: c.origen_folio, motivo: 'eliminado desde UI Contracargos' });
  await bit(req, 'contracargos', `eliminó contracargo #${id}`);
  res.json({ ok: true });
});

// Registro MANUAL de un contracargo. Con el ledger, la fecha ya NO se "mueve"
// a un día sin corte generado — es simplemente el piso a partir del cual se
// puede empezar a cobrar; si el corte de ese día (u otro) no alcanza a
// cubrirlo, el ledger lo retoma automáticamente en el siguiente.
app.post('/api/contracargos', auth, requiereRol('admin', 'operador'), async (req, res) => {
  if (!dbReady(res)) return;
  const b = req.body || {};
  const grupoRaw = String(b.grupo_cliente || '').trim();
  const afil = String(b.numero_afiliacion || '').trim();
  const bloque = String(b.bloque || '').toUpperCase();
  const monto = Number(b.monto);
  const fechaIso = String(b.cargado_en_fecha || '').slice(0, 10);
  if (!grupoRaw) return res.status(400).json({ error: 'grupo_requerido' });
  if (!afil) return res.status(400).json({ error: 'afiliacion_requerida' });
  if (!['DOM', 'AMEX'].includes(bloque)) return res.status(400).json({ error: 'bloque_invalido', validos: ['DOM', 'AMEX'] });
  if (!monto || monto <= 0) return res.status(400).json({ error: 'monto_invalido' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fechaIso)) return res.status(400).json({ error: 'fecha_invalida' });

  // Homologar contra catálogo (mismo criterio que carga masiva)
  const grupoCanon = await homologarGrupo(grupoRaw) || grupoRaw;

  // Folio único manual: MAN-YYYY-NNNN
  const y = new Date().getFullYear();
  const r = await db.query("select coalesce(max(cast(substring(origen_folio from 10) as integer)), 0) as m from contracargos where origen_folio like $1", [`MAN-${y}-%`]);
  const folio = 'MAN-' + y + '-' + String((r.rows[0].m || 0) + 1).padStart(6, '0');

  const row = (await db.query(`
    insert into contracargos(
      origen_folio, cargado_en_fecha, fecha_registro, numero_afiliacion, comercio,
      grupo_cliente, marca, bloque, monto, moneda, estatus, creado_por, archivo_origen,
      codigo_razon, categoria, ledger_origen
    ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'Pendiente',$11,'manual',$12,$13,'manual')
    returning id
  `, [folio, fechaIso, new Date().toISOString().slice(0, 10), afil, b.comercio || grupoCanon,
      grupoCanon, b.marca || (bloque === 'AMEX' ? 'AMEX' : 'VISA'), bloque, monto, b.moneda || 'MXN',
      req.user.nombre || req.user.email, b.codigo_razon || 'MANUAL', b.categoria || 'Manual'])).rows[0];

  // LEDGER: fuente de verdad para el corte. fecha_retencion_desde=fechaIso
  // (piso, no techo — nunca expira si no se cobra ese día).
  await L.registrarCargo(db, {
    origen: 'manual', origen_ref: folio,
    numero_afiliacion: afil, grupo_cliente: grupoCanon, bloque,
    tipo: 'contracargo', monto, fecha_retencion_desde: fechaIso,
    snapshot_correo: { grupo: grupoCanon, afil, marca: b.marca || (bloque === 'AMEX' ? 'AMEX' : 'VISA'), monto, motivo: b.categoria || 'Manual', codigo_razon: b.codigo_razon || 'MANUAL' },
    creado_por: req.user.nombre || req.user.email,
  });

  await bit(req, 'contracargos', `alta manual ${folio} ${grupoCanon}/${afil} ${bloque} $${monto} · piso ${fechaIso}`);
  res.json({ ok: true, id: row.id, folio, cargado_en_fecha: fechaIso });
});

// Posponer el piso de cobro ("no cobrar antes de") de un contracargo Pendiente.
// Con el ledger esto YA NO es necesario para que se cobre (el ledger reintenta
// solo en cada corte) — sirve solo para dar más plazo antes del primer intento.
app.patch('/api/contracargos/:id/reprogramar', auth, requiereRol('admin', 'operador'), async (req, res) => {
  if (!dbReady(res)) return;
  const id = parseInt(req.params.id, 10);
  const nuevaIso = String((req.body || {}).cargado_en_fecha || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(nuevaIso)) return res.status(400).json({ error: 'fecha_invalida' });
  const c = (await db.query('select id, estatus, cargado_en_fecha::text as prev, origen_folio, ledger_origen from contracargos where id=$1', [id])).rows[0];
  if (!c) return res.status(404).json({ error: 'no_existe' });
  if (c.estatus === 'Aplicado') return res.status(409).json({ error: 'ya_aplicado', mensaje: 'No se puede reprogramar un contracargo ya aplicado a un corte.' });
  if (c.estatus === 'Cancelado') return res.status(409).json({ error: 'cancelado', mensaje: 'Este contracargo está cancelado; recuperalo desde Disputas antes de reprogramar.' });
  await db.query("update contracargos set cargado_en_fecha=$1 where id=$2", [nuevaIso, id]);
  // `ledger_origen` guardado explícito — ver nota en DELETE /api/contracargos/:id.
  const origen = c.ledger_origen || (String(c.origen_folio || '').startsWith('MAN-') ? 'manual' : 'reporte_xlsx');
  await db.query("update comercio_ledger_cargos set fecha_retencion_desde=$1, actualizado_at=now() where origen=$2 and origen_ref=$3 and estatus in ('Pendiente','Parcial')", [nuevaIso, origen, c.origen_folio]);
  await bit(req, 'contracargos', `pospuso piso de cobro de ${c.origen_folio || '#' + id}: ${c.prev} → ${nuevaIso}`);
  res.json({ ok: true, id, cargado_en_fecha: nuevaIso });
});

// Resync masivo Disputas→Contracargos. Recorre los CBs activos con fecha_retencion
// y crea/actualiza el contracargo correspondiente. Útil al poblar la tabla la
// primera vez, o al recuperarse de un downtime del puente.
app.post('/api/contracargos/resync-disputas', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  let cbs = [];
  try {
    cbs = (await db.query(`
      select id from disputa.chargebacks
       where archivado = false
         and status not in ('CANCELLED','EXPIRED','WON')
         and fecha_retencion is not null
    `)).rows;
  } catch (_e) { return res.status(503).json({ error: 'schema_disputa_no_listo' }); }
  const feriados = await getFeriados();
  let creados = 0, actualizados = 0, sin_cambio = 0, errores = 0;
  for (const r of cbs) {
    try {
      const out = await CCS.syncCbAContracargos(db, r.id, { crypto: C, feriados, actor: req.user.nombre });
      if (out.accion === 'creado') creados++;
      else if (out.accion === 'actualizado') actualizados++;
      else sin_cambio++;
    } catch (_e) { errores++; }
  }
  await bit(req, 'contracargos', `resync-disputas: ${creados} creados, ${actualizados} actualizados, ${sin_cambio} sin cambio, ${errores} errores`);
  res.json({ ok: true, revisados: cbs.length, creados, actualizados, sin_cambio, errores });
});

// Cargos del ledger que siguen con saldo pendiente (Pendiente o Parcial), sin
// importar la fecha — ya no son "huérfanos perdidos": el ledger los retoma
// automáticamente en cada corte hasta agotarlos. El endpoint conserva el
// nombre por compatibilidad con la UI existente.
app.get('/api/contracargos/huerfanos', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const rows = (await db.query(`
    select id, origen, origen_ref as origen_folio, grupo_cliente, numero_afiliacion,
           bloque, tipo, monto_original, monto_retenido,
           (monto_original - monto_retenido) as monto,
           estatus, fecha_retencion_desde::text as cargado_en_fecha,
           snapshot_correo
      from comercio_ledger_cargos
     where estatus in ('Pendiente','Parcial')
     order by creado_at asc, id asc
  `)).rows.map(r => ({ ...r, monto: Number(r.monto), monto_original: Number(r.monto_original), monto_retenido: Number(r.monto_retenido) }));
  res.json({ total: rows.length, total_monto: E.round2(rows.reduce((s, r) => s + r.monto, 0)), filas: rows });
});

// Vista completa del ledger (todos los estatus) para verificar en local que
// el FIFO/aplicación parcial funciona como se espera. ?estatus= filtra.
app.get('/api/ledger', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const f = req.query || {};
  const conds = [], vals = [];
  if (f.estatus) { vals.push(String(f.estatus)); conds.push(`estatus=$${vals.length}`); }
  if (f.afil)    { vals.push(String(f.afil));    conds.push(`numero_afiliacion=$${vals.length}`); }
  const where = conds.length ? ' where ' + conds.join(' and ') : '';
  const rows = (await db.query(`
    select id, origen, origen_ref, numero_afiliacion, grupo_cliente, bloque, tipo,
           monto_original, monto_retenido, (monto_original - monto_retenido) as monto_pendiente,
           estatus, fecha_retencion_desde::text as fecha_retencion_desde,
           creado_at, actualizado_at
      from comercio_ledger_cargos${where}
     order by creado_at desc, id desc limit 2000
  `, vals)).rows.map(r => ({ ...r, monto_original: Number(r.monto_original), monto_retenido: Number(r.monto_retenido), monto_pendiente: Number(r.monto_pendiente) }));
  const aplicaciones = rows.length
    ? (await db.query('select cargo_id, corte_id, monto_aplicado, bloque from corte_aplicaciones where cargo_id = any($1::int[]) order by creado_at', [rows.map(r => r.id)])).rows
    : [];
  res.json({ total: rows.length, filas: rows, aplicaciones });
});

// Backlog = cargos Pendiente/Parcial cuyo piso de cobro (o fecha de alta, si
// no tiene piso) es ANTERIOR a `antes_de`. Solo lectura — no cambia nada.
// Úsalo para revisar qué se congelaría ANTES de confirmar con el POST de abajo.
app.get('/api/ledger/backlog', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const antesDe = String(req.query.antes_de || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(antesDe)) return res.status(400).json({ error: 'antes_de_requerido', mensaje: 'Pasa ?antes_de=YYYY-MM-DD' });
  const resultado = await L.listarBacklog(db, antesDe);
  res.json(resultado);
});

// Congela (Cancelado) el backlog anterior a `antes_de` — deja de sumarse
// automáticamente a los cortes futuros. No borra nada ni toca lo ya
// Aplicado; solo el saldo Pendiente/Parcial de cargos viejos. Espeja el
// Cancelado a las tablas legacy (Contracargos/Retenciones) para que esas
// vistas dejen de mostrarlos como pendientes de cobro.
app.post('/api/ledger/backlog/congelar', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const antesDe = String((req.body || {}).antes_de || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(antesDe)) return res.status(400).json({ error: 'antes_de_requerido', mensaje: 'Envía { antes_de: "YYYY-MM-DD" }' });
  const motivo = (req.body || {}).motivo || null;
  const resultado = await L.congelarBacklog(db, { antesDe, motivo, actor: req.user.nombre });
  await bit(req, 'ledger_backlog_congelar', `congeló backlog anterior a ${antesDe}: ${resultado.congelados} cargo(s) por ${resultado.monto_congelado}`);
  res.json(resultado);
});

// Reactiva (Pendiente) cargos previamente congelados, con una nueva
// fecha_retencion_desde -- el ledger los vuelve a cobrar automatico por
// FIFO a partir de esa fecha. Solo toca cargos que sigan Cancelado.
app.post('/api/ledger/backlog/reprogramar', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.map(Number).filter(Number.isFinite) : [];
  const fecha = String((req.body || {}).fecha_retencion_desde || '').slice(0, 10);
  if (!ids.length) return res.status(400).json({ error: 'ids_requeridos', mensaje: 'Envía { ids: [...], fecha_retencion_desde: "YYYY-MM-DD" }' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return res.status(400).json({ error: 'fecha_requerida', mensaje: 'Envía fecha_retencion_desde en formato YYYY-MM-DD' });
  const motivo = (req.body || {}).motivo || null;
  const resultado = await L.reprogramarCargos(db, { ids, fecha_retencion_desde: fecha, motivo, actor: req.user.nombre });
  await bit(req, 'ledger_backlog_reprogramar', `reprogramó ${resultado.reprogramados} cargo(s) a partir de ${fecha}: ${JSON.stringify(ids)}`);
  res.json(resultado);
});

// Cancela cargos específicos del ledger por id (ej. un duplicado real entre
// dos orígenes distintos del mismo contracargo). No borra historial ni toca
// lo ya Aplicado.
app.post('/api/ledger/cargos/cancelar', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.map(Number).filter(Number.isFinite) : [];
  if (!ids.length) return res.status(400).json({ error: 'ids_requeridos', mensaje: 'Envía { ids: [...], motivo? }' });
  const motivo = (req.body || {}).motivo || null;
  const resultado = await L.cancelarPorIds(db, { ids, motivo, actor: req.user.nombre });
  await bit(req, 'ledger_cargo_cancelar', `canceló ${resultado.cancelados} cargo(s) por ${resultado.monto_cancelado}: ${JSON.stringify(ids)}${motivo ? ' · motivo: ' + motivo : ''}`);
  res.json(resultado);
});

/* ============================================================================
   RETENCIONES POR FINANCIAMIENTO / REVENUE SHARE
   Se sube un layout xlsx con las retenciones del día. Al generar el corte,
   se debitan del bloque (DOM o AMEX) indicado del grupo/afiliación.
   Mismo patrón de contracargos: se puede borrar si estatus=Pendiente.
   ========================================================================= */
async function folioFIN(db) {
  const y = new Date().getFullYear();
  const r = await db.query("select coalesce(max(cast(substring(folio from 10) as integer)), 0) as m from financiamientos where folio like $1", [`FIN-${y}-%`]);
  return 'FIN-' + y + '-' + String((r.rows[0].m || 0) + 1).padStart(6, '0');
}

/* ============================================================================
   SOBRE TASA POR FINANCIAMIENTO DE TPV  (lógica en lib/sobretasa.js)
   Convenios: terminales vendidas a un grupo (o comercio) que se recuperan con una sobre tasa sumada a la tasa pactada en cada corte, + IVA, hasta cubrir
   cantidad × precio unitario. El cobro lo hace computeCorte (aparece en el desglose, el reporte por cliente, el detalle transaccional y el correo del
   corte); aquí se administran los convenios, su estado de cuenta, su reporte y los avisos.
   ========================================================================= */
const SOBRETASA_COLS = `id, folio, id_grupo, grupo_cliente, numero_afiliacion, comercio, concepto, cantidad_terminales, precio_unitario, monto_total, sobretasa, monto_cobrado, iva_cobrado, estatus,
  fecha_inicio::text as fecha_inicio, fecha_liquidada::text as fecha_liquidada, liquidada_en_corte_id, aviso_casi_at, aviso_liquidada_at, motivo_cancelacion, creado_por, creado_at`;
const sobretasaFila = r => {
  const total = Number(r.monto_total), cobrado = Number(r.monto_cobrado);
  return { ...r, id_grupo: Number(r.id_grupo), cantidad_terminales: Number(r.cantidad_terminales), precio_unitario: Number(r.precio_unitario), monto_total: total, sobretasa: Number(r.sobretasa),
    monto_cobrado: cobrado, iva_cobrado: Number(r.iva_cobrado), saldo: E.round2(Math.max(total - cobrado, 0)), avance: total > 0 ? Math.min(1, cobrado / total) : 0 };
};
// Cuánto tardaría en recuperarse al ritmo de los últimos 45 días de operación del alcance del convenio (referencia, no compromiso).
async function proyeccionSobretasa(c) {
  if (c.estatus !== 'Activa' || !(c.saldo > 0)) return null;
  const g = (await getGrupos()).find(x => Number(x.id_grupo) === Number(c.id_grupo)); if (!g) return null;
  const vals = [String(g.nombre_cliente).trim().toLowerCase()]; let extra = '';
  if (c.numero_afiliacion) { vals.push(String(c.numero_afiliacion)); extra += ` and numero_afiliacion=$${vals.length}`; }
  if (c.comercio) { vals.push(String(c.comercio).trim().toLowerCase()); extra += ` and lower(trim(comercio))=$${vals.length}`; }
  const r = (await db.query(`select coalesce(sum(monto),0) as m, count(distinct fecha_liq)::int as d from transacciones where lower(trim(cliente))=$1 and fecha_liq >= (now()::date - 45) and upper(estatus)='APROBADO'${extra}`, vals)).rows[0];
  if (!r || !r.d || !(Number(r.m) > 0)) return null;
  const diario = Number(r.m) / r.d, cobro = diario * c.sobretasa;
  return { volumen_diario: E.round2(diario), cobro_diario: E.round2(cobro), cortes_estimados: cobro > 0 ? Math.ceil(c.saldo / cobro) : null, dias_base: r.d };
}
async function movimientosSobretasa(id) {
  const rows = (await db.query(
    `select a.corte_id, c.fecha_liq_iso::text as fecha, c.estado, a.numero_afiliacion as afil, a.tasa, a.base_dom, a.base_amex, a.monto_dom, a.monto_amex, a.monto, a.iva
       from sobretasa_aplicaciones a join cortes c on c.id_corte = a.corte_id where a.sobretasa_id = $1 order by a.corte_id, a.numero_afiliacion`, [id])).rows;
  let acum = 0;
  return rows.map(r => { acum += Number(r.monto); return { corte_id: r.corte_id, fecha: r.fecha, estado: r.estado, afil: r.afil, tasa: Number(r.tasa), base: E.round2(Number(r.base_dom) + Number(r.base_amex)),
    monto: E.round2(Number(r.monto)), iva: E.round2(Number(r.iva)), acumulado: E.round2(acum) }; });
}
const sobretasaPorId = async id => { const r = (await db.query(`select ${SOBRETASA_COLS} from sobretasas where id=$1`, [id])).rows[0]; return r ? sobretasaFila(r) : null; };

// Opciones del formulario: afiliaciones del grupo y comercios que han operado con él (últimos 90 días).
app.get('/api/sobretasas/opciones', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const idGrupo = parseInt(req.query.id_grupo, 10); if (!idGrupo) return res.status(400).json({ error: 'id_grupo' });
  const g = (await getGrupos()).find(x => Number(x.id_grupo) === idGrupo); if (!g) return res.status(404).json({ error: 'no_existe' });
  const razon = new Map((await getAfiliaciones()).map(a => [String(a.numero_afiliacion), a.razon_social || '']));
  const afiliaciones = (await getAfilGrupo()).filter(a => Number(a.id_grupo) === idGrupo).map(a => ({ numero_afiliacion: String(a.numero_afiliacion), razon_social: razon.get(String(a.numero_afiliacion)) || '' }));
  const comercios = (await db.query("select distinct comercio from transacciones where lower(trim(cliente))=$1 and comercio is not null and comercio<>'' and fecha_liq >= (now()::date - 90) order by comercio limit 300", [String(g.nombre_cliente).trim().toLowerCase()])).rows.map(r => r.comercio);
  res.json({ grupo: g.nombre_cliente, afiliaciones, comercios });
});
app.get('/api/sobretasas', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const f = req.query || {}, conds = [], vals = [];
  if (f.estatus) { vals.push(String(f.estatus)); conds.push(`estatus=$${vals.length}`); }
  if (f.id_grupo) { vals.push(parseInt(f.id_grupo, 10)); conds.push(`id_grupo=$${vals.length}`); }
  const rows = (await db.query(`select ${SOBRETASA_COLS} from sobretasas${conds.length ? ' where ' + conds.join(' and ') : ''} order by (estatus='Activa') desc, id desc limit 1000`, vals)).rows.map(sobretasaFila);
  for (const r of rows) r.proyeccion = await proyeccionSobretasa(r).catch(() => null);
  const act = rows.filter(r => r.estatus === 'Activa');
  res.json({ convenios: rows, resumen: {
    activas: act.length, por_recuperar: E.round2(act.reduce((s, r) => s + r.saldo, 0)),
    cobrado: E.round2(rows.reduce((s, r) => s + r.monto_cobrado, 0)), iva_cobrado: E.round2(rows.reduce((s, r) => s + r.iva_cobrado, 0)),
    liquidadas: rows.filter(r => r.estatus === 'Liquidada').length, pausadas: rows.filter(r => r.estatus === 'Pausada').length } });
});
app.post('/api/sobretasas', auth, requiereRol('admin', 'operador'), async (req, res) => {
  if (!dbReady(res)) return;
  const n = SB.normalizar(req.body || {});
  if (!n.ok) return res.status(400).json({ error: 'datos_invalidos', mensaje: n.errores.join(' '), errores: n.errores });
  const v = n.valores;
  const g = (await getGrupos()).find(x => Number(x.id_grupo) === v.id_grupo);
  if (!g) return res.status(400).json({ error: 'grupo_no_existe', mensaje: 'Ese grupo de cliente no existe.' });
  if (v.numero_afiliacion && !(await getAfilGrupo()).some(a => Number(a.id_grupo) === v.id_grupo && String(a.numero_afiliacion) === v.numero_afiliacion))
    return res.status(400).json({ error: 'afiliacion_ajena', mensaje: 'Esa afiliación no pertenece al grupo elegido.' });
  const folio = await SB.folioNuevo(db);
  const ins = (await db.query(
    `insert into sobretasas(folio, id_grupo, grupo_cliente, numero_afiliacion, comercio, concepto, cantidad_terminales, precio_unitario, monto_total, sobretasa, fecha_inicio, creado_por)
     values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning id`,
    [folio, v.id_grupo, g.nombre_cliente, v.numero_afiliacion, v.comercio, v.concepto, v.cantidad_terminales, v.precio_unitario, v.monto_total, v.sobretasa, v.fecha_inicio, req.user.nombre])).rows[0];
  await bit(req, 'sobretasa_alta', `${folio} · ${g.nombre_cliente}${v.numero_afiliacion ? ' · afil ' + v.numero_afiliacion : ''}${v.comercio ? ' · ' + v.comercio : ''}: ${v.cantidad_terminales} terminal(es) × ${v.precio_unitario} = ${v.monto_total}, sobre tasa ${(v.sobretasa * 100).toFixed(3)} %`, { resource_type: 'sobretasa', resource_id: ins.id });
  res.json(await sobretasaPorId(ins.id));
});
// Reporte de todos los convenios (resumen + movimientos por corte). Antes de /:id para que Express no lo tome como id.
async function armarReporteSobretasa(q) {
  const conds = [], vals = [];
  if (q.estatus) { vals.push(String(q.estatus)); conds.push(`estatus=$${vals.length}`); }
  if (q.id_grupo) { vals.push(parseInt(q.id_grupo, 10)); conds.push(`id_grupo=$${vals.length}`); }
  const conv = (await db.query(`select ${SOBRETASA_COLS} from sobretasas${conds.length ? ' where ' + conds.join(' and ') : ''} order by id`, vals)).rows.map(sobretasaFila);
  const meta = X.metaCorte({ fli: null });
  const PCT = '0.000%';
  const resumen = {
    name: 'Convenios', columns: [
      { header: 'Folio', width: 18, align: 'left' }, { header: 'Grupo cliente', width: 28, align: 'left' }, { header: 'Afiliación', width: 14, align: 'left' }, { header: 'Comercio', width: 22, align: 'left' },
      { header: 'Concepto', width: 34, align: 'left' }, { header: 'Terminales', width: 11, align: 'right' }, { header: 'Precio unitario', width: 16, numFmt: 'mxn' }, { header: 'Monto a recuperar', width: 18, numFmt: 'mxn' },
      { header: 'Sobre tasa', width: 11, numFmt: PCT }, { header: 'Cobrado', width: 16, numFmt: 'mxn' }, { header: 'IVA cobrado', width: 14, numFmt: 'mxn' }, { header: 'Saldo por recuperar', width: 18, numFmt: 'mxn' },
      { header: 'Avance', width: 10, numFmt: '0%' }, { header: 'Estatus', width: 12, align: 'center' }, { header: 'Inicio', width: 12, align: 'center' }, { header: 'Liquidada', width: 12, align: 'center' },
    ],
    rows: conv.map(c => [c.folio, c.grupo_cliente || '', c.numero_afiliacion || 'Todas', c.comercio || 'Todos', c.concepto || '', c.cantidad_terminales, c.precio_unitario, c.monto_total, c.sobretasa, c.monto_cobrado, c.iva_cobrado, c.saldo, c.avance, c.estatus, c.fecha_inicio || '', c.fecha_liquidada || '']),
    total: ['TOTAL', '', '', '', '', conv.reduce((s, c) => s + c.cantidad_terminales, 0), '', E.round2(conv.reduce((s, c) => s + c.monto_total, 0)), '', E.round2(conv.reduce((s, c) => s + c.monto_cobrado, 0)),
      E.round2(conv.reduce((s, c) => s + c.iva_cobrado, 0)), E.round2(conv.reduce((s, c) => s + c.saldo, 0)), '', '', '', ''],
  };
  const movs = [];
  for (const c of conv) for (const m of await movimientosSobretasa(c.id)) movs.push([c.folio, c.grupo_cliente || '', `#${m.corte_id}`, m.fecha, m.afil, m.base, m.tasa, m.monto, m.iva, E.round2(m.monto + m.iva), m.acumulado, E.round2(c.monto_total - m.acumulado)]);
  const detalle = {
    name: 'Cobros por corte', columns: [
      { header: 'Folio', width: 18, align: 'left' }, { header: 'Grupo cliente', width: 28, align: 'left' }, { header: 'Corte', width: 9, align: 'center' }, { header: 'Fecha liq.', width: 12, align: 'center' },
      { header: 'Afiliación', width: 14, align: 'left' }, { header: 'Monto operado', width: 18, numFmt: 'mxn' }, { header: 'Sobre tasa', width: 11, numFmt: PCT }, { header: 'Sobre tasa cobrada', width: 18, numFmt: 'mxn' },
      { header: 'IVA', width: 14, numFmt: 'mxn' }, { header: 'Total descontado', width: 18, numFmt: 'mxn' }, { header: 'Acumulado cobrado', width: 18, numFmt: 'mxn' }, { header: 'Saldo después', width: 18, numFmt: 'mxn' },
    ],
    rows: movs,
    total: ['TOTAL', '', '', '', '', '', '', E.round2(movs.reduce((s, r) => s + r[7], 0)), E.round2(movs.reduce((s, r) => s + r[8], 0)), E.round2(movs.reduce((s, r) => s + r[9], 0)), '', ''],
  };
  return { conv, buf: await X.buildPolipayXLSX({ title: 'Sobre tasa · financiamiento de TPV', meta: `Convenios ${conv.length}   ·   Generado ${meta.hoy}`, footer: `Polipay POS Settlement · Generado ${meta.hoy}   ·   Todas las cifras en MXN · la sobre tasa se descuenta además de la tasa pactada, más IVA`, sheets: [resumen, detalle] }) };
}
app.get('/api/sobretasas/reporte.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const { conv, buf } = await armarReporteSobretasa(req.query || {});
  await bit(req, 'reporte', `exportó reporte de sobre tasa TPV (${conv.length} convenios)`);
  enviarXLSX(res, 'sobretasa_tpv_convenios.xlsx', buf);
});
app.get('/api/sobretasas/:id', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const c = await sobretasaPorId(parseInt(req.params.id, 10)); if (!c) return res.status(404).json({ error: 'no_existe' });
  res.json({ ...c, movimientos: await movimientosSobretasa(c.id), proyeccion: await proyeccionSobretasa(c).catch(() => null) });
});
// Estado de cuenta de un convenio (xlsx): lo mismo que el reporte general pero de un solo convenio.
app.get('/api/sobretasas/:id/estado-cuenta.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const id = parseInt(req.params.id, 10); const c = await sobretasaPorId(id); if (!c) return res.status(404).json({ error: 'no_existe' });
  const movs = await movimientosSobretasa(id), meta = X.metaCorte({ fli: null });
  const buf = await X.buildPolipayXLSX({
    title: `Estado de cuenta · sobre tasa TPV · ${c.folio}`,
    meta: `${c.grupo_cliente || ''}${c.numero_afiliacion ? ' · afil ' + c.numero_afiliacion : ''}${c.comercio ? ' · ' + c.comercio : ''}   ·   ${c.cantidad_terminales} terminal(es) × ${mxnTxt(c.precio_unitario)} = ${mxnTxt(c.monto_total)}   ·   Sobre tasa ${(c.sobretasa * 100).toFixed(3)} % + IVA   ·   ${c.estatus}   ·   Generado ${meta.hoy}`,
    footer: `Polipay POS Settlement · Generado ${meta.hoy}   ·   Todas las cifras en MXN · la sobre tasa se descuenta además de la tasa pactada, más IVA`,
    sheets: [{
      name: 'Estado de cuenta', columns: [
        { header: 'Corte', width: 9, align: 'center' }, { header: 'Fecha liq.', width: 12, align: 'center' }, { header: 'Afiliación', width: 14, align: 'left' }, { header: 'Monto operado', width: 18, numFmt: 'mxn' },
        { header: 'Sobre tasa', width: 11, numFmt: '0.000%' }, { header: 'Sobre tasa cobrada', width: 18, numFmt: 'mxn' }, { header: 'IVA', width: 14, numFmt: 'mxn' }, { header: 'Total descontado', width: 18, numFmt: 'mxn' },
        { header: 'Acumulado cobrado', width: 18, numFmt: 'mxn' }, { header: 'Saldo por recuperar', width: 18, numFmt: 'mxn' }],
      rows: movs.map(m => [`#${m.corte_id}`, m.fecha, m.afil, m.base, m.tasa, m.monto, m.iva, E.round2(m.monto + m.iva), m.acumulado, E.round2(c.monto_total - m.acumulado)]),
      total: ['TOTAL', '', '', '', '', E.round2(movs.reduce((s, m) => s + m.monto, 0)), E.round2(movs.reduce((s, m) => s + m.iva, 0)), E.round2(movs.reduce((s, m) => s + m.monto + m.iva, 0)), c.monto_cobrado, c.saldo],
    }],
  });
  await bit(req, 'reporte', `exportó estado de cuenta de sobre tasa ${c.folio}`);
  enviarXLSX(res, `sobretasa_${c.folio}_estado_de_cuenta.xlsx`, buf);
});
const mxnTxt = n => '$' + Number(n || 0).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// Edición: la tasa, el concepto y la fecha de inicio se pueden cambiar siempre (mientras no esté liquidada o cancelada); las terminales y el precio, el alcance
// (grupo, afiliación, comercio) solo mientras el convenio no haya cobrado nada, para que el estado de cuenta nunca quede incoherente.
app.put('/api/sobretasas/:id', auth, requiereRol('admin', 'operador'), async (req, res) => {
  if (!dbReady(res)) return;
  const id = parseInt(req.params.id, 10); const c = await sobretasaPorId(id); if (!c) return res.status(404).json({ error: 'no_existe' });
  if (['Liquidada', 'Cancelada'].includes(c.estatus)) return res.status(409).json({ error: 'estatus_final', mensaje: `El convenio está ${c.estatus}: ya no se edita.` });
  const b = req.body || {}, sinCobros = !(c.monto_cobrado > 0);
  const tocaEstructura = ['id_grupo', 'numero_afiliacion', 'comercio', 'cantidad_terminales', 'precio_unitario'].some(k => b[k] !== undefined && String(b[k] ?? '') !== String(k === 'id_grupo' ? c.id_grupo : (c[k] ?? '')));
  if (tocaEstructura && !sinCobros) return res.status(409).json({ error: 'ya_cobrando', mensaje: 'Este convenio ya cobró en algún corte: solo se puede cambiar la sobre tasa, el concepto y la fecha de inicio. Para otro alcance o monto, cancélalo y da de alta uno nuevo.' });
  const n = SB.normalizar({ id_grupo: c.id_grupo, numero_afiliacion: c.numero_afiliacion, comercio: c.comercio, concepto: c.concepto, cantidad_terminales: c.cantidad_terminales, precio_unitario: c.precio_unitario, sobretasa: c.sobretasa, fecha_inicio: c.fecha_inicio, ...b });
  if (!n.ok) return res.status(400).json({ error: 'datos_invalidos', mensaje: n.errores.join(' '), errores: n.errores });
  const v = n.valores;
  if (v.monto_total <= c.monto_cobrado + 0.004) return res.status(400).json({ error: 'monto_menor_cobrado', mensaje: 'El monto a recuperar no puede ser menor a lo ya cobrado.' });
  const g = (await getGrupos()).find(x => Number(x.id_grupo) === v.id_grupo); if (!g) return res.status(400).json({ error: 'grupo_no_existe', mensaje: 'Ese grupo de cliente no existe.' });
  if (v.numero_afiliacion && !(await getAfilGrupo()).some(a => Number(a.id_grupo) === v.id_grupo && String(a.numero_afiliacion) === v.numero_afiliacion))
    return res.status(400).json({ error: 'afiliacion_ajena', mensaje: 'Esa afiliación no pertenece al grupo elegido.' });
  await db.query(`update sobretasas set id_grupo=$1, grupo_cliente=$2, numero_afiliacion=$3, comercio=$4, concepto=$5, cantidad_terminales=$6, precio_unitario=$7, monto_total=$8, sobretasa=$9, fecha_inicio=$10, actualizado_at=now() where id=$11`,
    [v.id_grupo, g.nombre_cliente, v.numero_afiliacion, v.comercio, v.concepto, v.cantidad_terminales, v.precio_unitario, v.monto_total, v.sobretasa, v.fecha_inicio, id]);
  await bit(req, 'sobretasa_edita', `${c.folio}: sobre tasa ${(c.sobretasa * 100).toFixed(3)} % → ${(v.sobretasa * 100).toFixed(3)} %, monto ${c.monto_total} → ${v.monto_total}`, { resource_type: 'sobretasa', resource_id: id });
  res.json(await sobretasaPorId(id));
});
for (const [accion, desde, hacia] of [['pausar', ['Activa'], 'Pausada'], ['reanudar', ['Pausada'], 'Activa'], ['cancelar', ['Activa', 'Pausada'], 'Cancelada']]) {
  app.post(`/api/sobretasas/:id/${accion}`, auth, requiereRol('admin', 'operador'), async (req, res) => {
    if (!dbReady(res)) return;
    const id = parseInt(req.params.id, 10); const c = await sobretasaPorId(id); if (!c) return res.status(404).json({ error: 'no_existe' });
    if (!desde.includes(c.estatus)) return res.status(409).json({ error: 'transicion_invalida', mensaje: `Un convenio ${c.estatus} no se puede ${accion}.` });
    const motivo = String((req.body || {}).motivo || '').trim();
    if (accion === 'cancelar' && motivo.length < 5) return res.status(400).json({ error: 'motivo_requerido', mensaje: 'Escribe el motivo de la cancelación (mínimo 5 caracteres).' });
    await db.query('update sobretasas set estatus=$1, motivo_cancelacion=coalesce($2, motivo_cancelacion), actualizado_at=now() where id=$3', [hacia, accion === 'cancelar' ? motivo : null, id]);
    await bit(req, `sobretasa_${accion}`, `${c.folio}${accion === 'cancelar' ? ': ' + motivo + ` (cobrado ${c.monto_cobrado} de ${c.monto_total})` : ''}`, { resource_type: 'sobretasa', resource_id: id });
    res.json(await sobretasaPorId(id));
  });
}

app.get('/api/financiamientos', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const f = req.query || {};
  const conds = [], vals = [];
  if (f.fecha)   { vals.push(String(f.fecha));   conds.push(`cargado_en_fecha=$${vals.length}`); }
  if (f.estatus) { vals.push(String(f.estatus)); conds.push(`estatus=$${vals.length}`); }
  if (f.tipo)    { vals.push(String(f.tipo));    conds.push(`tipo=$${vals.length}`); }
  if (f.corte_id){ vals.push(parseInt(f.corte_id, 10)); conds.push(`aplicado_en_corte_id=$${vals.length}`); }
  const where = conds.length ? ' where ' + conds.join(' and ') : '';
  // Columnas explícitas + cast a text para evitar que Postgres/pglite devuelvan
  // Date como "Mon Aug 17". El "select *, x::text as x" da ambiguous en pg.
  const cols = 'id, folio, cargado_en_fecha::text as cargado_en_fecha, numero_afiliacion, grupo_cliente, tipo, concepto, bloque, monto, moneda, estatus, aplicado_en_corte_id, archivo_origen, creado_at, creado_por';
  const rows = (await db.query('select ' + cols + ' from financiamientos' + where + ' order by cargado_en_fecha desc, id desc limit 2000', vals)).rows
    .map(r => ({ ...r, monto: Number(r.monto) }));
  res.json(rows);
});

app.get('/api/financiamientos/kpis', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const q = async sql => (await db.query(sql)).rows[0];
  const pend  = await q("select count(*)::int as n, coalesce(sum(monto),0) as m from financiamientos where estatus='Pendiente'");
  const aplic = await q("select count(*)::int as n, coalesce(sum(monto),0) as m from financiamientos where estatus='Aplicado' and creado_at >= date_trunc('month', now())");
  const canc  = await q("select count(*)::int as n, coalesce(sum(monto),0) as m from financiamientos where estatus='Cancelado' and creado_at >= date_trunc('month', now())");
  res.json({
    pendientes: { n: pend.n, monto: Number(pend.m) },
    aplicados_mes: { n: aplic.n, monto: Number(aplic.m) },
    cancelados_mes: { n: canc.n, monto: Number(canc.m) },
  });
});

// Plantilla plana (sin banda decorativa) — solo encabezado + una fila de ejemplo
// para que el operador entienda el formato. El parser tolerante en /ingesta
// busca la fila que contenga "Grupo" y "Afiliación", por lo que también admite
// otras plantillas del cliente si respetan esas dos columnas.
app.get('/api/financiamientos/plantilla.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const N = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const gp = t => (N.find(x => x.type === t) || {}).value;
  const hoy = `${gp('year')}-${gp('month')}-${gp('day')}`;
  const head = ['Fecha aplica (YYYY-MM-DD)', 'Grupo cliente', 'Número afiliación', 'Tipo', 'Bloque', 'Concepto', 'Monto', 'Moneda'];
  const ejemplo = [hoy, 'GRUPO SFI', '9989455', 'financiamiento', 'DOM', 'Anticipo cap-tab', 15000, 'MXN'];
  const buf = X.buildXLSX([{
    name: 'Retenciones',
    aoa: [head, ejemplo],
    cols: [{ wch: 22 }, { wch: 24 }, { wch: 18 }, { wch: 16 }, { wch: 10 }, { wch: 30 }, { wch: 14 }, { wch: 10 }],
  }]);
  enviarXLSX(res, 'plantilla_retenciones.xlsx', buf);
});

// Ingesta del layout — parser tolerante a la banda POLIPAY. Extraído a función
// nombrada para poder reusarlo desde /api/retenciones/ingesta (endpoint
// unificado que detecta el formato del archivo).
async function handleIngestaFinanciamientos(req, res) {
  if (!dbReady(res)) return;
  let filas;
  try {
    const XLSX = require('xlsx');
    const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    if (!ws) return res.status(400).json({ error: 'sin_hojas' });
    const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' });
    let hdrIdx = -1;
    for (let i = 0; i < Math.min(aoa.length, 15); i++) {
      const line = (aoa[i] || []).map(v => String(v || '').toLowerCase());
      if (line.some(c => c.includes('grupo')) && line.some(c => c.includes('afiliaci'))) { hdrIdx = i; break; }
    }
    if (hdrIdx < 0) return res.status(400).json({ error: 'sin_encabezado' });
    const headers = aoa[hdrIdx].map(h => String(h || '').trim());
    filas = aoa.slice(hdrIdx + 1).map(r => { const o = {}; headers.forEach((h, i) => { o[h] = r[i]; }); return o; });
  } catch (e) { return res.status(400).json({ error: 'archivo_ilegible', mensaje: e.message }); }

  const nrmTxt = s => String(s == null ? '' : s).trim();
  const parseFechaAplica = v => {
    if (!v) return null;
    if (v instanceof Date && !isNaN(v)) return v.toISOString().slice(0, 10);
    const s = String(v).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    if (/^\d{2}\/\d{2}\/\d{4}/.test(s)) { const [d, m, y] = s.split('/'); return `${y}-${m}-${d}`; }
    return null;
  };
  const okTipo = t => ['financiamiento', 'revenue_share'].includes(String(t || 'financiamiento').toLowerCase().replace(/[ -]/g, '_').replace('rev_share', 'revenue_share'));
  const okBloque = b => ['DOM', 'AMEX'].includes(String(b || 'DOM').trim().toUpperCase());

  const archivo = req.file.originalname;
  let procesados = 0, creados = 0, cancelados = 0;
  const errores = [];
  for (let i = 0; i < filas.length; i++) {
    const r = filas[i];
    // Guardamos el nombre TAL CUAL viene del layout — computeCorte lo compara
    // con grupos.nombre_cliente normalizado. Antes hacíamos replace de "GRUPO "
    // y eso rompía el match cuando el catálogo usaba el nombre completo.
    const grupo = nrmTxt(r['Grupo cliente'] ?? r['grupo cliente'] ?? r['grupo'] ?? '');
    const afil  = nrmTxt(r['Número afiliación'] ?? r['numero afiliacion'] ?? r['afiliacion'] ?? r['afiliación'] ?? '').replace(/\D/g, '');
    const monto = Number(r['Monto'] ?? r['monto'] ?? 0);
    if (!grupo || !afil) continue;
    procesados++;
    if (!monto || monto <= 0) { errores.push({ fila: i + 2, motivo: 'monto_invalido' }); continue; }
    let tipo = nrmTxt(r['Tipo'] ?? r['tipo'] ?? 'financiamiento').toLowerCase().replace(/[ -]/g, '_').replace('rev_share', 'revenue_share');
    if (!okTipo(tipo)) tipo = 'financiamiento';
    const bloque = okBloque(r['Bloque'] ?? r['bloque']) ? String(r['Bloque'] ?? r['bloque']).trim().toUpperCase() : 'DOM';
    const concepto = nrmTxt(r['Concepto'] ?? r['concepto'] ?? '') || null;
    const moneda = (nrmTxt(r['Moneda'] ?? r['moneda']) || 'MXN').toUpperCase().slice(0, 3);
    const fecha = parseFechaAplica(r['Fecha aplica (YYYY-MM-DD)'] ?? r['fecha aplica'] ?? r['fecha']) || new Date().toISOString().slice(0, 10);
    const folio = await folioFIN(db);
    await db.query(
      `insert into financiamientos(folio, cargado_en_fecha, numero_afiliacion, grupo_cliente, tipo, concepto, bloque, monto, moneda, estatus, archivo_origen, creado_por)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,'Pendiente',$10,$11)`,
      [folio, fecha, afil, grupo, tipo, concepto, bloque, monto, moneda, archivo, req.user.nombre]
    );
    // LEDGER: dual-write, misma fuente de verdad que contracargos. `fecha` es
    // el piso de cobro, no una fecha límite — el ledger reintenta cada corte.
    await L.registrarCargo(db, {
      origen: 'financiamiento_legacy', origen_ref: folio,
      numero_afiliacion: afil, grupo_cliente: grupo, bloque,
      tipo, monto, fecha_retencion_desde: fecha,
      snapshot_correo: { grupo, afil, concepto, tipo, monto },
      creado_por: req.user.nombre,
    });
    creados++;
  }
  await bit(req, 'financiamientos_ingesta', `archivo=${archivo} · procesados=${procesados} · creados=${creados} · errores=${errores.length}`);
  res.json({ tipo_detectado: 'financiamientos', ok: true, procesados, creados, cancelados, errores });
}
app.post('/api/financiamientos/ingesta', auth, requiereRol('admin', 'operador'), upload.single('archivo'), validaArchivo, handleIngestaFinanciamientos);

// Endpoint UNIFICADO: una sola puerta de carga para ambos formatos. El
// usuario sube el reporte de contracargos O el layout de retenciones desde
// CUALQUIERA de las dos vistas (Contracargos / Retenciones) y el sistema
// detecta cuál es mirando los encabezados, sin que tenga que elegir.
//   - Fila con una celda "Folio" → formato contracargos (requiere `fecha` en
//     el body, es la constancia del día).
//   - Fila con "grupo" + "afiliaci" → formato financiamientos/retenciones
//     (la fecha viene de la columna "Fecha aplica" de cada renglón).
app.post('/api/retenciones/ingesta', auth, requiereRol('admin', 'operador'), upload.single('archivo'), validaArchivo, async (req, res) => {
  if (!dbReady(res)) return;
  if (!req.file) return res.status(400).json({ error: 'archivo' });
  const XLSXlib = require('xlsx');
  let aoa;
  try {
    const wb = XLSXlib.read(req.file.buffer, { type: 'buffer', cellDates: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    aoa = XLSXlib.utils.sheet_to_json(ws, { header: 1, defval: '', raw: true });
  } catch (e) { return res.status(400).json({ error: 'archivo_ilegible', mensaje: e.message }); }
  let tipo = null;
  for (let i = 0; i < Math.min(aoa.length, 15); i++) {
    const line = (aoa[i] || []).map(v => String(v || '').trim().toLowerCase());
    if (!tipo && line.includes('folio')) tipo = 'contracargos';
    if (!tipo && line.some(c => c.includes('grupo')) && line.some(c => c.includes('afiliaci'))) tipo = 'financiamientos';
    if (tipo) break;
  }
  if (tipo === 'contracargos') return handleIngestaContracargos(req, res);
  if (tipo === 'financiamientos') return handleIngestaFinanciamientos(req, res);
  return res.status(400).json({ error: 'formato_no_reconocido', mensaje: 'No reconozco este archivo como reporte de contracargos (busca una columna "Folio") ni como layout de retenciones (busca "Grupo" y "Afiliación").' });
});

app.delete('/api/financiamientos/:id', auth, requiereRol('admin', 'operador'), async (req, res) => {
  if (!dbReady(res)) return;
  const id = parseInt(req.params.id, 10);
  const c = (await db.query('select estatus, folio from financiamientos where id=$1', [id])).rows[0];
  if (!c) return res.status(404).json({ error: 'no_existe' });
  if (c.estatus === 'Aplicado') return res.status(409).json({ error: 'ya_aplicado', mensaje: 'Retención ya aplicada al corte. Bórralo primero.' });
  await db.query('delete from financiamientos where id=$1', [id]);
  await L.cancelarCargo(db, { origen: 'financiamiento_legacy', origen_ref: c.folio, motivo: 'eliminado desde UI Retenciones' });
  await bit(req, 'financiamientos', `eliminó retención #${id}`);
  res.json({ ok: true });
});

/* ============================================================================
   INFORME DEL CORTE POR CORREO (Amazon SES)
   Genera el HTML del informe con marca Polipay. Endpoint preview HTML sin envío
   real (para verificar visual). El envío por SES se activará cuando estén las
   credenciales en el entorno (AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_REGION).
   ========================================================================= */
function fmtMXN(n){ return new Intl.NumberFormat('es-MX',{style:'currency',currency:'MXN'}).format(Number(n)||0); }
function fmtInt(n){ return new Intl.NumberFormat('es-MX').format(Number(n)||0); }
function fmtDT(iso){ try{ return new Date(iso).toLocaleString('es-MX'); }catch(_){ return iso||''; } }

async function armarInformeHTML(idCorte, opts) {
  const logoSrc = (opts && opts.logoSrc) || '/public/logo.png';
  const c = (await db.query('select *, fecha_liq_iso::text as fli from cortes where id_corte=$1', [idCorte])).rows[0];
  if (!c) throw new Error('corte_no_existe');
  const cal = (await db.query('select * from calculos where corte_id=$1 order by id', [c.id_corte])).rows
    .map(x => ({ ...x, calc: typeof x.calc === 'string' ? JSON.parse(x.calc) : x.calc, ajustes: typeof x.ajustes === 'string' ? JSON.parse(x.ajustes) : x.ajustes }));
  // Top 5 por disp_total
  const top = [...cal].sort((a, b) => Math.abs(b.calc.disp_total) - Math.abs(a.calc.disp_total)).slice(0, 5);
  // Totales
  // Contracargos = solo la parte de contracargos (sin retención). Retenciones = solo financiamiento/revenue share.
  const tCC  = cal.reduce((s, x) => s + (Number(x.ajustes.contracargo_solo_dom  || 0) + Number(x.ajustes.contracargo_solo_amex  || 0)), 0);
  const tFin = cal.reduce((s, x) => s + (Number(x.ajustes.financiamiento_dom    || 0) + Number(x.ajustes.financiamiento_amex    || 0)), 0);
  // Sobre tasa por financiamiento de TPV cobrada en el corte (+ IVA) y qué convenios la pagaron (cuánto falta, cuáles se liquidaron).
  const tSob = cal.reduce((s, x) => s + Number(x.calc.sobretasa || 0) + Number(x.calc.iva_sobretasa || 0), 0);
  const sobConv = new Map();
  for (const x of cal) for (const a of ((x.ajustes && x.ajustes.sobretasas) || [])) {
    const k = a.id, cur = sobConv.get(k) || { folio: a.folio || '—', grupo: x.razon, monto: 0, iva: 0, saldo: a.saldo_despues, liquida: false };
    cur.monto += a.monto; cur.iva += a.iva; cur.saldo = Math.min(cur.saldo, a.saldo_despues); cur.liquida = cur.liquida || a.liquida; sobConv.set(k, cur);
  }
  const tUtil = cal.reduce((s, x) => s + Number(x.calc.utilidad || 0), 0);
  // Dispersiones que faltaron en un corte ANTERIOR y se recuperan en ESTE
  // (el correo se manda en el corte donde el pago realmente sale, no en el
  // corte donde falló — ahí solo queda el registro de auditoría interno).
  const afiliacionesCorte = [...new Set(cal.map(x => String(x.afil)))];
  const pendientesRecuperadas = (await DP.pendientesORecuperadasEnCorte(db, afiliacionesCorte, idCorte))
    .map(p => ({ razon: DP.razonDePendiente(p, cal) || '—', afil: p.numero_afiliacion, bloque: p.bloque, monto: p.monto, motivo: p.motivo, origenCorteId: p.origen_corte_id }));
  const totalNoDispersado = pendientesRecuperadas.reduce((s, x) => s + Number(x.monto || 0), 0);
  const layoutPendAdjunto = pendientesRecuperadas.length ? await construirLayoutPendientes(idCorte) : null;
  const hayLayoutRecuperacionAdjunto = !!(layoutPendAdjunto && !layoutPendAdjunto.bloqueado);
  const cuadra = c.cuadra;
  const marca = cuadra ? '✓' : '✗';
  const estadoBadge = { Borrador: '#707070', Validado: '#157BF6', Dispersado: '#7C5CE6', Cerrado: '#4BB543' }[c.estado] || '#707070';

  const subject = `[Conciliación T+1] Corte #${c.id_corte} — liq ${c.fecha_liq} — A dispersar ${fmtMXN(c.total_disp)} ${marca}`;

  // Colores marca Polipay
  const brand = '#04003A', accent = '#157BF6', bandaAccent = '#157BF6', line = '#E4E6E7', ink = '#04003A', muted = '#707070', bg = '#F5F7FA', softBlue = '#EDF3FE';

  // Banda de sección azul (título blanco sobre fondo azul)
  const banda = titulo => `
    <tr><td style="background:${bandaAccent};padding:10px 16px;font:700 12px/1 Montserrat,Arial,sans-serif;color:#fff;letter-spacing:.09em;text-transform:uppercase">${titulo}</td></tr>`;

  // Celda KPI (usada dentro de una tabla de 4 columnas)
  const kpi = (label, value) => `
    <td style="padding:14px 16px;background:#fff;border-right:1px solid ${line};vertical-align:top;width:25%">
      <div style="font:600 11px/1.2 Montserrat,Arial,sans-serif;color:${muted};letter-spacing:.06em;text-transform:uppercase">${label}</div>
      <div style="font:700 20px/1.2 Montserrat,Arial,sans-serif;color:${ink};margin-top:6px;font-variant-numeric:tabular-nums">${value}</div>
    </td>`;

  // Fila de una dispersión recuperada (faltó en un corte anterior, se paga
  // en éste) — misma disposición que topRow, con el origen en vez de la
  // descripción y el monto en color de aviso.
  const noDispRow = (t, i) => `
    <tr>
      <td style="padding:10px 16px;background:${i%2?'#FFF9F2':'#fff'};font:700 13px/1.4 Montserrat,Arial,sans-serif;color:${ink}">${escapeHtml(t.razon)}</td>
      <td style="padding:10px 16px;background:${i%2?'#FFF9F2':'#fff'};font:400 13px/1.4 Montserrat,Arial,sans-serif;color:${ink};font-variant-numeric:tabular-nums">${escapeHtml(t.afil)} · ${t.bloque}</td>
      <td style="padding:10px 16px;background:${i%2?'#FFF9F2':'#fff'};font:400 13px/1.4 Montserrat,Arial,sans-serif;color:${muted}">Corte #${t.origenCorteId ?? '—'}${t.motivo ? ' · ' + escapeHtml(t.motivo) : ''}</td>
      <td align="right" style="padding:10px 16px;background:${i%2?'#FFF9F2':'#fff'};font:700 13px/1.4 Montserrat,Arial,sans-serif;color:#B45309;font-variant-numeric:tabular-nums">${fmtMXN(t.monto)}</td>
    </tr>`;

  // Fila del top 5 (fondo alternado como en el PDF)
  const topRow = (t, i) => `
    <tr>
      <td style="padding:10px 16px;background:${i%2?'#F7FAFF':'#fff'};font:700 13px/1.4 Montserrat,Arial,sans-serif;color:${ink}">${escapeHtml(t.razon)}</td>
      <td style="padding:10px 16px;background:${i%2?'#F7FAFF':'#fff'};font:400 13px/1.4 Montserrat,Arial,sans-serif;color:${ink};font-variant-numeric:tabular-nums">${escapeHtml(t.afil)}</td>
      <td style="padding:10px 16px;background:${i%2?'#F7FAFF':'#fff'};font:400 13px/1.4 Montserrat,Arial,sans-serif;color:${ink}">${escapeHtml(t.concepto||'')}</td>
      <td align="right" style="padding:10px 16px;background:${i%2?'#F7FAFF':'#fff'};font:700 13px/1.4 Montserrat,Arial,sans-serif;color:${ink};font-variant-numeric:tabular-nums">${fmtMXN(t.calc.disp_total)}</td>
    </tr>`;

  const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:24px 12px;background:${bg};font-family:Montserrat,-apple-system,BlinkMacSystemFont,Arial,sans-serif;color:${ink}">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:720px;margin:0 auto;background:#fff">

    <!-- Encabezado con logo y eyebrow -->
    <tr>
      <td style="padding:22px 32px 14px;border-bottom:3px solid ${brand}">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
          <td><img src="${logoSrc}" alt="Polipay" height="34" style="display:block;height:34px;width:auto;border:0;outline:none;text-decoration:none"/></td>
          <td align="right" style="line-height:1.35">
            <div style="font:700 12px/1.2 Montserrat,Arial,sans-serif;color:${accent};letter-spacing:.09em;text-transform:uppercase">Polipay POS Settlement</div>
            <div style="font:400 11px/1.2 Montserrat,Arial,sans-serif;color:${muted};letter-spacing:.02em;text-transform:uppercase;margin-top:3px">Aviso automático de corte</div>
          </td>
        </tr></table>
      </td>
    </tr>

    <!-- Título -->
    <tr>
      <td style="padding:28px 32px 4px;font:800 30px/1.15 Montserrat,Arial,sans-serif;color:${ink}">Corte #${c.id_corte} · Liquidación ${escapeHtml(c.fecha_liq)}</td>
    </tr>
    <tr>
      <td style="padding:10px 32px 22px;font:600 11px/1 Montserrat,Arial,sans-serif;color:${muted};letter-spacing:.06em;text-transform:uppercase">
        Estado: <span style="display:inline-block;padding:6px 12px;border-radius:6px;background:${softBlue};color:${accent};font-weight:700;letter-spacing:.06em;margin:0 6px">${escapeHtml((c.estado||'').toUpperCase())}</span>
        &nbsp;|&nbsp; Cuadre: <span style="color:${cuadra?accent:'#CC0000'};font-weight:700">${cuadra?'✓ diferencia 0.00':'✗ revisar'}</span>
      </td>
    </tr>

    <!-- Información del corte -->
    <tr><td style="padding:0 32px">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid ${line};border-collapse:collapse">
        ${banda('Información del corte')}
        <tr><td style="padding:0">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
            ${kpi('Transacciones', fmtInt(c.n_trx))}
            ${kpi('Grupos', fmtInt(cal.length))}
            ${kpi('A compensar', '$ ' + fmtMXN(c.total_comp).replace('$',''))}
            ${kpi('A dispersar', '$ ' + fmtMXN(c.total_disp).replace('$',''))}
          </tr></table>
        </td></tr>
      </table>
    </td></tr>

    ${pendientesRecuperadas.length ? `
    <!-- Dispersiones que faltaron en un corte anterior y se pagan en éste -->
    <tr><td style="padding:22px 32px 0">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #F3D9B1;border-collapse:collapse">
        <tr><td style="background:#B45309;padding:10px 16px;font:700 12px/1 Montserrat,Arial,sans-serif;color:#fff;letter-spacing:.09em;text-transform:uppercase">⚠ Dispersiones faltantes del corte anterior</td></tr>
        <tr style="background:#FDECD8">
          <th align="left"  style="padding:10px 16px;font:700 11px/1 Montserrat,Arial,sans-serif;color:${ink};letter-spacing:.06em;text-transform:uppercase">Comercio</th>
          <th align="left"  style="padding:10px 16px;font:700 11px/1 Montserrat,Arial,sans-serif;color:${ink};letter-spacing:.06em;text-transform:uppercase">Afiliación / Bloque</th>
          <th align="left"  style="padding:10px 16px;font:700 11px/1 Montserrat,Arial,sans-serif;color:${ink};letter-spacing:.06em;text-transform:uppercase">Origen</th>
          <th align="right" style="padding:10px 16px;font:700 11px/1 Montserrat,Arial,sans-serif;color:${ink};letter-spacing:.06em;text-transform:uppercase">Importe</th>
        </tr>
        ${pendientesRecuperadas.map((t,i)=>noDispRow(t,i)).join('')}
        <tr>
          <td colspan="3" style="padding:10px 16px;background:#FDECD8;font:700 12px/1.4 Montserrat,Arial,sans-serif;color:${ink};text-transform:uppercase;letter-spacing:.04em">Total</td>
          <td align="right" style="padding:10px 16px;background:#FDECD8;font:700 13px/1.4 Montserrat,Arial,sans-serif;color:#B45309;font-variant-numeric:tabular-nums">${fmtMXN(totalNoDispersado)}</td>
        </tr>
      </table>
    </td></tr>` : ''}

    <!-- Información financiera -->
    <tr><td style="padding:22px 32px 0">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid ${line};border-collapse:collapse">
        ${banda('Información financiera')}
        <tr>
          <td style="padding:14px 16px;background:#fff;font:400 14px/1.4 Montserrat,Arial,sans-serif;color:${ink}">Contracargos aplicados</td>
          <td align="right" style="padding:14px 16px;background:#fff;font:700 14px/1.4 Montserrat,Arial,sans-serif;color:${ink};font-variant-numeric:tabular-nums">$ ${fmtMXN(tCC).replace('$','')}</td>
        </tr>
        <tr>
          <td style="padding:14px 16px;background:#fff;border-top:1px solid ${line};font:400 14px/1.4 Montserrat,Arial,sans-serif;color:${ink}">Retenciones (financiamiento / revenue share)</td>
          <td align="right" style="padding:14px 16px;background:#fff;border-top:1px solid ${line};font:700 14px/1.4 Montserrat,Arial,sans-serif;color:${ink};font-variant-numeric:tabular-nums">$ ${fmtMXN(tFin).replace('$','')}</td>
        </tr>
        ${tSob > 0.004 ? `<tr>
          <td style="padding:14px 16px;background:#fff;border-top:1px solid ${line};font:400 14px/1.4 Montserrat,Arial,sans-serif;color:${ink}">Sobre tasa TPV (financiamiento de terminales) + IVA</td>
          <td align="right" style="padding:14px 16px;background:#fff;border-top:1px solid ${line};font:700 14px/1.4 Montserrat,Arial,sans-serif;color:${ink};font-variant-numeric:tabular-nums">$ ${fmtMXN(tSob).replace('$','')}</td>
        </tr>` : ''}
        <tr>
          <td style="padding:14px 16px;background:${softBlue};border-top:1px solid ${line};font:400 14px/1.4 Montserrat,Arial,sans-serif;color:${ink}">Utilidad</td>
          <td align="right" style="padding:14px 16px;background:${softBlue};border-top:1px solid ${line};font:700 14px/1.4 Montserrat,Arial,sans-serif;color:${ink};font-variant-numeric:tabular-nums">$ ${fmtMXN(tUtil).replace('$','')}</td>
        </tr>
      </table>
      <div style="margin-top:8px;font:400 11px/1.4 Montserrat,Arial,sans-serif;color:${muted}">Todas nuestras operaciones son en moneda nacional mexicana.</div>
    </td></tr>

    ${sobConv.size ? `
    <!-- Financiamiento de TPV · sobre tasa -->
    <tr><td style="padding:22px 32px 0">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid ${line};border-collapse:collapse">
        ${banda('Financiamiento de TPV · sobre tasa')}
        <tr style="background:${softBlue}">
          <th align="left"  style="padding:10px 16px;font:700 11px/1 Montserrat,Arial,sans-serif;color:${ink};letter-spacing:.06em;text-transform:uppercase">Convenio</th>
          <th align="right" style="padding:10px 16px;font:700 11px/1 Montserrat,Arial,sans-serif;color:${ink};letter-spacing:.06em;text-transform:uppercase">Cobrado + IVA</th>
          <th align="right" style="padding:10px 16px;font:700 11px/1 Montserrat,Arial,sans-serif;color:${ink};letter-spacing:.06em;text-transform:uppercase">Falta por recuperar</th>
        </tr>
        ${[...sobConv.values()].map((s, i) => `<tr>
          <td style="padding:10px 16px;background:${i % 2 ? '#F7FAFF' : '#fff'};font:700 13px/1.4 Montserrat,Arial,sans-serif;color:${ink}">${escapeHtml(s.grupo)}<div style="font:400 11px/1.3 Montserrat,Arial,sans-serif;color:${muted}">${escapeHtml(s.folio)}${s.liquida ? ' · <b style="color:#157347">liquidada con este corte</b>' : ''}</div></td>
          <td align="right" style="padding:10px 16px;background:${i % 2 ? '#F7FAFF' : '#fff'};font:700 13px/1.4 Montserrat,Arial,sans-serif;color:${ink};font-variant-numeric:tabular-nums">${fmtMXN(s.monto + s.iva)}</td>
          <td align="right" style="padding:10px 16px;background:${i % 2 ? '#F7FAFF' : '#fff'};font:700 13px/1.4 Montserrat,Arial,sans-serif;color:${s.liquida ? '#157347' : ink};font-variant-numeric:tabular-nums">${s.liquida ? 'Liquidada' : fmtMXN(s.saldo)}</td>
        </tr>`).join('')}
      </table>
      <div style="margin-top:8px;font:400 11px/1.4 Montserrat,Arial,sans-serif;color:${muted}">La sobre tasa se descontó además de la tasa pactada, más IVA, hasta recuperar el monto financiado de las terminales.</div>
    </td></tr>` : ''}

    <!-- Top 5 dispersiones -->
    <tr><td style="padding:22px 32px 0">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid ${line};border-collapse:collapse">
        ${banda('Top 5 dispersiones')}
        <tr style="background:${softBlue}">
          <th align="left"  style="padding:10px 16px;font:700 11px/1 Montserrat,Arial,sans-serif;color:${ink};letter-spacing:.06em;text-transform:uppercase">Comercio</th>
          <th align="left"  style="padding:10px 16px;font:700 11px/1 Montserrat,Arial,sans-serif;color:${ink};letter-spacing:.06em;text-transform:uppercase">Afiliación</th>
          <th align="left"  style="padding:10px 16px;font:700 11px/1 Montserrat,Arial,sans-serif;color:${ink};letter-spacing:.06em;text-transform:uppercase">Descripción</th>
          <th align="right" style="padding:10px 16px;font:700 11px/1 Montserrat,Arial,sans-serif;color:${ink};letter-spacing:.06em;text-transform:uppercase">Importe</th>
        </tr>
        ${top.map((t,i)=>topRow(t,i)).join('')}
      </table>
    </td></tr>

    <!-- Adjuntos -->
    <tr><td style="padding:26px 32px 6px">
      <div style="font:700 12px/1 Montserrat,Arial,sans-serif;color:${accent};letter-spacing:.09em;text-transform:uppercase">Adjuntos</div>
      <table role="presentation" cellspacing="0" cellpadding="0" style="margin-top:10px">
        <tr><td style="padding:4px 8px 4px 0;vertical-align:middle"><span style="display:inline-block;width:8px;height:8px;background:${accent};border-radius:1px"></span></td><td style="font:400 13px/1.5 Montserrat,Arial,sans-serif;color:${ink}">layout_spei_corte_${c.id_corte}_${c.fli}.xlsx</td></tr>
        <tr><td style="padding:4px 8px 4px 0;vertical-align:middle"><span style="display:inline-block;width:8px;height:8px;background:${accent};border-radius:1px"></span></td><td style="font:400 13px/1.5 Montserrat,Arial,sans-serif;color:${ink}">reporte_cliente_corte_${c.id_corte}_${c.fli}.xlsx</td></tr>
        ${hayLayoutRecuperacionAdjunto ? `<tr><td style="padding:4px 8px 4px 0;vertical-align:middle"><span style="display:inline-block;width:8px;height:8px;background:#B45309;border-radius:1px"></span></td><td style="font:400 13px/1.5 Montserrat,Arial,sans-serif;color:${ink}">layout_RECUPERACION_corte_${c.id_corte}_${c.fli}.xlsx</td></tr>` : ''}
      </table>
    </td></tr>

    <!-- Pie -->
    <tr>
      <td style="padding:22px 32px 26px;border-top:1px solid ${line};font:400 12px/1.6 Montserrat,Arial,sans-serif;color:${muted}">
        Generado por ${escapeHtml(c.creado_por || '—')} · ${fmtDT(c.creado_at)}<br>
        Este correo se envía automáticamente. Sistema: polipay-conciliacion-liquidacion.onrender.com
      </td>
    </tr>

    <!-- Franja negra final -->
    <tr>
      <td style="background:${brand};padding:14px 32px">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
          <td style="font:700 11px/1 Montserrat,Arial,sans-serif;color:#fff;letter-spacing:.09em;text-transform:uppercase">Polipay POS Settlement</td>
          <td align="right" style="font:700 11px/1 Montserrat,Arial,sans-serif;color:#fff;letter-spacing:.09em;text-transform:uppercase">ops.agregador@polipay.io</td>
        </tr></table>
      </td>
    </tr>
  </table>
</body></html>`;
  return { subject, html, c, cal, tCC, tUtil };
}
function escapeHtml(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, ch => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[ch])); }

// Preview HTML del informe (solo para ver en el navegador, sin enviar)
app.get('/api/cortes/:id/informe-preview.html', auth, async (req, res) => {
  if (!dbReady(res)) return;
  try {
    const { html } = await armarInformeHTML(parseInt(req.params.id, 10));
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (e) { res.status(404).json({ error: e.message }); }
});

/* ============================================================================
   Correo de BIENVENIDA para un usuario recién dado de alta.
   Mismo diseño y paleta que el informe de corte (marca Polipay, logo inline).
   opts.logoSrc:  para preview (URL) o para envío ('cid:polipay-logo').
   ========================================================================= */
function permisosPorRol(rol) {
  const M = {
    admin: [
      'Configuración total del sistema (catálogos, parámetros, destinatarios).',
      'Gestión de usuarios: dar de alta, editar y desactivar accesos.',
      'Ingesta de transacciones y contracargos; generar y borrar cortes.',
      'Validar, dispersar, cerrar y notificar cortes por correo.',
    ],
    operador: [
      'Ingesta diaria de transacciones y reporte de contracargos.',
      'Generar cortes (compensación, dispersión y cuadre).',
      'Ver todos los cortes, catálogos y bitácora.',
      'No puede validar, dispersar ni editar catálogos.',
    ],
    tesoreria: [
      'Validar los cortes que generó Operaciones (Borrador → Validado).',
      'Notificar el corte a los destinatarios por correo (📧).',
      'Ver todos los cortes, catálogos y bitácora.',
      'No puede generar, dispersar ni cerrar cortes.',
    ],
    bancos: [
      'Confirmar dispersión de cortes validados (Validado → Dispersado).',
      'Cerrar el corte una vez completada la dispersión (Dispersado → Cerrado).',
      'Notificar el corte a los destinatarios por correo (📧).',
      'Ver todos los cortes, catálogos y bitácora.',
      'No puede generar cortes ni validar.',
    ],
    cards_admin: [
      'Administrar los usuarios de Polipay Cards Settlement: altas, roles y accesos.',
      'Definir empresas, unidades de negocio, tarjetas, bancos y destinatarios de los avisos.',
      'Solicitar fondeos, asignar o rechazar el saldo y cancelar solicitudes.',
      'Solo ves Cards: no tienes acceso a POS Settlement.',
    ],
    cards_tesoreria: [
      'Ver los fondeos por asignar, revisar el CEP y su validación.',
      'Confirmar que el saldo se asignó (o rechazarlo con motivo) y subir el comprobante del sistema.',
      'Recibir el aviso por correo de cada fondeo por asignar.',
    ],
    cards_operaciones: [
      'Dar de alta y editar las unidades de negocio y las tarjetas de cada empresa (la tarjeta se identifica por el correo de su usuario).',
      'Heredan la cuenta de fondeo, la comisión y el IVA de la empresa: no puedes cambiarlos.',
      'No das de alta empresas, bancos ni destinatarios, ni asignas saldo. Solo ves Cards.',
    ],
    comercial: [
      'Solicitar fondeos a las empresas: el sistema calcula comisión e IVA y el total a depositar.',
      'Subir el CEP del depósito (solo se aceptan CEP) y dar seguimiento a tus solicitudes.',
      'Ves únicamente las solicitudes que tú registras.',
    ],
    cards_consulta: [
      'Solo lectura de Cards: fondeos, empresas, panel y CEP.',
      'No puedes solicitar, asignar ni modificar nada.',
    ],
    consulta: [
      'Solo lectura: puede ver toda la operación.',
      'Descargar layouts SPEI, reportes por cliente y registro contable.',
      'Ideal para auditoría, contabilidad externa o gerencia.',
      'No puede modificar, cargar ni transicionar nada.',
    ],
  };
  return M[rol] || [];
}
function armarBienvenidaHTML(user, invitadoPor, opts) {
  opts = opts || {};
  const brand = '#051B3B', accent = '#3083F4', muted = '#667085', line = '#e5e7eb', ink = '#1A1A1A';
  const rolLabel = ROLES[user.rol] || user.rol;
  const bullets = permisosPorRol(user.rol).concat(!ROLES_SOLO_CARDS.includes(user.rol) && user.rol_cards ? permisosPorRol(user.rol_cards).map(t => 'Cards · ' + t) : []);
  const appUrl = opts.appUrl || process.env.APP_URL || 'https://polipay-conciliacion-liquidacion.onrender.com';
  const logo = opts.logoSrc || 'cid:polipay-logo';
  const sistema = ROLES_SOLO_CARDS.includes(user.rol) ? 'Polipay Cards Settlement' : ROLES_SOLO_CARTERA.includes(user.rol) ? 'Credit Solvendom Settlement' : ROLES_SOLO_PORTAL.includes(user.rol) ? 'el Portal de solicitudes de Polipay' : 'Polipay POS Settlement';
  const subject = `Bienvenido/a a ${sistema} — acceso ${rolLabel}`;
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(subject)}</title>
</head><body style="margin:0;padding:0;background:#f4f6fb;font-family:Montserrat,Arial,sans-serif;color:${ink}">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f6fb;padding:24px 0">
    <tr><td align="center">
      <table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;background:#fff;border:1px solid ${line};border-radius:12px;overflow:hidden">

        <!-- Header marca (blanco + separador gris) -->
        <tr><td style="background:#ffffff;padding:26px 32px;border-bottom:1px solid ${line}">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
            <td><img src="${logo}" alt="Polipay" height="34" style="display:block;height:34px;border:0"></td>
            <td align="right" style="font:700 11px/1 Montserrat,Arial,sans-serif;color:${brand};letter-spacing:.12em;text-transform:uppercase">${sistema}</td>
          </tr></table>
        </td></tr>

        <!-- Franja acento -->
        <tr><td style="height:6px;background:${accent}"></td></tr>

        <!-- Cuerpo -->
        <tr><td style="padding:34px 40px 8px">
          <div style="font:700 22px/1.25 Montserrat,Arial,sans-serif;color:${brand};margin:0 0 8px">¡Bienvenido/a, ${escapeHtml(user.nombre)}!</div>
          <div style="font:400 14px/1.6 Montserrat,Arial,sans-serif;color:${muted};margin:0 0 22px">
            Te dieron acceso al sistema ${ROLES_SOLO_CARDS.includes(user.rol) ? 'de fondeos' : 'de conciliación'} <b style="color:${ink}">${sistema.toUpperCase()}</b> | MCEB S.A de C.V.
          </div>

          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid ${line};border-radius:10px;overflow:hidden;margin:0 0 24px">
            <tr><td style="padding:14px 18px;background:#f9fafb;border-bottom:1px solid ${line};font:700 11px/1 Montserrat,Arial,sans-serif;color:${muted};letter-spacing:.12em;text-transform:uppercase">Tu acceso</td></tr>
            <tr><td style="padding:16px 18px">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="font:400 13px/1.7 Montserrat,Arial,sans-serif;color:${ink}">
                <tr><td width="120" style="color:${muted}">Correo</td><td><b>${escapeHtml(user.email)}</b></td></tr>
                <tr><td style="color:${muted}">Rol</td><td><span style="display:inline-block;background:${accent};color:#fff;font:700 11px/1 Montserrat,Arial,sans-serif;padding:5px 10px;border-radius:999px;letter-spacing:.06em;text-transform:uppercase">${escapeHtml(rolLabel)}</span></td></tr>
                ${invitadoPor ? `<tr><td style="color:${muted}">Invitado por</td><td>${escapeHtml(invitadoPor)}</td></tr>` : ''}
              </table>
            </td></tr>
          </table>

          <div style="font:700 13px/1 Montserrat,Arial,sans-serif;color:${brand};margin:0 0 10px;letter-spacing:.05em;text-transform:uppercase">Qué puedes hacer</div>
          <ul style="margin:0 0 24px;padding:0 0 0 18px;font:400 13px/1.7 Montserrat,Arial,sans-serif;color:${ink}">
            ${bullets.map(b => `<li style="margin:2px 0">${escapeHtml(b)}</li>`).join('')}
          </ul>

          ${MFA_REQUIRED_ROLES.includes(String(user.rol).toLowerCase()) ? `
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #F0C674;background:#FFFBEB;border-radius:10px;margin:0 0 24px">
            <tr><td style="padding:16px 18px">
              <div style="font:700 12px/1 Montserrat,Arial,sans-serif;color:#B45309;letter-spacing:.12em;text-transform:uppercase;margin:0 0 8px">⚠ Verificación en dos pasos requerida</div>
              <div style="font:400 13px/1.6 Montserrat,Arial,sans-serif;color:${ink};margin:0 0 12px">
                Tu rol <b>${escapeHtml(rolLabel)}</b> requiere que tu cuenta Google tenga <b>verificación en dos pasos (2FA)</b> activa. Sin esto, el sistema puede rechazar tu inicio de sesión.
              </div>
              <div style="font:700 12px/1 Montserrat,Arial,sans-serif;color:${brand};margin:0 0 8px;letter-spacing:.05em;text-transform:uppercase">Antes de tu primer login</div>
              <ol style="margin:0;padding:0 0 0 18px;font:400 13px/1.7 Montserrat,Arial,sans-serif;color:${ink}">
                <li>Abre <a href="https://myaccount.google.com/signinoptions/two-step-verification" style="color:${accent}">myaccount.google.com/signinoptions/two-step-verification</a></li>
                <li>Haz clic en <b>Empezar</b> y sigue el asistente (recomendado: usar Google Authenticator).</li>
                <li>Verifica que quede como <b>Activada</b>.</li>
                <li>Regresa a este correo y entra a Polipay POS Settlement.</li>
              </ol>
            </td></tr>
          </table>
          ` : ''}

          <div style="font:700 13px/1 Montserrat,Arial,sans-serif;color:${brand};margin:0 0 10px;letter-spacing:.05em;text-transform:uppercase">Cómo entrar</div>
          <ol style="margin:0 0 22px;padding:0 0 0 18px;font:400 13px/1.7 Montserrat,Arial,sans-serif;color:${ink}">
            <li>Abre el sistema en el enlace de abajo.</li>
            <li>Haz clic en <b>Acceder con Google</b>.</li>
            <li>Selecciona la cuenta <b>${escapeHtml(user.email)}</b> (debe ser una cuenta Google real con ese correo).</li>
          </ol>

          <div style="text-align:center;margin:8px 0 18px">
            <a href="${escapeHtml(appUrl)}" style="display:inline-block;background:${accent};color:#fff;text-decoration:none;font:700 13px/1 Montserrat,Arial,sans-serif;padding:14px 26px;border-radius:8px;letter-spacing:.04em">Entrar a Polipay POS Settlement →</a>
          </div>

          <div style="font:400 12px/1.6 Montserrat,Arial,sans-serif;color:${muted};margin:20px 0 0;padding:14px 16px;background:#f9fafb;border:1px solid ${line};border-radius:8px">
            <b style="color:${ink}">Solo cuentas autorizadas.</b> El sistema acepta login únicamente con Google usando este correo. Si no reconoces esta invitación, ignora este mensaje o escribe a <a href="mailto:ops.agregador@polipay.io" style="color:${accent}">ops.agregador@polipay.io</a>.
          </div>
        </td></tr>

        <!-- Footer meta -->
        <tr><td style="padding:22px 32px 26px;border-top:1px solid ${line};font:400 12px/1.6 Montserrat,Arial,sans-serif;color:${muted}">
          Este correo se envía automáticamente al dar de alta un usuario. Sistema: polipay-conciliacion-liquidacion.onrender.com
        </td></tr>

        <!-- Franja negra final -->
        <tr><td style="background:${brand};padding:14px 32px">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
            <td style="font:700 11px/1 Montserrat,Arial,sans-serif;color:#fff;letter-spacing:.09em;text-transform:uppercase">Polipay POS Settlement</td>
            <td align="right" style="font:700 11px/1 Montserrat,Arial,sans-serif;color:#fff;letter-spacing:.09em;text-transform:uppercase">ops.agregador@polipay.io</td>
          </tr></table>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
  const textFallback = `Bienvenido/a a ${sistema}.\nAcceso: ${user.email} (rol ${rolLabel}). Entra con Google en ${appUrl}.`;
  return { subject, html, textFallback };
}

// Preview HTML del correo de bienvenida (solo admin; para diseñar sin enviar).
app.get('/api/usuarios/bienvenida-preview.html', auth, requiereRol('admin', 'cards_admin'), (req, res) => {
  const nombre = String(req.query.nombre || 'Nombre Apellido');
  const email = String(req.query.email || 'nuevo.usuario@polipay.io');
  const rol = ROLES_VALIDOS.includes(String(req.query.rol || '')) ? String(req.query.rol) : 'operador';
  const invitadoPor = String(req.query.por || (req.user.nombre || req.user.email || ''));
  const { html } = armarBienvenidaHTML({ nombre, email, rol }, invitadoPor, { logoSrc: '/public/logo.png' });
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

/* ============================================================================
   Correo de ALERTA de seguridad (Fase 3.2). Misma paleta Polipay que los
   otros correos. Un solo layout para todas las reglas; el contenido
   (regla_titulo, motivo, campos, sugerencia) lo pasa lib/alertas.js.
   ========================================================================= */
function armarAlertaHTML(a, logoSrc) {
  const brand = '#051B3B', accent = '#3083F4', muted = '#667085', line = '#e5e7eb', ink = '#1A1A1A', warn = '#B45309';
  const logo = logoSrc || 'cid:polipay-logo';
  const subject = `⚠️ Alerta de seguridad — ${a.regla_titulo}`;
  const filas = (a.campos || []).map(([k, v]) => `<tr><td width="150" style="color:${muted};padding:6px 0">${escapeHtml(k)}</td><td style="padding:6px 0"><b>${escapeHtml(String(v == null ? '—' : v))}</b></td></tr>`).join('');
  const cuando = a.cuando ? new Date(a.cuando).toLocaleString('es-MX') : new Date().toLocaleString('es-MX');
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(subject)}</title>
</head><body style="margin:0;padding:0;background:#f4f6fb;font-family:Montserrat,Arial,sans-serif;color:${ink}">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f6fb;padding:24px 0">
    <tr><td align="center">
      <table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;background:#fff;border:1px solid ${line};border-radius:12px;overflow:hidden">
        <tr><td style="background:#ffffff;padding:26px 32px;border-bottom:1px solid ${line}">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
            <td><img src="${logo}" alt="Polipay" height="34" style="display:block;height:34px;border:0"></td>
            <td align="right" style="font:700 11px/1 Montserrat,Arial,sans-serif;color:${brand};letter-spacing:.12em;text-transform:uppercase">Polipay POS Settlement</td>
          </tr></table>
        </td></tr>
        <tr><td style="height:6px;background:${warn}"></td></tr>
        <tr><td style="padding:34px 40px 8px">
          <div style="font:700 12px/1 Montserrat,Arial,sans-serif;color:${warn};letter-spacing:.14em;text-transform:uppercase;margin:0 0 10px">⚠ Alerta de seguridad</div>
          <div style="font:700 22px/1.25 Montserrat,Arial,sans-serif;color:${brand};margin:0 0 8px">${escapeHtml(a.regla_titulo)}</div>
          <div style="font:400 14px/1.6 Montserrat,Arial,sans-serif;color:${muted};margin:0 0 22px">${escapeHtml(a.motivo)}</div>

          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid ${line};border-radius:10px;overflow:hidden;margin:0 0 24px">
            <tr><td style="padding:14px 18px;background:#f9fafb;border-bottom:1px solid ${line};font:700 11px/1 Montserrat,Arial,sans-serif;color:${muted};letter-spacing:.12em;text-transform:uppercase">Detalles del evento</td></tr>
            <tr><td style="padding:14px 18px">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="font:400 13px/1.7 Montserrat,Arial,sans-serif;color:${ink}">
                ${filas}
                <tr><td width="150" style="color:${muted};padding:6px 0">Cuándo</td><td style="padding:6px 0"><b>${escapeHtml(cuando)}</b></td></tr>
              </table>
            </td></tr>
          </table>

          <div style="font:700 13px/1 Montserrat,Arial,sans-serif;color:${brand};margin:0 0 10px;letter-spacing:.05em;text-transform:uppercase">Sugerencia</div>
          <div style="font:400 13px/1.7 Montserrat,Arial,sans-serif;color:${ink};margin:0 0 22px">${escapeHtml(a.sugerencia)}</div>

          <div style="text-align:center;margin:8px 0 18px">
            <a href="https://polipay-conciliacion-liquidacion.onrender.com" style="display:inline-block;background:${accent};color:#fff;text-decoration:none;font:700 13px/1 Montserrat,Arial,sans-serif;padding:14px 26px;border-radius:8px;letter-spacing:.04em">Abrir Bitácora en Polipay POS Settlement →</a>
          </div>

          <div style="font:400 12px/1.6 Montserrat,Arial,sans-serif;color:${muted};margin:20px 0 0;padding:14px 16px;background:#f9fafb;border:1px solid ${line};border-radius:8px">
            Estas alertas se envían automáticamente cuando el sistema detecta un patrón que amerita revisión. Si crees que es un falso positivo, ajustamos los umbrales.
          </div>
        </td></tr>
        <tr><td style="padding:22px 32px 26px;border-top:1px solid ${line};font:400 12px/1.6 Montserrat,Arial,sans-serif;color:${muted}">
          Sistema: polipay-conciliacion-liquidacion.onrender.com
        </td></tr>
        <tr><td style="background:${brand};padding:14px 32px">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
            <td style="font:700 11px/1 Montserrat,Arial,sans-serif;color:#fff;letter-spacing:.09em;text-transform:uppercase">Polipay POS Settlement</td>
            <td align="right" style="font:700 11px/1 Montserrat,Arial,sans-serif;color:#fff;letter-spacing:.09em;text-transform:uppercase">ops.agregador@polipay.io</td>
          </tr></table>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
  const textFallback = `[Alerta de seguridad] ${a.regla_titulo}\n${a.motivo}\n` + (a.campos || []).map(([k, v]) => `${k}: ${v}`).join('\n') + `\nCuándo: ${cuando}\nSugerencia: ${a.sugerencia}`;
  return { subject, html, textFallback };
}

// Preview HTML por regla (solo admin). Ejemplos: /api/alertas/preview.html?regla=login_fail_ip
app.get('/api/alertas/preview.html', auth, requiereRol('admin'), (req, res) => {
  const reglaId = String(req.query.regla || 'login_fail_ip');
  const regla = AL.REGLAS.find(r => r.id === reglaId) || AL.REGLAS[0];
  // Fila sintética para renderizar el correo con valores de ejemplo.
  const filaSample = { usuario: 'Alfonso García', rol: 'admin', accion: 'login_fail', detalle: 'no_autorizado: ejemplo@externo.com', ip: '187.132.44.10', resource_id: 42, ts: new Date().toISOString() };
  const det = regla.detalles(filaSample, { n: 7 });
  const { html } = armarAlertaHTML({ regla_titulo: regla.titulo, motivo: det.motivo, campos: det.campos, sugerencia: det.sugerencia, cuando: filaSample.ts }, '/public/logo.png');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

// Envío manual de correo de prueba (admin). Útil para verificar SES + diseño sin esperar un evento.
app.post('/api/alertas/prueba', auth, requiereRol('admin'), async (req, res) => {
  if (!sesEnabled()) return res.status(503).json({ error: 'ses_no_configurado' });
  if (!AL.ALERTAS_HABILITADAS) return res.status(503).json({ error: 'alertas_deshabilitadas' });
  const to = await (async () => {
    const rows = (await db.query("select email, email_cifrado, nombre, nombre_cifrado from usuarios where rol='admin' and activo=true")).rows;
    return rows.map(u => {
      const email = descifraTexto(u.email_cifrado, u.email);
      const nombre = descifraTexto(u.nombre_cifrado, u.nombre) || email;
      return nombre ? `"${nombre}" <${email}>` : email;
    });
  })();
  if (!to.length) return res.status(400).json({ error: 'sin_admins' });
  const { subject, html, textFallback } = armarAlertaHTML({
    regla_titulo: 'Correo de prueba',
    motivo: 'Este es un envío manual desde el endpoint /api/alertas/prueba. Si lo recibes, SES + destinatarios admin están configurados correctamente.',
    campos: [['Solicitado por', req.user.nombre || req.user.email], ['IP', realIp(req)], ['Ambiente', db.kind()]],
    sugerencia: 'Ninguna acción requerida. Este es un correo de prueba.',
    cuando: new Date().toISOString(),
  }, 'cid:polipay-logo');
  try {
    const logoPath = path.join(__dirname, 'public', 'logo.png');
    const logoBuf = require('fs').readFileSync(logoPath);
    const messageId = await sendSES({ to, subject, html, textFallback, inlineImages: [{ cid: 'polipay-logo', filename: 'polipay-logo.png', contentType: 'image/png', content: logoBuf }] });
    await bit(req, 'alerta_prueba', `enviada a ${to.length} admin(s)`);
    res.json({ ok: true, enviados: to.length, messageId });
  } catch (e) {
    await bit(req, 'alerta_prueba_error', e.message, { success: false });
    res.status(500).json({ error: 'ses_error', mensaje: e.message });
  }
});

/* ============================================================================
   WORM · Snapshot diario de bitácora (Sprint 3.3). Sin AWS: se envía como
   adjunto cifrado por correo a los admins. Reusa ENCRYPTION_KEY_V1.
   ========================================================================= */
function armarWormHTML(s, logoSrc) {
  const brand = '#051B3B', accent = '#3083F4', muted = '#667085', line = '#e5e7eb', ink = '#1A1A1A';
  const logo = logoSrc || 'cid:polipay-logo';
  const subject = `[WORM] Bitácora del ${s.fecha} · ${s.n_registros} registros`;
  const cuando = new Date().toLocaleString('es-MX');
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#f4f6fb;font-family:Montserrat,Arial,sans-serif;color:${ink}">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f6fb;padding:24px 0"><tr><td align="center">
    <table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;background:#fff;border:1px solid ${line};border-radius:12px;overflow:hidden">
      <tr><td style="background:#ffffff;padding:26px 32px;border-bottom:1px solid ${line}">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
          <td><img src="${logo}" alt="Polipay" height="34" style="display:block;height:34px;border:0"></td>
          <td align="right" style="font:700 11px/1 Montserrat,Arial,sans-serif;color:${brand};letter-spacing:.12em;text-transform:uppercase">Polipay POS Settlement</td>
        </tr></table>
      </td></tr>
      <tr><td style="height:6px;background:${accent}"></td></tr>
      <tr><td style="padding:34px 40px 8px">
        <div style="font:700 12px/1 Montserrat,Arial,sans-serif;color:${accent};letter-spacing:.14em;text-transform:uppercase;margin:0 0 10px">WORM · Snapshot de auditoría</div>
        <div style="font:700 22px/1.25 Montserrat,Arial,sans-serif;color:${brand};margin:0 0 8px">Bitácora del ${escapeHtml(s.fecha)}</div>
        <div style="font:400 14px/1.6 Montserrat,Arial,sans-serif;color:${muted};margin:0 0 22px">
          Copia inmutable de la bitácora del día para retención de auditoría. Archiva este correo (o configura auto-archive en Gmail) para conservar la evidencia por al menos 90 días.
        </div>

        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid ${line};border-radius:10px;overflow:hidden;margin:0 0 24px">
          <tr><td style="padding:14px 18px;background:#f9fafb;border-bottom:1px solid ${line};font:700 11px/1 Montserrat,Arial,sans-serif;color:${muted};letter-spacing:.12em;text-transform:uppercase">Contenido</td></tr>
          <tr><td style="padding:14px 18px">
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="font:400 13px/1.7 Montserrat,Arial,sans-serif;color:${ink}">
              <tr><td width="200" style="color:${muted}">Día cubierto</td><td><b>${escapeHtml(s.fecha)}</b></td></tr>
              <tr><td style="color:${muted}">Registros</td><td><b>${s.n_registros}</b></td></tr>
              <tr><td style="color:${muted}">SHA-256 (plaintext)</td><td style="font-family:monospace;font-size:11px;word-break:break-all">${escapeHtml(s.hash)}</td></tr>
              <tr><td style="color:${muted}">Tamaño cifrado</td><td>${s.bytes} bytes</td></tr>
              <tr><td style="color:${muted}">Origen</td><td>${escapeHtml(s.origen || 'auto')}</td></tr>
              <tr><td style="color:${muted}">Enviado</td><td>${escapeHtml(cuando)}</td></tr>
            </table>
          </td></tr>
        </table>

        <div style="font:700 13px/1 Montserrat,Arial,sans-serif;color:${brand};margin:0 0 10px;letter-spacing:.05em;text-transform:uppercase">Cómo descifrar el adjunto</div>
        <div style="font:400 13px/1.7 Montserrat,Arial,sans-serif;color:${ink};margin:0 0 12px">
          El adjunto <code>bitacora_${escapeHtml(s.fecha)}.jsonl.enc</code> está cifrado con AES-256-GCM. Para leerlo necesitas la variable <code>ENCRYPTION_KEY_V1</code> (guardada en Render, respalda una copia en 1Password).
        </div>
        <pre style="background:#0b1220;color:#e5e7eb;font:400 11px/1.5 Menlo,monospace;padding:14px 16px;border-radius:8px;overflow-x:auto;margin:0 0 22px">ENCRYPTION_KEY_V1=&lt;pega tu llave&gt; \\
node -e "
const fs=require('fs'), c=require('crypto');
const s=fs.readFileSync('bitacora_${escapeHtml(s.fecha)}.jsonl.enc','utf8').split(':');
const iv=Buffer.from(s[1],'base64'), ct=Buffer.from(s[2],'base64'), tag=Buffer.from(s[3],'base64');
const d=c.createDecipheriv('aes-256-gcm',Buffer.from(process.env.ENCRYPTION_KEY_V1,'hex'),iv);
d.setAuthTag(tag);
console.log(Buffer.concat([d.update(ct),d.final()]).toString('utf8'));
" &gt; bitacora_${escapeHtml(s.fecha)}.jsonl</pre>

        <div style="font:400 12px/1.6 Montserrat,Arial,sans-serif;color:${muted};margin:20px 0 0;padding:14px 16px;background:#f9fafb;border:1px solid ${line};border-radius:8px">
          <b style="color:${ink}">Integridad:</b> el SHA-256 del texto plano queda registrado tanto aquí como en la tabla worm_snapshots. Cualquier cambio retroactivo en la bitácora se detecta comparando ese hash con el que da el descifrado.
        </div>
      </td></tr>
      <tr><td style="padding:22px 32px 26px;border-top:1px solid ${line};font:400 12px/1.6 Montserrat,Arial,sans-serif;color:${muted}">
        Sistema: polipay-conciliacion-liquidacion.onrender.com · No respondas a este correo.
      </td></tr>
      <tr><td style="background:${brand};padding:14px 32px">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
          <td style="font:700 11px/1 Montserrat,Arial,sans-serif;color:#fff;letter-spacing:.09em;text-transform:uppercase">Polipay POS Settlement</td>
          <td align="right" style="font:700 11px/1 Montserrat,Arial,sans-serif;color:#fff;letter-spacing:.09em;text-transform:uppercase">ops.agregador@polipay.io</td>
        </tr></table>
      </td></tr>
    </table>
  </td></tr></table>
</body></html>`;
  const textFallback = `[WORM] Bitácora del ${s.fecha} · ${s.n_registros} registros · SHA-256 ${s.hash}. Adjunto cifrado en bitacora_${s.fecha}.jsonl.enc — usa ENCRYPTION_KEY_V1 para descifrar.`;
  return { subject, html, textFallback };
}

// Dependencias reutilizables para lib/worm.js
function wormDeps() {
  return {
    db, C,
    adminEmails: async () => {
      const rows = (await db.query("select email, email_cifrado, nombre, nombre_cifrado from usuarios where rol='admin' and activo=true")).rows;
      return rows.map(u => {
        const email = descifraTexto(u.email_cifrado, u.email);
        const nombre = descifraTexto(u.nombre_cifrado, u.nombre) || email;
        return nombre ? `"${nombre}" <${email}>` : email;
      });
    },
    armarWormHTML,
    sendSES,
    inlineImages: (function () {
      try { const buf = require('fs').readFileSync(path.join(__dirname, 'public', 'logo.png')); return [{ cid: 'polipay-logo', filename: 'polipay-logo.png', contentType: 'image/png', content: buf }]; }
      catch (_e) { return []; }
    })(),
  };
}

// Preview HTML del correo WORM (admin) — sin datos sensibles, solo diseño.
app.get('/api/worm/preview.html', auth, requiereRol('admin'), (_req, res) => {
  const { html } = armarWormHTML({
    fecha: WORM.isoDia(WORM.ayerUTC()),
    n_registros: 42,
    hash: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2',
    bytes: 12345,
    origen: 'preview',
  }, '/public/logo.png');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

// Ejecuta el snapshot manualmente (admin). fecha opcional (YYYY-MM-DD); default ayer UTC.
app.post('/api/worm/enviar', auth, requiereRol('admin'), async (req, res) => {
  if (!sesEnabled()) return res.status(503).json({ error: 'ses_no_configurado' });
  const fecha = String(req.query.fecha || req.body?.fecha || WORM.isoDia(WORM.ayerUTC()));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return res.status(400).json({ error: 'fecha_invalida' });
  try {
    const r = await WORM.ejecutar(wormDeps(), fecha, 'manual');
    if (!r.ok) return res.status(409).json(r);
    await bit(req, 'worm_enviar', `${fecha}: ${r.n_registros} registros → ${r.enviados_a} admin(s)`, { resource_type: 'worm', resource_id: fecha });
    res.json(r);
  } catch (e) {
    await bit(req, 'worm_enviar_error', `${fecha}: ${e.message}`, { success: false });
    res.status(500).json({ error: 'worm_error', mensaje: e.message });
  }
});

// Estado: últimos snapshots + días pendientes desde el más antiguo con bitácora.
app.get('/api/worm/status', auth, requiereRol('admin'), async (_req, res) => {
  const snaps = (await db.query('select fecha::text as fecha, n_registros, hash_sha256, bytes_cifrado, message_id, enviado_at, origen from worm_snapshots order by fecha desc limit 60')).rows;
  const cont = (await db.query('select count(*)::int as n from worm_snapshots')).rows[0].n;
  res.json({ total: cont, ultimos: snaps, habilitado: String(process.env.WORM_HABILITADO || 'true').toLowerCase() !== 'false' });
});

/* ============================================================================
   Correo de notificación al COMERCIO por una disputa (Sprint 7 Disputas).
   Usa la misma paleta Polipay y logo inline. Se llama para CB, refund y dup.
   ========================================================================= */
function armarNotifDisputaHTML(n, opts) {
  opts = opts || {};
  const brand = '#051B3B', accent = '#3083F4', muted = '#6b7280', line = '#e5e7eb', ink = '#111827', warnBg = '#FFF7ED', warnBorder = '#FDBA74', warnInk = '#7C2D12';
  const logo = opts.logoSrc || 'cid:polipay-logo';
  const tipoTxt = n.tipo === 'refund' ? 'Notificación de devolución sospechosa' : n.tipo === 'duplicate' ? 'Notificación de posible duplicado' : 'Notificación de contracargo';
  const subject = `[${n.folio}] ${tipoTxt}`;
  // Filas fijas de la plantilla (17 filas si es CB, subset para refund/dup). Etiquetas + valor.
  const rowsInput = Array.isArray(n.filas) ? n.filas : (n.campos || []);
  const filasHtml = rowsInput.filter(f => f && f.length >= 2).map(([k, v, extra]) => {
    const val = v == null || v === '' ? '—' : String(v);
    const suffix = extra ? ` <span style="color:${accent}">${escapeHtml(extra)}</span>` : '';
    return `<tr><td width="45%" style="padding:12px 16px;border-top:1px solid ${line};font:400 13px/1.4 Arial,Helvetica,sans-serif;color:${muted}">${escapeHtml(k)}</td><td style="padding:12px 16px;border-top:1px solid ${line};font:700 13px/1.4 Arial,Helvetica,sans-serif;color:${ink}">${escapeHtml(val)}${suffix}</td></tr>`;
  }).join('');
  const docs = Array.isArray(n.documentos) && n.documentos.length ? n.documentos : null;
  const grupoNombre = n.grupo_nombre || n.destinatario_nombre || 'cliente';
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(subject)}</title>
</head><body style="margin:0;padding:0;background:#f5f6f8;font-family:Arial,Helvetica,sans-serif;color:${ink}">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f5f6f8;padding:24px 0"><tr><td align="center">
    <table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;background:#ffffff;border:1px solid ${line};border-radius:14px;overflow:hidden">
      <!-- Header: logo + línea azul -->
      <tr><td style="padding:28px 36px 0"><img src="${logo}" alt="Polipay" height="34" style="display:block;height:34px;border:0"></td></tr>
      <tr><td style="padding:14px 36px 0"><div style="height:4px;background:${accent};border-radius:2px;width:64px"></div></td></tr>
      <!-- Subtítulo y folio -->
      <tr><td style="padding:20px 36px 0;font:400 14px/1.5 Arial,Helvetica,sans-serif;color:${muted}">${escapeHtml(tipoTxt)} · Folio <b style="color:${ink}">${escapeHtml(n.folio || '')}</b></td></tr>
      <!-- Saludo -->
      <tr><td style="padding:28px 36px 0;font:400 14px/1.6 Arial,Helvetica,sans-serif;color:${ink}">Estimado <b>${escapeHtml(grupoNombre)}</b>,</td></tr>
      <!-- Descripción -->
      <tr><td style="padding:16px 36px 8px;font:400 14px/1.6 Arial,Helvetica,sans-serif;color:${ink}">
        ${n.tipo === 'refund'
          ? 'Se ha registrado una <b>devolución sospechosa</b> sobre una de sus transacciones. Es necesario que revisen el caso y, de proceder, nos hagan llegar la evidencia <b>antes de la fecha límite</b>.'
          : n.tipo === 'duplicate'
            ? 'Hemos detectado una <b>posible transacción duplicada</b> en su comercio. Es necesario que revisen el caso y nos hagan llegar la evidencia <b>antes de la fecha límite</b> para dictaminar si es válida.'
            : 'Se ha registrado un <b>contracargo</b> sobre una de sus transacciones. Es necesario que revisen el caso y, de proceder, nos hagan llegar la evidencia <b>antes de la fecha límite</b> para poder representar la disputa ante el adquirente.'}
      </td></tr>
      ${n.mensaje_extra ? `
      <!-- Mensaje del operador -->
      <tr><td style="padding:12px 36px 0"><div style="background:#f3f4f6;border-radius:10px;padding:12px 16px;font:400 13px/1.6 Arial,Helvetica,sans-serif;color:${ink}">${escapeHtml(n.mensaje_extra).replace(/\r?\n/g, '<br>')}</div></td></tr>` : ''}
      <!-- Tabla de datos -->
      <tr><td style="padding:20px 36px 0">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse">${filasHtml}</table>
      </td></tr>
      ${docs ? `
      <!-- Documentos requeridos -->
      <tr><td style="padding:28px 36px 0">
        <div style="font:700 14px/1.4 Arial,Helvetica,sans-serif;color:${ink};margin:0 0 8px">Documentos requeridos (según el código de razón):</div>
        <ul style="margin:0;padding:0 0 0 20px;font:400 13px/1.7 Arial,Helvetica,sans-serif;color:${ink}">${docs.map(d => `<li>${escapeHtml(d)}</li>`).join('')}</ul>
      </td></tr>` : ''}
      ${n.tipo === 'refund' ? `
      <!-- CTA para responder por correo (devoluciones sospechosas) -->
      <tr><td style="padding:24px 36px 0">
        <div style="background:#EDEEF7;border:1px solid #ABCAE9;color:#0F56AC;padding:12px 16px;border-radius:12px;font:400 13px/1.55 Arial,Helvetica,sans-serif">
          Cuenta con <b>3 días hábiles</b> (hasta el <b>${escapeHtml(n.fecha_limite_respuesta || '—')}</b>) para atender este requerimiento. Por favor valide que la devolución tenga una <b>venta previa</b>. Si la devolución <b>procede</b> (o no recibimos su respuesta a tiempo), el monto <b>será retenido de su siguiente liquidación</b>.
        </div>
      </td></tr>
      <tr><td style="padding:22px 36px 0">
        <div style="font:700 13px/1.4 Arial,Helvetica,sans-serif;color:${ink};margin-bottom:10px">Responda a este correo con:</div>
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
          <td style="padding-right:5px" width="50%"><a href="mailto:${SES_FROM}?subject=PROCEDE%20${encodeURIComponent(n.folio || '')}&body=La%20devoluci%C3%B3n%20procede." style="display:block;text-align:center;padding:12px 14px;border-radius:12px;text-decoration:none;font-weight:700;font-size:13px;background:#4BB543;color:#fff">✓ PROCEDE</a></td>
          <td style="padding-left:5px" width="50%"><a href="mailto:${SES_FROM}?subject=NO%20PROCEDE%20${encodeURIComponent(n.folio || '')}&body=La%20devoluci%C3%B3n%20NO%20procede%20porque..." style="display:block;text-align:center;padding:12px 14px;border-radius:12px;text-decoration:none;font-weight:700;font-size:13px;background:#ffffff;color:#CC0000;border:1px solid #CC0000">✗ NO PROCEDE</a></td>
        </tr></table>
        <div style="font:400 11px/1.5 Arial,Helvetica,sans-serif;color:${muted};margin-top:8px">Al presionar un botón se abre su correo con el asunto ya escrito. También puede responder este mismo hilo con <b>PROCEDE</b> o <b>NO PROCEDE</b> y el folio <b>${escapeHtml(n.folio || '')}</b> en el asunto.</div>
      </td></tr>
      ` : `
      <!-- Advertencia de retención -->
      <tr><td style="padding:24px 36px 0">
        <div style="background:${warnBg};border:1px solid ${warnBorder};border-radius:10px;padding:14px 16px;font:400 13px/1.55 Arial,Helvetica,sans-serif;color:${warnInk}">
          ${n.tipo === 'duplicate'
            ? `<span style="color:${warnInk}">⚠</span> Esta notificación <b>no genera ninguna retención por sí sola</b>. Si antes del <b>${escapeHtml(n.fecha_limite_respuesta || 'la fecha indicada')}</b> no recibimos su respuesta, o se confirma que se trata de un <b>cobro duplicado</b>, el monto de este cobro <b>será retenido de su siguiente liquidación</b> para devolverlo al tarjetahabiente.`
            : `<span style="color:${warnInk}">⚠</span> El monto de este contracargo <b>será retenido de su siguiente liquidación, el día hábil siguiente a esta notificación</b>. Si no recibimos su evidencia antes del <b>${escapeHtml(n.fecha_limite_respuesta || 'la fecha indicada')}</b>, se tomará como <b>aceptado</b>: el débito será definitivo y el caso <b>no podrá disputarse posteriormente</b>.`}
        </div>
      </td></tr>`}
      <!-- Footer -->
      <tr><td style="padding:24px 36px 32px;font:400 12px/1.55 Arial,Helvetica,sans-serif;color:${muted}">
        Este mensaje fue generado automáticamente por la plataforma de gestión de contracargos. Para responder, conserve el folio <b style="color:${ink}">${escapeHtml(n.folio || '')}</b> en el asunto.
      </td></tr>
    </table>
    <div style="max-width:640px;margin:12px auto 0;padding:0 8px;font:400 11px/1.4 Arial,Helvetica,sans-serif;color:${muted};text-align:center">Polipay · MCEB · ops.agregador@polipay.io</div>
  </td></tr></table>
</body></html>`;
  const textFallback = `[${n.folio}] ${tipoTxt}. Fecha límite ${n.fecha_limite_respuesta || 'no aplica'}. Conserve el folio ${n.folio || ''} en el asunto para responder.`;
  return { subject, html, textFallback };
}

/* ============================================================================
   DESTINATARIOS del correo de notificación
   ========================================================================= */
app.get('/api/destinatarios', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const rows = (await db.query('select * from destinatarios order by activo desc, email')).rows;
  res.json(rows.map(d => ({
    ...d,
    email: descifraTexto(d.email_cifrado, d.email),
    nombre: descifraTexto(d.nombre_cifrado, d.nombre),
  })));
});
app.post('/api/destinatarios', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const b = req.body || {};
  const email = String(b.email || '').trim().toLowerCase();
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'email_invalido' });
  const tipo = ['to', 'cc', 'bcc'].includes(String(b.tipo || '').toLowerCase()) ? String(b.tipo).toLowerCase() : 'to';
  const nombreD = String(b.nombre || '').trim();
  const eHash = C.hmacEmail(email), eCif = C.encrypt(email), nCif = C.encrypt(nombreD);
  if (b.id) {
    await db.query('update destinatarios set email=$1,nombre=$2,tipo=$3,activo=$4,email_hash=$5,email_cifrado=$6,nombre_cifrado=$7 where id=$8', [email, nombreD, tipo, !!b.activo, eHash, eCif, nCif, b.id]);
  } else {
    await db.query('insert into destinatarios(email,nombre,tipo,activo,creado_por,email_hash,email_cifrado,nombre_cifrado) values($1,$2,$3,$4,$5,$6,$7,$8) on conflict(email) do update set nombre=excluded.nombre, tipo=excluded.tipo, activo=excluded.activo, email_hash=excluded.email_hash, email_cifrado=excluded.email_cifrado, nombre_cifrado=excluded.nombre_cifrado',
      [email, nombreD, tipo, b.activo !== false, req.user.nombre, eHash, eCif, nCif]);
  }
  await bit(req, b.id ? 'destinatario_editar' : 'destinatario_alta', `${email} (${tipo})`, { resource_type: 'destinatario', resource_id: b.id });
  res.json({ ok: true });
});
app.delete('/api/destinatarios/:id', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  await db.query('delete from destinatarios where id=$1', [parseInt(req.params.id, 10)]);
  await bit(req, 'destinatario_baja', '', { resource_type: 'destinatario', resource_id: req.params.id });
  res.json({ ok: true });
});

/* ============================================================================
   DESTINATARIOS POR GRUPO DE CLIENTE — reciben SU detalle transaccional
   ========================================================================= */
app.get('/api/destinatarios-cliente', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const grupos = (await db.query('select id_grupo, nombre_cliente from grupos where activo=true order by nombre_cliente')).rows;
  const rows = (await db.query('select * from destinatarios_cliente order by id_grupo, activo desc, id')).rows
    .map(d => ({ ...d, email: descifraTexto(d.email_cifrado, d.email), nombre: descifraTexto(d.nombre_cifrado, d.nombre) }));
  const porGrupo = new Map(); rows.forEach(r => { if (!porGrupo.has(r.id_grupo)) porGrupo.set(r.id_grupo, []); porGrupo.get(r.id_grupo).push(r); });
  res.json(grupos.map(g => ({ id_grupo: g.id_grupo, nombre: g.nombre_cliente, contactos: porGrupo.get(g.id_grupo) || [] })));
});
app.post('/api/destinatarios-cliente', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const b = req.body || {};
  const idGrupo = parseInt(b.id_grupo, 10); if (!idGrupo) return res.status(400).json({ error: 'id_grupo' });
  const email = String(b.email || '').trim().toLowerCase();
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'email_invalido' });
  const tipo = ['to', 'cc', 'bcc'].includes(String(b.tipo || '').toLowerCase()) ? String(b.tipo).toLowerCase() : 'to';
  const nombreD = String(b.nombre || '').trim();
  const eHash = C.hmacEmail(email), eCif = C.encrypt(email), nCif = C.encrypt(nombreD);
  if (b.id) {
    await db.query('update destinatarios_cliente set id_grupo=$1,email=$2,nombre=$3,tipo=$4,activo=$5,email_hash=$6,email_cifrado=$7,nombre_cifrado=$8 where id=$9',
      [idGrupo, email, nombreD, tipo, !!b.activo, eHash, eCif, nCif, b.id]);
  } else {
    await db.query(`insert into destinatarios_cliente(id_grupo,email,nombre,tipo,activo,creado_por,email_hash,email_cifrado,nombre_cifrado)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict(id_grupo,email_hash) do update set nombre=excluded.nombre,tipo=excluded.tipo,activo=excluded.activo,email_cifrado=excluded.email_cifrado,nombre_cifrado=excluded.nombre_cifrado`,
      [idGrupo, email, nombreD, tipo, b.activo !== false, req.user.nombre, eHash, eCif, nCif]);
  }
  await bit(req, b.id ? 'destinatario_cliente_editar' : 'destinatario_cliente_alta', `grupo=${idGrupo} email=${email} (${tipo})`, { resource_type: 'destinatario_cliente', resource_id: b.id });
  res.json({ ok: true });
});
app.delete('/api/destinatarios-cliente/:id', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  await db.query('delete from destinatarios_cliente where id=$1', [parseInt(req.params.id, 10)]);
  await bit(req, 'destinatario_cliente_baja', '', { resource_type: 'destinatario_cliente', resource_id: req.params.id });
  res.json({ ok: true });
});
// Da de alta los 4 correos internos de Polipay como CC en TODOS los grupos
// de cliente activos (idempotente: si ya existe con ese email en el grupo, lo
// omite). Sirve para dejar traza interna de cada envío "Detalle por cliente".
app.post('/api/destinatarios-cliente/sync-cc-polipay', auth, requiereRol('admin'), async (req, res) => {
  if (!dbReady(res)) return;
  const CC = [
    { email: 'alfonso.garcia@polipay.io',  nombre: 'Alfonso García' },
    { email: 'laura.acosta@polipay.io',    nombre: 'Laura Acosta' },
    { email: 'brandon.arroyo@polipay.io',  nombre: 'Brandon Arroyo' },
    { email: 'lizette.trejo@polipay.io',   nombre: 'Lizette Trejo' },
  ];
  const grupos = (await db.query('select id_grupo from grupos where activo=true order by id_grupo')).rows;
  let creados = 0, actualizados = 0;
  for (const g of grupos) {
    for (const c of CC) {
      const eHash = C.hmacEmail(c.email);
      const eCif = C.encrypt(c.email);
      const nCif = C.encrypt(c.nombre);
      const existe = (await db.query('select id, tipo, activo from destinatarios_cliente where id_grupo=$1 and email_hash=$2', [g.id_grupo, eHash])).rows[0];
      if (existe) {
        // Asegura que quede como CC activo aunque estuviera en otro tipo.
        if (existe.tipo !== 'cc' || !existe.activo) {
          await db.query('update destinatarios_cliente set tipo=$1, activo=true where id=$2', ['cc', existe.id]);
          actualizados++;
        }
        continue;
      }
      await db.query(
        `insert into destinatarios_cliente(id_grupo, email, email_cifrado, email_hash, nombre, nombre_cifrado, tipo, activo, creado_por)
         values($1, $2, $3, $4, $5, $6, 'cc', true, $7)`,
        [g.id_grupo, c.email, eCif, eHash, c.nombre, nCif, req.user.nombre]
      );
      creados++;
    }
  }
  await bit(req, 'destinatario_cliente_sync_polipay', `grupos=${grupos.length} · creados=${creados} · actualizados=${actualizados}`);
  res.json({ ok: true, grupos: grupos.length, creados, actualizados });
});
// Plantilla Excel para carga masiva de destinatarios "Detalle por cliente".
// Trae una fila por cada grupo activo (con el nombre ya llenado) para que el
// operador solo agregue email/nombre/tipo/activo en las filas que necesite.
app.get('/api/destinatarios-cliente/plantilla.xlsx', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const grupos = (await db.query('select nombre_cliente from grupos where activo=true order by nombre_cliente')).rows;
  const N = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const gp = t => (N.find(x => x.type === t) || {}).value;
  const hoy = `${gp('day')}/${gp('month')}/${gp('year')}`;
  const buf = await X.buildPolipayXLSX({
    title: 'Plantilla · Destinatarios "Detalle por cliente"',
    meta: `Una fila por contacto  ·  Rellena las columnas Correo, Nombre, Tipo y Activo  ·  Generado ${hoy}`,
    footer: 'Tipo: to = Para · cc = Copia · bcc = Copia oculta   ·   Activo: sí / no   ·   Grupo cliente debe coincidir con el catálogo',
    sheets: [{
      name: 'Destinatarios',
      columns: [
        { header: 'Grupo cliente', width: 30, align: 'left' },
        { header: 'Correo',        width: 34, align: 'left' },
        { header: 'Nombre',        width: 26, align: 'left' },
        { header: 'Tipo',          width: 10, align: 'center' },
        { header: 'Activo',        width: 10, align: 'center' },
      ],
      rows: grupos.map(g => [g.nombre_cliente, '', '', 'cc', 'sí']),
    }],
  });
  enviarXLSX(res, 'plantilla_destinatarios_cliente.xlsx', buf);
});
// Ingesta masiva desde Excel/CSV. Upsert por (id_grupo, email). Devuelve
// { ok, procesados, creados, actualizados, errores:[{fila,motivo}] }.
app.post('/api/destinatarios-cliente/importar', auth, requiereRol('admin'), upload.single('archivo'), validaArchivo, async (req, res) => {
  if (!dbReady(res)) return;
  let rows;
  try {
    // Parseo tolerante: la plantilla oficial trae 4 filas decorativas (POLIPAY /
    // subtítulo / meta / separador) antes del encabezado real. Leemos como AOA,
    // buscamos la fila que contenga "Grupo cliente" y de ahí armamos los objetos.
    const XLSX = require('xlsx');
    const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    if (!ws) return res.status(400).json({ error: 'sin_hojas' });
    const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' });
    let headerIdx = -1;
    for (let i = 0; i < Math.min(aoa.length, 15); i++) {
      const line = (aoa[i] || []).map(v => String(v || '').toLowerCase());
      if (line.some(c => c.includes('grupo')) && line.some(c => c.includes('correo') || c.includes('email'))) { headerIdx = i; break; }
    }
    if (headerIdx < 0) return res.status(400).json({ error: 'sin_encabezado', mensaje: 'No se encontró la fila con "Grupo cliente" y "Correo".' });
    const headers = aoa[headerIdx].map(h => String(h || '').trim());
    rows = aoa.slice(headerIdx + 1).map(r => { const o = {}; headers.forEach((h, i) => { o[h] = r[i]; }); return o; });
  } catch (e) { return res.status(400).json({ error: 'archivo_ilegible', mensaje: e.message }); }
  if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'vacio' });
  const grupos = (await db.query('select id_grupo, nombre_cliente from grupos')).rows;
  const grupoPorNombre = n => grupos.find(g => nrm(g.nombre_cliente) === nrm(n));
  const norm = s => String(s == null ? '' : s).trim();
  const truthy = v => /^(s[ií]|y|yes|true|1|activo)$/i.test(String(v || '').trim());
  const okTipo = t => ['to', 'cc', 'bcc'].includes(String(t || 'to').trim().toLowerCase());
  let procesados = 0, creados = 0, actualizados = 0;
  const errores = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const nGrupo = norm(r['Grupo cliente'] ?? r['grupo cliente'] ?? r['grupo'] ?? r.grupo_cliente);
    const email  = norm(r['Correo'] ?? r['correo'] ?? r['email'] ?? r.email).toLowerCase();
    const nombre = norm(r['Nombre'] ?? r['nombre'] ?? r.nombre);
    const tipo   = String(r['Tipo'] ?? r['tipo'] ?? 'to').trim().toLowerCase();
    const activo = r['Activo'] == null && r['activo'] == null ? true : truthy(r['Activo'] ?? r['activo']);
    if (!nGrupo || !email) continue;   // fila en blanco (por ejemplo grupo sin contactos)
    procesados++;
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { errores.push({ fila: i + 2, motivo: 'correo_invalido: ' + email }); continue; }
    if (!okTipo(tipo)) { errores.push({ fila: i + 2, motivo: 'tipo_invalido: ' + tipo }); continue; }
    const g = grupoPorNombre(nGrupo);
    if (!g) { errores.push({ fila: i + 2, motivo: 'grupo_no_existe: ' + nGrupo }); continue; }
    const eHash = C.hmacEmail(email), eCif = C.encrypt(email), nCif = C.encrypt(nombre);
    const existe = (await db.query('select id from destinatarios_cliente where id_grupo=$1 and email_hash=$2', [g.id_grupo, eHash])).rows[0];
    if (existe) {
      await db.query('update destinatarios_cliente set email=$1,email_cifrado=$2,nombre=$3,nombre_cifrado=$4,tipo=$5,activo=$6 where id=$7',
        [email, eCif, nombre, nCif, tipo, activo, existe.id]);
      actualizados++;
    } else {
      await db.query(
        `insert into destinatarios_cliente(id_grupo, email, email_cifrado, email_hash, nombre, nombre_cifrado, tipo, activo, creado_por)
         values($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [g.id_grupo, email, eCif, eHash, nombre, nCif, tipo, activo, req.user.nombre]);
      creados++;
    }
  }
  await bit(req, 'destinatario_cliente_import', `procesados=${procesados} · creados=${creados} · actualizados=${actualizados} · errores=${errores.length}`);
  res.json({ ok: true, procesados, creados, actualizados, errores });
});

/* ============================================================================
   ENVÍO POR AMAZON SES (SendRawEmail con adjuntos)
   Credenciales por env: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION.
   Remitente verificado: SES_FROM (por defecto ops.agregador@polipay.io).
   ========================================================================= */
function sesEnabled() {
  return !!(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY && process.env.AWS_REGION);
}
const SES_FROM = process.env.SES_FROM || 'ops.agregador@polipay.io';
const SES_FROM_NAME = process.env.SES_FROM_NAME || 'Polipay · Operaciones · MCEB';

const { parseDir, fmtDir } = require('./lib/mime-dir.js');
function buildMime({ from, fromName, to, cc, bcc, subject, html, attachments, inlineImages, textFallback, headers }) {
  // Estructura MIME:
  // multipart/mixed (adjuntos)
  //   └─ multipart/related (imágenes inline via cid:)
  //         └─ multipart/alternative (text + html)
  //         └─ imágenes inline
  //   └─ adjuntos (xlsx, etc.)
  const rand = () => 'polipay_' + Math.random().toString(36).slice(2);
  const bMixed = rand(), bRelated = rand(), bAlt = rand();
  const enc = s => `=?UTF-8?B?${Buffer.from(String(s), 'utf8').toString('base64')}?=`;
  const b64 = buf => buf.toString('base64').replace(/(.{76})/g, '$1\r\n');
  const L = [];
  L.push(`From: ${fromName ? `${enc(fromName)} <${from}>` : from}`);
  if (to && to.length) L.push(`To: ${to.map(fmtDir).join(', ')}`);
  if (cc && cc.length) L.push(`Cc: ${cc.map(fmtDir).join(', ')}`);
  // BCC deliberadamente NO en headers (queda oculto). SES lo entrega via Destinations.
  L.push(`Subject: ${enc(subject)}`);
  // Encabezados extra (p. ej. In-Reply-To / References para que un correo caiga en el mismo hilo que otro). Solo valores simples, sin saltos de línea.
  for (const [k, v] of Object.entries(headers || {})) if (/^[A-Za-z-]+$/.test(k) && v) L.push(`${k}: ${String(v).replace(/[\r\n]+/g, ' ')}`);
  L.push('MIME-Version: 1.0');
  L.push(`Content-Type: multipart/mixed; boundary="${bMixed}"`);
  L.push('');
  L.push(`--${bMixed}`);
  L.push(`Content-Type: multipart/related; boundary="${bRelated}"`);
  L.push('');
  L.push(`--${bRelated}`);
  L.push(`Content-Type: multipart/alternative; boundary="${bAlt}"`);
  L.push('');
  const textFb = textFallback || 'Correo automático de Polipay POS Settlement. Consulta el detalle en la versión HTML de este mensaje.';
  L.push(`--${bAlt}`);
  L.push('Content-Type: text/plain; charset=UTF-8');
  L.push('Content-Transfer-Encoding: base64');
  L.push('');
  L.push(b64(Buffer.from(textFb, 'utf8')));
  L.push(`--${bAlt}`);
  L.push('Content-Type: text/html; charset=UTF-8');
  L.push('Content-Transfer-Encoding: base64');
  L.push('');
  L.push(b64(Buffer.from(html, 'utf8')));
  L.push(`--${bAlt}--`);
  // imágenes inline (referenciadas en el HTML como cid:<cid>)
  for (const img of (inlineImages || [])) {
    L.push(`--${bRelated}`);
    L.push(`Content-Type: ${img.contentType || 'image/png'}`);
    L.push('Content-Transfer-Encoding: base64');
    L.push(`Content-ID: <${img.cid}>`);
    L.push(`Content-Disposition: inline; filename="${img.filename || (img.cid + '.png')}"`);
    L.push('');
    L.push(b64(img.content));
  }
  L.push(`--${bRelated}--`);
  // adjuntos regulares (xlsx)
  for (const a of (attachments || [])) {
    L.push(`--${bMixed}`);
    L.push(`Content-Type: ${a.contentType || 'application/octet-stream'}; name="${a.filename}"`);
    L.push('Content-Transfer-Encoding: base64');
    L.push(`Content-Disposition: attachment; filename="${a.filename}"`);
    L.push('');
    L.push(b64(a.content));
  }
  L.push(`--${bMixed}--`);
  return L.join('\r\n');
}

async function sendSES({ to, cc, bcc, subject, html, attachments, inlineImages, textFallback, headers, fromName }) {
  const { SESClient, SendRawEmailCommand } = require('@aws-sdk/client-ses');
  const client = new SESClient({
    region: process.env.AWS_REGION,
    credentials: { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY },
  });
  const raw = buildMime({ from: SES_FROM, fromName: fromName || SES_FROM_NAME, to, cc, bcc, subject, html, attachments, inlineImages, textFallback, headers });
  // Destinations debe incluir TODOS (To+Cc+Bcc). El BCC no aparece en headers, así queda oculto.
  const Destinations = [...(to || []), ...(cc || []), ...(bcc || [])].map(a => parseDir(a).email);
  const cmd = new SendRawEmailCommand({
    RawMessage: { Data: Buffer.from(raw, 'utf8') },
    Destinations,
  });
  const out = await client.send(cmd);
  return out.MessageId;
}

/* ============================================================================
   NOTIFICAR CORTE — envía el informe a los destinatarios activos, con
   layout.xlsx + reporte.xlsx adjuntos generados en memoria.
   ========================================================================= */
async function armarAdjuntosCorte(idCorte) {
  const c = (await db.query('select *, fecha_liq_iso::text as fli from cortes where id_corte=$1', [idCorte])).rows[0];
  if (!c) throw new Error('corte_no_existe');
  const cal = (await db.query('select * from calculos where corte_id=$1 order by id', [c.id_corte])).rows
    .map(x => ({ ...x, calc: typeof x.calc === 'string' ? JSON.parse(x.calc) : x.calc }));
  // Layout (mismo formato que /api/cortes/:id/layout.xlsx)
  const dom = [], amex = [];
  for (const x of cal) { const o = ordenesDeFila(x); dom.push(...o.dom); amex.push(...o.amex); }
  const orders = [...dom, ...amex];
  const pz = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: '2-digit', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const gp = t => (pz.find(p => p.type === t) || {}).value || '';
  const referencia = Number(`1${gp('day')}${gp('month')}${gp('year')}`);
  // Layout SPEI plano — mismo formato que el endpoint público, sin banda POLIPAY.
  const headL = [
    'Concepto',
    'Cuenta clabe del beneficiario',
    'Código del banco del beneficiario',
    'Nombre del beneficiario',
    'RFC o CURP del beneficiario',
    'Cantidad',
    'Referencia numérica',
    'Fecha de pago (Opcional, solo para transacciones futuras) Formato YYYY-mm-dd HH:mm',
  ];
  const rowsL = orders.map(o => [o.concepto, String(o.clabe || ''), Number(o.cod) || o.cod, o.razon, '', o.cant, referencia, '']);
  const layoutBuf = X.buildXLSX([{
    name: 'LAYOUT',
    aoa: [headL, ...rowsL],
    cols: [{ wch: 26 }, { wch: 24 }, { wch: 20 }, { wch: 32 }, { wch: 22 }, { wch: 16 }, { wch: 20 }, { wch: 40 }],
  }]);
  // Reporte por cliente (con estilos de la plantilla)
  const reporteBuf = await buildReporteXLSX(c, cal);
  const adj = [
    { filename: `layout_spei_corte_${c.id_corte}_${c.fli}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', content: layoutBuf },
    { filename: `reporte_cliente_corte_${c.id_corte}_${c.fli}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', content: reporteBuf },
  ];
  // Layout SEPARADO de recuperación: si hay montos que faltaron dispersar en
  // un corte anterior y se pagan en éste, se adjunta un lote SPEI aparte del
  // layout normal (nunca se mezclan). Si está bloqueado (falta CLABE/banco)
  // se omite el adjunto — el correo sale igual, sin ese archivo.
  try {
    const layoutPend = await construirLayoutPendientes(idCorte);
    if (layoutPend && !layoutPend.bloqueado) {
      adj.push({ filename: `layout_RECUPERACION_corte_${c.id_corte}_${c.fli}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', content: layoutPend.buf });
    }
  } catch (_e) { /* si falla, el correo sigue sin este adjunto */ }
  // Reporte de contracargos del día — se adjunta TAL CUAL fue subido (sin modificar).
  // Preferimos archivo_bytes_cifrado (v0.7+); fallback a archivo_bytes plaintext (legacy).
  const rep = (await db.query('select archivo_origen, archivo_bytes, archivo_bytes_cifrado, archivo_mime from contracargos_reporte_dia where fecha=$1', [c.fli])).rows[0];
  if (rep) {
    let buf = null;
    if (rep.archivo_bytes_cifrado) {
      const cifBytes = Buffer.isBuffer(rep.archivo_bytes_cifrado) ? rep.archivo_bytes_cifrado : Buffer.from(rep.archivo_bytes_cifrado);
      try { buf = C.decrypt(cifBytes.toString('utf8')); } catch (_e) { buf = null; }
    }
    if (!buf && rep.archivo_bytes) buf = Buffer.isBuffer(rep.archivo_bytes) ? rep.archivo_bytes : Buffer.from(rep.archivo_bytes);
    if (buf) {
      const nombre = rep.archivo_origen && String(rep.archivo_origen).trim() ? rep.archivo_origen : `reporte_contracargos_${c.fli}.xlsx`;
      adj.push({ filename: nombre, contentType: rep.archivo_mime || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', content: buf });
    }
  }

  // Retenciones aplicadas en este corte — se generan al vuelo con look Polipay.
  try {
    const retRows = (await db.query('select * from financiamientos where aplicado_en_corte_id=$1 order by grupo_cliente, numero_afiliacion', [idCorte])).rows;
    if (retRows.length) {
      const metaR = X.metaCorte(c);
      const totalRet = retRows.reduce((s, r) => s + Number(r.monto || 0), 0);
      const retBuf = await X.buildPolipayXLSX({
        title: 'Retenciones aplicadas al corte · financiamiento y revenue share',
        meta: `Corte ${c.id_corte}   ·   ${metaR.fechaLarga}   ·   Generado ${metaR.hoy}   ·   ${retRows.length} retención(es)`,
        footer: `Polipay POS Settlement · Generado ${metaR.hoy} por ${c.creado_por || '—'}   ·   Todas las cifras en MXN`,
        sheets: [{
          name: 'Retenciones aplicadas',
          columns: [
            { header: 'Folio', width: 20, align: 'left' },
            { header: 'Fecha aplica', width: 14, align: 'center' },
            { header: 'Grupo cliente', width: 30, align: 'left' },
            { header: 'Número afiliación', width: 18, align: 'left' },
            { header: 'Tipo', width: 18, align: 'center' },
            { header: 'Bloque', width: 10, align: 'center' },
            { header: 'Concepto', width: 40, align: 'left' },
            { header: 'Monto', width: 14, numFmt: 'mxn' },
            { header: 'Moneda', width: 10, align: 'center' },
          ],
          rows: retRows.map(r => [
            r.folio || '—',
            r.cargado_en_fecha ? String(r.cargado_en_fecha).slice(0, 10) : '—',
            r.grupo_cliente || '—',
            String(r.numero_afiliacion || '—'),
            r.tipo === 'revenue_share' ? 'Revenue share' : 'Financiamiento',
            r.bloque || 'DOM',
            r.concepto || '—',
            E.round2(Number(r.monto || 0)),
            r.moneda || 'MXN',
          ]),
          total: ['', '', '', '', '', '', 'TOTAL RETENIDO', E.round2(totalRet), ''],
        }],
      });
      adj.push({ filename: `retenciones_corte_${c.id_corte}_${c.fli}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', content: retBuf });
    }
  } catch (_e) { /* tabla financiamientos no lista → ignorar */ }

  // Corte de la sobre tasa por financiamiento de TPV: lo que cada convenio cobró en este corte, lo acumulado y lo que falta. Solo si hubo cobros.
  try {
    const sb = await reporteSobretasaCorte(c);
    if (sb) adj.push({ filename: `sobretasa_tpv_corte_${c.id_corte}_${c.fli}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', content: sb });
  } catch (_e) { /* si falla, el correo sigue sin este adjunto */ }

  return adj;
}

// «Corte» de la sobre tasa de un corte: una fila por convenio y afiliación con lo cobrado en ese corte, el acumulado y el saldo. null si el corte no cobró ninguna.
async function reporteSobretasaCorte(c) {
  const rows = (await db.query(
    `select s.folio, s.grupo_cliente, s.comercio, s.concepto, s.monto_total, s.estatus, s.liquidada_en_corte_id, a.numero_afiliacion as afil, a.tasa, a.base_dom, a.base_amex, a.monto, a.iva,
            (select coalesce(sum(a2.monto),0) from sobretasa_aplicaciones a2 where a2.sobretasa_id = a.sobretasa_id and a2.corte_id <= a.corte_id) as acumulado
       from sobretasa_aplicaciones a join sobretasas s on s.id = a.sobretasa_id where a.corte_id = $1 order by s.folio, a.numero_afiliacion`, [c.id_corte])).rows;
  if (!rows.length) return null;
  const metaR = X.metaCorte(c);
  const sum = k => E.round2(rows.reduce((s, r) => s + Number(r[k]), 0));
  return X.buildPolipayXLSX({
    title: 'Corte de sobre tasa · financiamiento de TPV',
    meta: `Corte ${c.id_corte}   ·   ${metaR.fechaLarga}   ·   Generado ${metaR.hoy}   ·   ${new Set(rows.map(r => r.folio)).size} convenio(s)`,
    footer: `Polipay POS Settlement · Generado ${metaR.hoy} por ${c.creado_por || '—'}   ·   Todas las cifras en MXN · la sobre tasa se descuenta además de la tasa pactada, más IVA`,
    sheets: [{
      name: 'Sobre tasa TPV',
      columns: [
        { header: 'Folio', width: 18, align: 'left' }, { header: 'Grupo cliente', width: 28, align: 'left' }, { header: 'Afiliación', width: 14, align: 'left' }, { header: 'Comercio', width: 22, align: 'left' },
        { header: 'Monto operado', width: 18, numFmt: 'mxn' }, { header: 'Sobre tasa', width: 11, numFmt: '0.000%' }, { header: 'Sobre tasa cobrada', width: 18, numFmt: 'mxn' }, { header: 'IVA', width: 14, numFmt: 'mxn' },
        { header: 'Total descontado', width: 18, numFmt: 'mxn' }, { header: 'Monto a recuperar', width: 18, numFmt: 'mxn' }, { header: 'Cobrado acumulado', width: 18, numFmt: 'mxn' }, { header: 'Saldo por recuperar', width: 18, numFmt: 'mxn' },
        { header: 'Estatus', width: 22, align: 'center' }],
      rows: rows.map(r => [r.folio, r.grupo_cliente || '', r.afil, r.comercio || 'Todos', E.round2(Number(r.base_dom) + Number(r.base_amex)), Number(r.tasa), E.round2(Number(r.monto)), E.round2(Number(r.iva)), E.round2(Number(r.monto) + Number(r.iva)),
        Number(r.monto_total), E.round2(Number(r.acumulado)), E.round2(Math.max(Number(r.monto_total) - Number(r.acumulado), 0)), r.liquidada_en_corte_id === c.id_corte ? 'Liquidada en este corte' : (r.estatus === 'Activa' ? 'Activa' : r.estatus)]),
      total: ['TOTAL', '', '', '', E.round2(sum('base_dom') + sum('base_amex')), '', sum('monto'), sum('iva'), E.round2(sum('monto') + sum('iva')), '', '', '', ''],
    }],
  });
}

/* Avisos de la sobre tasa: «va por el 80 %» y «liquidada». Salen UNA sola vez por convenio, junto con la notificación del corte (a sus mismos destinatarios), y
   quedan marcados en el convenio (aviso_casi_at / aviso_liquidada_at). Si SES no está configurado no se marcan: salen cuando se pueda notificar. */
async function avisosSobretasaPendientes(idCorte) {
  const ids = (await db.query('select distinct sobretasa_id as id from sobretasa_aplicaciones where corte_id=$1', [idCorte])).rows;
  const out = [];
  for (const { id } of ids) {
    const s = await sobretasaPorId(id); if (!s) continue;
    if (s.estatus === 'Liquidada' && !s.aviso_liquidada_at) out.push({ tipo: 'liquidada', s });
    else if (s.estatus === 'Activa' && s.avance >= 0.8 && !s.aviso_casi_at) out.push({ tipo: 'casi', s });
  }
  return out;
}
function armarAvisoSobretasaHTML(avisos, idCorte, logoSrc) {
  const brand = '#051B3B', accent = '#3083F4', muted = '#667085', line = '#e5e7eb', ink = '#1A1A1A', verde = '#157347', ambar = '#B45309';
  const logo = logoSrc || 'cid:polipay-logo';
  const sola = avisos.length === 1 ? avisos[0] : null;
  const subject = sola
    ? (sola.tipo === 'liquidada' ? `✅ Sobre tasa TPV liquidada · ${sola.s.folio} · ${sola.s.grupo_cliente}` : `Sobre tasa TPV al ${Math.floor(sola.s.avance * 100)} % · ${sola.s.folio} · ${sola.s.grupo_cliente}`)
    : `Sobre tasa TPV · ${avisos.length} avisos${idCorte ? ' · corte #' + idCorte : ''}`;
  const bloque = a => {
    const s = a.s, lq = a.tipo === 'liquidada', color = lq ? verde : ambar;
    const campos = [['Convenio', s.folio], ['Grupo de cliente', s.grupo_cliente || '—'], ['Alcance', `${s.numero_afiliacion ? 'Afiliación ' + s.numero_afiliacion : 'Todas las afiliaciones'}${s.comercio ? ' · ' + s.comercio : ''}`],
      ['Terminales', `${s.cantidad_terminales} × ${fmtMXN(s.precio_unitario)}`], ['Monto financiado', fmtMXN(s.monto_total)], ['Sobre tasa', `${(s.sobretasa * 100).toFixed(3)} % + IVA`],
      ['Cobrado (sin IVA)', fmtMXN(s.monto_cobrado)], ['IVA cobrado', fmtMXN(s.iva_cobrado)], [lq ? 'Liquidada el' : 'Falta por recuperar', lq ? (s.fecha_liquidada || '—') : fmtMXN(s.saldo)]];
    return `<tr><td style="padding:22px 40px 0"><div style="font:700 12px/1 Montserrat,Arial,sans-serif;color:${color};letter-spacing:.14em;text-transform:uppercase;margin:0 0 10px">${lq ? '✅ Sobre tasa liquidada — deja de cobrarse' : `Sobre tasa al ${Math.floor(s.avance * 100)} % — por liquidarse`}</div>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0">${campos.map(([k, v]) => `<tr><td width="170" style="color:${muted};padding:5px 0;font:400 13px/1.4 Montserrat,Arial,sans-serif">${escapeHtml(k)}</td><td style="padding:5px 0;font:700 13px/1.4 Montserrat,Arial,sans-serif;color:${ink}">${escapeHtml(String(v))}</td></tr>`).join('')}</table>
      <div style="margin-top:8px;font:400 12px/1.5 Montserrat,Arial,sans-serif;color:${muted}">${lq ? 'Desde la siguiente liquidación se descuenta solo la tasa pactada.' : 'Al ritmo actual se liquidará en los próximos cortes; el último cobro será por el saldo restante.'}</div></td></tr>`;
  };
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#f4f6fb;font-family:Montserrat,Arial,sans-serif;color:${ink}">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f6fb;padding:24px 0"><tr><td align="center">
    <table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;background:#fff;border:1px solid ${line};border-radius:12px;overflow:hidden">
      <tr><td style="padding:26px 32px;border-bottom:1px solid ${line}"><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
        <td><img src="${logo}" alt="Polipay" height="34" style="display:block;height:34px;border:0"></td>
        <td align="right" style="font:700 11px/1 Montserrat,Arial,sans-serif;color:${brand};letter-spacing:.12em;text-transform:uppercase">Polipay POS Settlement</td></tr></table></td></tr>
      <tr><td style="height:6px;background:${accent}"></td></tr>
      ${avisos.map(bloque).join('')}
      <tr><td style="padding:24px 40px 28px;font:400 12px/1.6 Montserrat,Arial,sans-serif;color:${muted}">Financiamiento de TPV: la sobre tasa se descuenta en cada liquidación además de la tasa pactada, más IVA, hasta recuperar el monto de las terminales.${idCorte ? ' Aviso generado con el corte #' + idCorte + '.' : ''}</td></tr>
    </table></td></tr></table></body></html>`;
  return { subject, html };
}
async function enviarAvisosSobretasa(idCorte, { to, cc, bcc }) {
  const av = await avisosSobretasaPendientes(idCorte);
  if (!av.length) return { enviado: false, motivo: 'sin_avisos' };
  const logoBuf = require('fs').readFileSync(path.join(__dirname, 'public', 'logo.png'));
  const { subject, html } = armarAvisoSobretasaHTML(av, idCorte, 'cid:polipay-logo');
  const messageId = await sendSES({ to, cc, bcc, subject, html, inlineImages: [{ cid: 'polipay-logo', filename: 'polipay-logo.png', contentType: 'image/png', content: logoBuf }] });
  for (const a of av) await db.query(`update sobretasas set ${a.tipo === 'liquidada' ? 'aviso_liquidada_at' : 'aviso_casi_at'} = now() where id=$1`, [a.s.id]);
  return { enviado: true, avisos: av.map(a => ({ folio: a.s.folio, tipo: a.tipo })), messageId };
}
// Vista previa de un aviso SIN enviarlo (?tipo=liquidada|casi); útil para revisarlo antes de que salga con el corte.
app.get('/api/sobretasas/:id/aviso/preview.html', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const s = await sobretasaPorId(parseInt(req.params.id, 10)); if (!s) return res.status(404).send('No existe ese convenio.');
  const tipo = req.query.tipo === 'casi' ? 'casi' : (req.query.tipo === 'liquidada' || s.estatus === 'Liquidada' ? 'liquidada' : 'casi');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(armarAvisoSobretasaHTML([{ tipo, s }], s.liquidada_en_corte_id || null, '/public/logo.png').html);
});

// Vista previa del HTML del correo de "Notificar" SIN enviarlo — útil para
// revisar el contenido antes de mandarlo a los destinatarios reales.
app.get('/api/cortes/:id/notificar/preview.html', auth, requiereRol('admin', 'tesoreria', 'bancos'), async (req, res) => {
  if (!dbReady(res)) return;
  try {
    const { html } = await armarInformeHTML(parseInt(req.params.id, 10), {});
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (e) { res.status(404).send('No se pudo generar la vista previa: ' + e.message); }
});

app.post('/api/cortes/:id/notificar', auth, requiereRol('admin', 'tesoreria', 'bancos'), async (req, res) => {
  if (!dbReady(res)) return;
  const idCorte = parseInt(req.params.id, 10);
  const est = (await db.query('select estado from cortes where id_corte=$1', [idCorte])).rows[0];
  if (est && est.estado === 'Rechazado') return res.status(409).json({ error: 'corte_rechazado', mensaje: 'Este corte fue rechazado: no se notifica. Usa el corte nuevo.' });
  if (!sesEnabled()) return res.status(503).json({ error: 'ses_no_configurado', mensaje: 'Configura AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY y AWS_REGION en el entorno del servidor.' });
  const destRaw = (await db.query("select email,email_cifrado,nombre,nombre_cifrado,tipo from destinatarios where activo=true order by email")).rows;
  if (!destRaw.length) return res.status(400).json({ error: 'sin_destinatarios', mensaje: 'Agrega al menos un destinatario activo en Sistema → Destinatarios.' });
  const dest = destRaw.map(d => ({
    email: descifraTexto(d.email_cifrado, d.email),
    nombre: descifraTexto(d.nombre_cifrado, d.nombre),
    tipo: d.tipo,
  }));
  const fmtAddr = d => d.nombre ? `"${d.nombre}" <${d.email}>` : d.email;
  const to  = dest.filter(d => (d.tipo || 'to') === 'to' ).map(fmtAddr);
  const cc  = dest.filter(d => (d.tipo || 'to') === 'cc' ).map(fmtAddr);
  const bcc = dest.filter(d => (d.tipo || 'to') === 'bcc').map(fmtAddr);
  if (!to.length) return res.status(400).json({ error: 'sin_to', mensaje: 'Debes tener al menos un destinatario en TO (Para). Los CC/CCO solos no bastan.' });
  try {
    // Logo inline (cid) para que se muestre en Gmail/Outlook sin bloqueos externos.
    const logoPath = path.join(__dirname, 'public', 'logo.png');
    const logoBuf = require('fs').readFileSync(logoPath);
    const inlineImages = [{ cid: 'polipay-logo', filename: 'polipay-logo.png', contentType: 'image/png', content: logoBuf }];
    const { subject, html } = await armarInformeHTML(idCorte, { logoSrc: 'cid:polipay-logo' });
    const attachments = await armarAdjuntosCorte(idCorte);
    const messageId = await sendSES({ to, cc, bcc, subject, html, attachments, inlineImages });
    // Se guarda el PRIMER correo de notificación del corte: si luego se rechaza, el aviso de rechazo va como respuesta en ese mismo hilo.
    await db.query('update cortes set notif_message_id=coalesce(notif_message_id,$1), notif_subject=coalesce(notif_subject,$2), notif_at=coalesce(notif_at,now()) where id_corte=$3', [String(messageId), subject, idCorte]).catch(() => { /* columnas nuevas: nunca tumban el envío */ });
    await bit(req, 'notificar', `corte #${idCorte} enviado (to:${to.length}, cc:${cc.length}, bcc:${bcc.length}, msg ${messageId})`);
    // Avisos de sobre tasa TPV (80 % / liquidada) — aparte del informe, de mejor esfuerzo.
    const avisoSobretasa = await enviarAvisosSobretasa(idCorte, { to, cc, bcc }).catch(e => ({ enviado: false, motivo: 'error_envio', error: e.message }));
    if (avisoSobretasa.enviado) await bit(req, 'sobretasa_aviso', `corte #${idCorte}: ${avisoSobretasa.avisos.map(a => `${a.folio} (${a.tipo})`).join(', ')}`, { resource_type: 'corte', resource_id: idCorte });
    res.json({ ok: true, enviados: dest.length, to: to.length, cc: cc.length, bcc: bcc.length, messageId, sobretasa_avisos: avisoSobretasa });
  } catch (e) {
    await bit(req, 'notificar', `error corte #${idCorte}: ${e.message}`);
    res.status(500).json({ error: 'ses_error', mensaje: e.message });
  }
});

/* Envía el detalle transaccional del corte a cada cliente, filtrado a SU grupo. */
app.post('/api/cortes/:id/notificar-clientes', auth, requiereRol('admin', 'tesoreria', 'bancos'), async (req, res) => {
  if (!dbReady(res)) return;
  if (!sesEnabled()) return res.status(503).json({ error: 'ses_no_configurado', mensaje: 'Configura AWS_ACCESS_KEY_ID/SECRET/REGION en el servidor.' });
  const idCorte = parseInt(req.params.id, 10);
  const corte = (await db.query('select *, fecha_liq_iso::text as fli from cortes where id_corte=$1', [idCorte])).rows[0];
  if (!corte) return res.status(404).json({ error: 'no_existe' });
  if (corte.estado !== 'Dispersado' && corte.estado !== 'Cerrado') {
    return res.status(409).json({ error: 'estado_no_valido', mensaje: 'El detalle se envía al cliente sólo cuando el corte está Dispersado o Cerrado. Estado actual: ' + corte.estado + '.' });
  }
  const cal = (await db.query('select * from calculos where corte_id=$1 order by razon, afil', [idCorte])).rows
    .map(x => ({ ...x, calc: typeof x.calc === 'string' ? JSON.parse(x.calc) : x.calc }));
  const txs = (await db.query(
    "select fecha,hora,cliente,comercio,numero_afiliacion as afil,producto,monto,referencia,autorizacion from transacciones where fecha_liq=$1 and upper(estatus)='APROBADO' order by fecha,hora,id",
    [corte.fli]
  )).rows;
  const [params, grupos, afilGrupo, costos, cuentas] = [await getParams(), await getGrupos(), await getAfilGrupo(), await getCostos(), await getCuentas()];
  const destPorGrupo = (await db.query('select id,id_grupo,email,email_cifrado,nombre,nombre_cifrado,tipo from destinatarios_cliente where activo=true')).rows
    .map(d => ({ ...d, email: descifraTexto(d.email_cifrado, d.email), nombre: descifraTexto(d.nombre_cifrado, d.nombre) }));
  const mapDest = new Map();
  for (const d of destPorGrupo) { if (!mapDest.has(d.id_grupo)) mapDest.set(d.id_grupo, []); mapDest.get(d.id_grupo).push(d); }
  const logoPath = path.join(__dirname, 'public', 'logo.png');
  let inlineImages = [];
  try { inlineImages = [{ cid: 'polipay-logo', filename: 'polipay-logo.png', contentType: 'image/png', content: require('fs').readFileSync(logoPath) }]; } catch (_e) {}
  const enviados = [], omitidos = [];
  // Un correo por grupo: adjunta el detalle transaccional filtrado a ESE grupo únicamente.
  const gruposEnCorte = new Map();
  cal.forEach(cc => { const id = cc.id_grupo; if (!gruposEnCorte.has(id)) gruposEnCorte.set(id, []); gruposEnCorte.get(id).push(cc); });
  for (const [idGrupo, calGrupo] of gruposEnCorte.entries()) {
    if (idGrupo == null) { omitidos.push({ grupo: calGrupo[0].razon, motivo: 'grupo_sin_id' }); continue; }
    const dest = mapDest.get(idGrupo) || [];
    if (!dest.length) { omitidos.push({ grupo: calGrupo[0].razon, motivo: 'sin_destinatarios' }); continue; }
    const to  = dest.filter(d => (d.tipo || 'to') === 'to').map(d => d.nombre ? `"${d.nombre}" <${d.email}>` : d.email);
    const cc2 = dest.filter(d => (d.tipo || 'to') === 'cc').map(d => d.nombre ? `"${d.nombre}" <${d.email}>` : d.email);
    const bcc = dest.filter(d => (d.tipo || 'to') === 'bcc').map(d => d.nombre ? `"${d.nombre}" <${d.email}>` : d.email);
    if (!to.length) { omitidos.push({ grupo: calGrupo[0].razon, motivo: 'sin_to' }); continue; }
    // XLSX filtrado a las afiliaciones de este grupo
    const afiles = new Set(calGrupo.map(c => String(c.afil)));
    const txsGrupo = txs.filter(t => afiles.has(String(t.afil)));
    const buf = await buildDetalleTransaccionalXLSX(corte, calGrupo, txsGrupo, { params, grupos, afilGrupo, costos, cuentas });
    const nombreGrupo = calGrupo[0].razon;
    const subject = `Detalle de liquidación · ${nombreGrupo} · corte ${corte.fecha_liq}`;
    const html = armarDetalleClienteHTML({ nombreGrupo, corte, calGrupo, logoSrc: 'cid:polipay-logo' });
    const attachments = [{ filename: `detalle_${nombreGrupo.replace(/[^\w\-]+/g, '_')}_${corte.fli}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', content: buf }];
    try {
      const messageId = await sendSES({ to, cc: cc2, bcc, subject, html, attachments, inlineImages, textFallback: `Adjuntamos el detalle de liquidación del corte ${corte.fecha_liq} para ${nombreGrupo}.` });
      enviados.push({ grupo: nombreGrupo, to: to.length, cc: cc2.length, bcc: bcc.length, messageId });
    } catch (e) {
      omitidos.push({ grupo: nombreGrupo, motivo: 'ses_error', error: e.message });
    }
  }
  await bit(req, 'notificar_clientes', `corte #${idCorte}: enviados=${enviados.length}, omitidos=${omitidos.length}`, { resource_type: 'corte', resource_id: idCorte });
  res.json({ ok: true, enviados, omitidos });
});

// HTML minimal para el correo al cliente (usa el logo y los colores Polipay).
function armarDetalleClienteHTML(n) {
  const brand = '#051B3B', accent = '#3083F4', muted = '#6b7280', line = '#e5e7eb', ink = '#111827';
  const logo = n.logoSrc || 'cid:polipay-logo';
  const cc = n.calGrupo;
  const totMonto = cc.reduce((s, x) => s + ((x.calc.m_tdd || 0) + (x.calc.m_tdc || 0) + (x.calc.m_amex || 0) + (x.calc.m_int || 0)), 0);
  const totDisp  = cc.reduce((s, x) => s + (x.calc.disp_total || 0), 0);
  const nTrx     = cc.reduce((s, x) => s + (x.calc.num_trx || 0), 0);
  const fmt = v => (v || 0).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  // Financiamiento de TPV: lo que se le descontó de sobre tasa (+ IVA) en este corte y lo que falta por recuperar (suma de sus convenios).
  const totSob = cc.reduce((s, x) => s + (x.calc.sobretasa || 0) + (x.calc.iva_sobretasa || 0), 0);
  const saldos = new Map();
  for (const x of cc) { const aj = x.ajustes ? (typeof x.ajustes === 'string' ? JSON.parse(x.ajustes) : x.ajustes) : {}; for (const a of (aj.sobretasas || [])) saldos.set(a.id, Math.min(saldos.has(a.id) ? saldos.get(a.id) : Infinity, a.saldo_despues)); }
  const saldoSob = [...saldos.values()].reduce((s, v) => s + v, 0);
  const filaSob = totSob > 0.004 ? `<tr><td style="padding:12px 16px;border-top:1px solid ${line};font:400 13px/1.4 Arial,Helvetica,sans-serif;color:${muted}">Sobre tasa TPV (financiamiento de terminales) + IVA</td><td style="padding:12px 16px;border-top:1px solid ${line};font:700 13px/1.4 Arial,Helvetica,sans-serif;color:${ink}">$ ${fmt(totSob)}${saldoSob > 0.004 ? `<div style="font:400 11px/1.4 Arial,Helvetica,sans-serif;color:${muted}">Por recuperar: $ ${fmt(saldoSob)}</div>` : '<div style="font:400 11px/1.4 Arial,Helvetica,sans-serif;color:#157347">Con este corte se liquidó el financiamiento</div>'}</td></tr>` : '';
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Detalle de liquidación</title></head>
<body style="margin:0;padding:0;background:#f5f6f8;font-family:Arial,Helvetica,sans-serif;color:${ink}">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f5f6f8;padding:24px 0"><tr><td align="center">
<table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;background:#fff;border:1px solid ${line};border-radius:14px;overflow:hidden">
<tr><td style="padding:28px 36px 0"><img src="${logo}" alt="Polipay" height="34" style="display:block;height:34px;border:0"></td></tr>
<tr><td style="padding:14px 36px 0"><div style="height:4px;background:${accent};border-radius:2px;width:64px"></div></td></tr>
<tr><td style="padding:20px 36px 0;font:400 14px/1.5 Arial,Helvetica,sans-serif;color:${muted}">Detalle de liquidación · Corte <b style="color:${ink}">${escapeHtml(n.corte.fecha_liq || '')}</b></td></tr>
<tr><td style="padding:28px 36px 0;font:400 14px/1.6 Arial,Helvetica,sans-serif;color:${ink}">Estimado <b>${escapeHtml(n.nombreGrupo)}</b>,</td></tr>
<tr><td style="padding:16px 36px 8px;font:400 14px/1.6 Arial,Helvetica,sans-serif;color:${ink}">Le compartimos el <b>detalle transaccional</b> de la liquidación con fecha valor <b>${escapeHtml(n.corte.fecha_liq || '')}</b>. En el archivo adjunto encontrará una hoja por afiliación con el monto operado, la comisión pactada, el IVA y el monto a dispersar por cada transacción.</td></tr>
<tr><td style="padding:20px 36px 0">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse">
<tr><td width="55%" style="padding:12px 16px;border-top:1px solid ${line};font:400 13px/1.4 Arial,Helvetica,sans-serif;color:${muted}">Transacciones</td><td style="padding:12px 16px;border-top:1px solid ${line};font:700 13px/1.4 Arial,Helvetica,sans-serif;color:${ink}">${nTrx.toLocaleString('es-MX')}</td></tr>
<tr><td style="padding:12px 16px;border-top:1px solid ${line};font:400 13px/1.4 Arial,Helvetica,sans-serif;color:${muted}">Monto operado</td><td style="padding:12px 16px;border-top:1px solid ${line};font:700 13px/1.4 Arial,Helvetica,sans-serif;color:${ink}">$ ${fmt(totMonto)}</td></tr>
${filaSob}
<tr><td style="padding:12px 16px;border-top:1px solid ${line};font:400 13px/1.4 Arial,Helvetica,sans-serif;color:${muted}">Monto a dispersar</td><td style="padding:12px 16px;border-top:1px solid ${line};font:700 13px/1.4 Arial,Helvetica,sans-serif;color:${ink}">$ ${fmt(totDisp)}</td></tr>
</table></td></tr>
<tr><td style="padding:24px 36px 32px;font:400 12px/1.55 Arial,Helvetica,sans-serif;color:${muted}">Ante cualquier duda sobre el cálculo o el detalle transaccional, responda a este correo con el folio de la transacción.</td></tr>
</table>
<div style="max-width:640px;margin:12px auto 0;padding:0 8px;font:400 11px/1.4 Arial,Helvetica,sans-serif;color:${muted};text-align:center">Polipay · MCEB · ops.agregador@polipay.io</div>
</td></tr></table></body></html>`;
}

// Plantillas (cualquiera autenticado)
app.get('/api/plantilla/:tipo.xlsx', auth, (req, res) => {
  const t = req.params.tipo; let sheet;
  if (t === 'transacciones') sheet = { name: 'Transacciones', aoa: [[...X.TX_COLS, 'BIN', 'Últimos 4', 'Cashback', 'Emisor', 'Modo Entrada URL'], ['03/08/2026', '14:20', 'DEAL', 'Comercio Demo', '7194416', 'APROBADO', 'VISA', 'Débito', 1000, 'F001', 'REF001', 'A12345', 'T01', '411111', '0234', 0, 'BBVA', 'CHIP']] };
  else if (t === 'cumplimiento') sheet = { name: 'Transacciones', aoa: [CI.ENCABEZADOS_GATEWAY,
    ['100001', '05/10/2026', '10:15:22', '2026-10-05T16:15:22Z', 'DEAL', 'Comercio Demo', '7194416', 'APROBADO', '411111', '0234', 'LIQUIDADA', 'VISA', 'T01', 'VENTA', 'Débito', 'F001', 'REF001', '', 'A12345', 0, 1250.5, 0, 0, 'BBVA', 'Polipay', 'STP', 'CHIP'],
    ['100002', '05/10/2026', '10:16:40', '2026-10-05T16:16:40Z', 'DEAL', 'Comercio Demo', '7194416', 'RECHAZADO', '411111', '0234', '', 'VISA', 'T01', 'VENTA', 'Débito', 'F002', 'REF002', '', '', 0, 899, 0, 0, 'BBVA', 'Polipay', 'STP', 'URL']] };
  else if (t === 'grupos') sheet = { name: 'Grupos', aoa: [['id_grupo', 'nombre_cliente', 'numero_afiliacion', 'razon_social', 'tasa_pac_tdd', 'tasa_pac_tdc', 'tasa_pac_amex', 'tasa_pac_int', 'costo_x_trx', 'pct_banca', 'int_tdd', 'int_tdc', 'int_amex', 'int_int', 'fee_broxel', 'mcc', 'descripcion_giro'], [3, 'DEAL', '7194416', 'Deal Comercializadora SA', 0.025, 0.029, 0.035, 0.038, 0, 0.005, 0.011, 0.015, 0.0247, 0.0302, 0.0028, '5812', 'Restaurante de comida casual']] };
  else if (t === 'cuentas') sheet = { name: 'Cuentas', aoa: [['id_grupo', 'numero_afiliacion', 'nombre_comercial', 'razon_social_beneficiario', 'banco', 'clabe', 'comercio'], [3, '7194416', 'DEAL', 'Deal Comercializadora SA', 'STP', '646180123456789012', ''], ['3', '', 'Sucursal Norte', 'Deal Sucursal Norte SA', 'BBVA', '012180000000000001', 'Sucursal Norte']] };   // 2.ª fila: cuenta de COMERCIO (columna comercio = nombre como llega en la ingesta)
  else return res.status(404).json({ error: 'tipo' });
  enviarXLSX(res, `plantilla_${t}.xlsx`, X.buildXLSX([sheet]));
});

// GET /api/bitacora — queryable con filtros y paginación.
// Filtros: usuario, rol, accion (contains), resource_type, resource_id, ip,
//          success ('true'/'false'), desde (ISO), hasta (ISO), q (búsqueda libre en detalle),
//          limit (default 100, max 500), offset.
app.get('/api/bitacora', auth, async (req, res) => {
  if (!dbReady(res)) return;
  const f = req.query || {};
  const conds = [], vals = [];
  const add = (sql, v) => { conds.push(sql.replace('$?', '$' + (vals.length + 1))); vals.push(v); };
  if (f.usuario)       add("lower(usuario) like '%' || lower($?) || '%'", String(f.usuario));
  if (f.rol)           add('rol=$?', String(f.rol));
  if (f.accion)        add("accion like '%' || $? || '%'", String(f.accion));
  if (f.resource_type) add('resource_type=$?', String(f.resource_type));
  if (f.resource_id)   add('resource_id=$?', String(f.resource_id));
  if (f.ip)            add('ip=$?', String(f.ip));
  if (f.success === 'true' || f.success === 'false') add('success=$?', f.success === 'true');
  if (f.desde && /^\d{4}-\d{2}-\d{2}/.test(f.desde)) add('ts >= $?', String(f.desde));
  if (f.hasta && /^\d{4}-\d{2}-\d{2}/.test(f.hasta)) add('ts <  ($?::timestamptz + interval \'1 day\')', String(f.hasta));
  if (f.q)             add("detalle ilike '%' || $? || '%'", String(f.q));
  const where = conds.length ? ' where ' + conds.join(' and ') : '';
  const limit = Math.min(parseInt(f.limit, 10) || 100, 500);
  const offset = Math.max(parseInt(f.offset, 10) || 0, 0);
  const total = parseInt((await db.query('select count(*)::int as n from bitacora' + where, vals)).rows[0].n, 10);
  const rows = (await db.query(
    'select id, ts, usuario, rol, accion, detalle, ip, user_agent, session_jti, resource_type, resource_id, success from bitacora' + where + ' order by id desc limit ' + limit + ' offset ' + offset,
    vals
  )).rows;
  res.json({ total, limit, offset, rows });
});

// Export CSV para auditores. Mismos filtros que arriba (sin paginación, hasta 10k filas).
app.get('/api/bitacora.csv', auth, requiereRol('admin', 'tesoreria'), async (req, res) => {
  if (!dbReady(res)) return;
  const f = req.query || {};
  const conds = [], vals = [];
  const add = (sql, v) => { conds.push(sql.replace('$?', '$' + (vals.length + 1))); vals.push(v); };
  if (f.usuario)       add("lower(usuario) like '%' || lower($?) || '%'", String(f.usuario));
  if (f.rol)           add('rol=$?', String(f.rol));
  if (f.accion)        add("accion like '%' || $? || '%'", String(f.accion));
  if (f.resource_type) add('resource_type=$?', String(f.resource_type));
  if (f.resource_id)   add('resource_id=$?', String(f.resource_id));
  if (f.success === 'true' || f.success === 'false') add('success=$?', f.success === 'true');
  if (f.desde && /^\d{4}-\d{2}-\d{2}/.test(f.desde)) add('ts >= $?', String(f.desde));
  if (f.hasta && /^\d{4}-\d{2}-\d{2}/.test(f.hasta)) add('ts <  ($?::timestamptz + interval \'1 day\')', String(f.hasta));
  if (f.q)             add("detalle ilike '%' || $? || '%'", String(f.q));
  const where = conds.length ? ' where ' + conds.join(' and ') : '';
  const rows = (await db.query('select ts, usuario, rol, accion, detalle, ip, resource_type, resource_id, success from bitacora' + where + ' order by id desc limit 10000', vals)).rows;
  const csvCell = v => { const s = v == null ? '' : String(v); return /["\n,]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const head = ['fecha_hora', 'usuario', 'rol', 'accion', 'detalle', 'ip', 'resource_type', 'resource_id', 'success'];
  const lines = [head.join(',')].concat(rows.map(r => [r.ts.toISOString(), r.usuario, r.rol, r.accion, r.detalle, r.ip, r.resource_type, r.resource_id, r.success].map(csvCell).join(',')));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="bitacora_${new Date().toISOString().slice(0,10)}.csv"`);
  res.send('﻿' + lines.join('\n'));   // BOM para Excel
});

// Verificar integridad de la cadena de hashes (admin). Recorre todo, valida cada row_hash.
// Reporta cuántas filas revisó, si la cadena está íntegra, y la primera fila corrupta si la hay.
app.get('/api/bitacora/verificar-integridad', auth, requiereRol('admin'), async (_req, res) => {
  if (!dbReady(res)) return;
  const rows = (await db.query('select id, ts, usuario, rol, accion, detalle, ip, user_agent, session_jti, resource_type, resource_id, success, prev_hash, row_hash from bitacora order by id asc')).rows;
  let previo = null, ok = 0, primera_falla = null, sin_hash = 0;
  for (const r of rows) {
    if (!r.row_hash) { sin_hash++; continue; }   // filas antiguas anteriores a hash-chain
    const esperado_prev = previo == null ? null : previo;
    if (r.prev_hash !== esperado_prev) {
      primera_falla = { id: r.id, motivo: 'prev_hash no coincide', esperado: esperado_prev, actual: r.prev_hash };
      break;
    }
    const material = [r.prev_hash || '', r.usuario, r.rol, r.accion, r.detalle || '', r.ip || '', r.user_agent || '', r.session_jti || '', r.resource_type || '', r.resource_id || '', String(r.success)].join('|');
    const hash_calc = crypto.createHash('sha256').update(material, 'utf8').digest('hex');
    if (hash_calc !== r.row_hash) {
      primera_falla = { id: r.id, motivo: 'row_hash no coincide (fila alterada)', esperado: hash_calc, actual: r.row_hash };
      break;
    }
    previo = r.row_hash; ok++;
  }
  res.json({
    total: rows.length,
    verificadas: ok,
    sin_hash_legacy: sin_hash,
    integra: !primera_falla,
    primera_falla,
  });
});

/* ---------- Módulo DISPUTAS (Sprint 1 · portado de sistema Python Contracargos) ---------- */
const disputasMod = mountDisputasRoutes(app, { auth, requiereRol, bit, db, C, D, upload, sesEnabled, sendSES, armarNotifDisputaHTML, path, fs: require('fs'), X, enviarXLSX, CCS, getFeriados });

/* ---------- Módulo TAREAS (fase 4) ---------- */
const { mountTareasRoutes } = require('./lib/tareas-routes.js');
mountTareasRoutes(app, { auth, requiereRol, bit, db, X });

/* ---------- Módulo CARDS (BSO) · fondeos de empresas, UN y tarjetas ---------- */
const { mountCardsRoutes } = require('./lib/cards-routes.js');
mountCardsRoutes(app, { auth, requiereRol, bit, db, C, X, enviarXLSX, sesEnabled, sendSES, hooks: cardsHooks });

/* ---------- Módulo CARTERA · crédito simple y revolvente (antes un sitio aparte: Cartera SOLVENDOM) ---------- */
// Credit Solvendom ahora es la MESA DE CONTROL de una SOFOM (lib/mesa/, rutas /api/cartera/mc/*). El módulo anterior de cartera (lib/cartera-routes.js y lib/cartera/*)
// ya no se monta; sus archivos y sus tablas `cartera_*` siguen intactos.
const { montar: montarMesaControl, anotarAcceso } = require('./lib/mesa/routes.js');
// Asiento en la bitácora de la mesa cuando alguien recibe (o cambia) acceso de administrador o a Credit Solvendom: quien autoriza operaciones tiene que poder ver cuándo nació su acceso.
function anotarAccesoCartera(req, email, rolPos, rolCartera, verbo) { try { if (rolPos === 'admin' || rolCartera) Promise.resolve(anotarAcceso(req, email, rolPos === 'admin' || rolCartera === 'admin', verbo, rolPos, rolCartera)).catch(() => {}); } catch (_e) { /* la bitácora nunca tumba la operación */ } }
// Correo de la mesa (corte semanal de ingresos por facturar a contabilidad): usa el mismo SES que POS y Cards.
const logoMesa = () => { try { return [{ cid: 'polipay-logo', filename: 'polipay-logo.png', contentType: 'image/png', content: require('fs').readFileSync(path.join(__dirname, 'public', 'logo.png')) }]; } catch (_e) { return []; } };
montarMesaControl(app, { auth, db, correo: { activo: () => sesEnabled(), enviar: m => sendSES({ to: m.to, cc: m.cc, bcc: m.bcc, subject: m.subject, html: m.html, textFallback: m.text, attachments: m.attachments, inlineImages: logoMesa(), fromName: 'Polipay · Credit Solvendom' }) } });

// Portal de solicitudes de clientes (POS): alta de sub afiliados y afiliaciones, usuarios de Suite, cambios de datos, condiciones y CLABE.
require('./lib/solicitudes/routes.js').montar(app, { auth, db, C, bit, appUrl: () => process.env.APP_URL || 'https://polipay-conciliacion-liquidacion.onrender.com',
  correo: { activo: () => sesEnabled(), enviar: m => sendSES({ to: m.to, cc: m.cc, bcc: m.bcc, subject: m.subject, html: m.html, textFallback: m.text, attachments: m.attachments, inlineImages: logoMesa(), fromName: 'Polipay · Solicitudes' }) } });

/* ---------- Módulo ENTREGABLES · Portal de solicitudes (fase 5) ---------- */
const { mountEntregablesRoutes } = require('./lib/entregables-routes.js');
mountEntregablesRoutes(app, { auth, requiereRol, bit, db, C, upload, sesEnabled, sendSES, SES_FROM_NAME });

/* ---------- Webhook público para ingesta de contracargos (Disputas Sprint 6) ----------
   Autentica con X-Webhook-Token; se compara HMAC contra providers.webhook_token_hash.
   Idempotente por (provider_id, external_id): si ya existe, retorna el mismo folio.
   Rate limit específico: 120/min por IP para tolerar ingestas por lotes de proveedores.
--------------------------------------------------------------------------------------- */
const webhookLimiter = rateLimit({
  windowMs: 60 * 1000, max: 120,
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'rate_limit' },
});
app.post('/api/webhooks/contracargos', webhookLimiter, express.json({ limit: '2mb' }), async (req, res) => {
  const token = req.headers['x-webhook-token'];
  if (!token) return res.status(401).json({ error: 'sin_token' });
  const tokenHash = C.hmac(String(token));
  const provider = (await db.query('select id, nombre, activo from disputa.providers where webhook_token_hash=$1', [tokenHash])).rows[0];
  if (!provider || !provider.activo) return res.status(401).json({ error: 'token_invalido' });
  const body = req.body || {};
  const external_id = body.external_id ? String(body.external_id).trim() : null;
  if (!external_id) return res.status(400).json({ error: 'external_id_requerido' });
  // Dedup por (provider_id, external_id)
  const existente = (await db.query('select id, folio from disputa.chargebacks where provider_id=$1 and external_id=$2', [provider.id, external_id])).rows[0];
  if (existente) return res.json({ ok: true, deduplicado: true, id: existente.id, folio: existente.folio });
  // Resolver reason_code por (brand, codigo) si viene, o dejar null.
  let reason_code_id = null;
  if (body.brand && body.reason_code_raw) {
    const rc = (await db.query('select id from disputa.reason_codes where brand=$1 and codigo=$2', [String(body.brand).toUpperCase(), String(body.reason_code_raw).trim()])).rows[0];
    if (rc) reason_code_id = rc.id;
  }
  const brand = ['VISA', 'MASTERCARD', 'AMEX', 'CARNET', 'NACIONAL', 'INTERNACIONAL', 'OTHER'].includes(body.brand) ? body.brand : 'OTHER';
  const channel = ['POS', 'ECOMMERCE', 'MOTO', 'RECURRING', 'OTHER'].includes(body.channel) ? body.channel : 'OTHER';
  const card_presence = channel === 'POS' ? 'CARD_PRESENT' : 'CARD_NOT_PRESENT';
  const cycle = ['RETRIEVAL', 'FIRST_CHARGEBACK', 'REPRESENTMENT', 'PRE_ARBITRATION', 'ARBITRATION'].includes(body.cycle) ? body.cycle : 'FIRST_CHARGEBACK';
  const arn = body.arn ? String(body.arn).trim() : null;
  const case_number = body.case_number ? String(body.case_number).trim() : null;
  const amount = body.disputed_amount != null && body.disputed_amount !== '' ? Number(body.disputed_amount) : null;
  if (amount !== null && (!Number.isFinite(amount) || amount <= 0 || amount > 1e9)) return res.status(400).json({ error: 'monto_invalido', mensaje: 'disputed_amount debe ser un número mayor a 0.' });
  const merchant_name = body.merchant_name ? String(body.merchant_name).trim() : null;
  const afil = body.merchant_affiliation ? String(body.merchant_affiliation).replace(/\D/g, '') : null;
  const fechaReal = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) === v;
  const fecha_evento = fechaReal(body.fecha_evento) ? body.fecha_evento : new Date().toISOString().slice(0, 10);
  const fecha_recepcion = new Date().toISOString().slice(0, 10);
  const fecha_limite_comercio = await D.computarLimiteComercio(db, fecha_recepcion, reason_code_id);
  const fecha_limite_representacion = await D.computarLimiteRepresentacion(db, fecha_recepcion, reason_code_id);
  // Resolver merchant por afiliacion_hash si existe.
  let merchant_id = null, client_group_id = null;
  if (afil) {
    const m = (await db.query('select id, client_group_id from disputa.merchants where afiliacion_hash=$1', [C.hmac(afil)])).rows[0];
    if (m) { merchant_id = m.id; client_group_id = m.client_group_id || null; }
  }
  // Igual que el alta manual: la retención arranca el día hábil siguiente al alta.
  const fecha_retencion = await D.agregarDiasHabilesConciliacion(db, fecha_recepcion, 1);
  const folio = await D.generarFolio(db, 'CB', 'chargebacks');
  const cols = ['folio', 'folio_hash', 'provider_id', 'merchant_id', 'client_group_id', 'reason_code_id', 'external_id', 'external_id_hash',
    'arn', 'arn_cifrado', 'arn_hash', 'case_number', 'case_number_cifrado',
    'brand', 'card_presence', 'channel', 'cycle', 'status', 'reason_code_raw', 'reason_description',
    'disputed_amount_cifrado', 'currency_code',
    'merchant_name', 'merchant_name_cifrado', 'merchant_affiliation', 'merchant_affiliation_hash',
    'fecha_evento', 'fecha_recepcion', 'fecha_limite_comercio', 'fecha_limite_representacion',
    'origen', 'creado_por', 'fecha_retencion'];
  const vals = [folio, C.hmac(folio), provider.id, merchant_id, client_group_id, reason_code_id, external_id, C.hmac(external_id),
    arn, C.encrypt(arn), arn ? C.hmac(arn) : null, case_number, C.encrypt(case_number),
    brand, card_presence, channel, cycle, 'NEW', body.reason_code_raw || null, body.reason_description || null,
    C.encrypt(amount != null ? String(amount) : null), String(body.currency_code || 'MXN').toUpperCase().slice(0, 3),
    merchant_name, C.encrypt(merchant_name), afil, afil ? C.hmac(afil) : null,
    fecha_evento, fecha_recepcion, fecha_limite_comercio, fecha_limite_representacion,
    'webhook', 'webhook:' + provider.nombre, fecha_retencion];
  const ph = cols.map((_, i) => '$' + (i + 1)).join(',');
  const r = await db.query(`insert into disputa.chargebacks(${cols.join(',')}) values(${ph}) returning id, folio`, vals);
  const idNuevo = r.rows[0].id;
  await D.agregarEventoCB(db, idNuevo, { tipo: 'created', estado_nuevo: 'NEW', actor: 'webhook:' + provider.nombre, detalle: 'Alta vía webhook · external_id=' + external_id });
  await db.query('update disputa.providers set ultima_sync=now() where id=$1', [provider.id]);
  // Puente al ledger de retenciones (igual que el alta manual); si falla no debe tumbar el webhook.
  try { await CCS.syncCbAContracargos(db, idNuevo, { crypto: C, feriados: await getFeriados(), actor: 'webhook:' + provider.nombre }); }
  catch (e) { console.error('[webhook syncCb]', idNuevo, e && e.message); }
  // Registrar en bitácora (hash-chain + posible alerta 'disputa_webhook_lote' si hay volumen).
  await bit(req, 'disputa_cb_webhook', `folio=${folio} · provider=${provider.nombre} · external_id=${external_id}`, {
    actor: { nombre: 'webhook:' + provider.nombre, rol: '—' },
    resource_type: 'disputa_cb', resource_id: idNuevo,
  });
  // Se acepta el caso aunque falten datos (no se pierde un contracargo real), pero se avisa que no podrá retenerse.
  const aviso_retencion = !afil ? 'sin_afiliacion' : !(amount > 0) ? 'sin_monto' : null;
  res.status(201).json({ ok: true, deduplicado: false, id: idNuevo, folio: r.rows[0].folio, aviso_retencion });
});

// Regenera el token del webhook para un provider (solo admin). Devuelve el token en claro UNA sola vez.
app.post('/api/disputa/providers/:id/regenerate-token', auth, requiereRol('admin'), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const token = crypto.randomBytes(24).toString('hex');
  const r = await db.query('update disputa.providers set webhook_token_hash=$1, actualizado_at=now() where id=$2 returning id, nombre', [C.hmac(token), id]);
  if (!r.rows.length) return res.status(404).json({ error: 'no_existe' });
  await bit(req, 'disputa_provider_token', `id=${id}`, { resource_type: 'disputa_provider', resource_id: id });
  res.json({ ok: true, provider: r.rows[0], webhook_token: token, mensaje: 'Guarda este token ahora — no se puede volver a mostrar.' });
});

/* ---------- estáticos + SPA ---------- */
// Inventario ADMINISTRATIVO (PEPS, captura manual y carga masiva): aparte del inventario de terminales, que sale de las transacciones.
require('./lib/inventario-admin.js').montar(app, { auth, requiereRol, bit, db, enviarXLSX });
// La pantalla del inventario administrativo cambia seguido: sin caché de 7 días (se revalida con ETag).
app.use('/public/inventario-admin.js', express.static(path.join(__dirname, 'public', 'inventario-admin.js'), { maxAge: 0, etag: true, lastModified: true, setHeaders: res => res.setHeader('Cache-Control', 'no-cache') }));
// Credit Solvendom: la identidad (marca.css) y la mesa de control se revalidan siempre (ETag): si no, un cambio tardaría hasta 7 días en llegar a quien ya lo tiene en caché.
app.use('/public/cartera', express.static(path.join(__dirname, 'public', 'cartera'), { maxAge: 0, etag: true, lastModified: true, setHeaders: res => res.setHeader('Cache-Control', 'no-cache') }));
app.use('/public/mesa', express.static(path.join(__dirname, 'public', 'mesa'), { maxAge: 0, etag: true, lastModified: true, setHeaders: res => res.setHeader('Cache-Control', 'no-cache') }));
app.use('/public/solicitudes', express.static(path.join(__dirname, 'public', 'solicitudes'), { maxAge: 0, etag: true, lastModified: true, setHeaders: res => res.setHeader('Cache-Control', 'no-cache') }));   // portal de solicitudes: siempre la versión vigente
app.use('/public', express.static(path.join(__dirname, 'public'), { maxAge: '7d' }));
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'not_found' });
  res.sendFile(path.join(__dirname, 'index.html'));
});
// Errores no controlados de cualquier ruta: respuesta JSON y registro en el log (sin filtrar detalles al cliente).
app.use((err, req, res, _next) => {
  if (res.headersSent) return;
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'archivo_muy_grande', mensaje: 'El archivo excede el tamaño permitido.' });
  if (err && err.name === 'MulterError') return res.status(400).json({ error: 'archivo_invalido', mensaje: 'La subida no es válida: envía un solo archivo en el campo archivo.' });
  // Errores de datos de Postgres (clase 22: formato/rango/codificación; 23: restricciones): la culpa es del dato enviado → 4xx, no 500.
  const pg = err && typeof err.code === 'string' ? err.code : '';
  if (pg === '23505') return res.status(409).json({ error: 'duplicado', mensaje: 'Ya existe un registro con esos datos.' });
  if (/^(22|23)/.test(pg)) return res.status(400).json({ error: 'dato_invalido', mensaje: 'Alguno de los datos enviados no tiene un formato válido.' });
  const st = (err && (err.status || err.statusCode)) || 500;
  if (st >= 500) console.error('[error]', req.method, req.path, ((err && err.stack) || String(err)).split('\n').slice(0, 4).join(' | '));
  res.status(st).json(st < 500 ? { error: 'solicitud_invalida', mensaje: String((err && err.message) || 'Solicitud inválida') } : { error: 'error_interno', mensaje: 'Ocurrió un error inesperado. Intenta de nuevo; si persiste, avisa a soporte.' });
});

/* ---------- Cron interno de contabilidad ---------- */
function agendaContabilidad() {
  const evaluar = async () => {
    if (!sesEnabled()) return;
    try {
      const hoy = hoyISOmx();
      const [ay, am, ad] = hoy.split('-').map(Number);
      // Día 1: resumen mensual del mes anterior (si no se ha enviado).
      if (ad === 1) {
        const anteriorMes = am === 1 ? 12 : am - 1;
        const anteriorAnio = am === 1 ? ay - 1 : ay;
        const yaEnviado = (await db.query("select 1 from bitacora where accion='contabilidad_enviar_mensual' and resource_id=$1 and ts::date=current_date", [`${anteriorAnio}-${anteriorMes}`])).rows.length;
        if (!yaEnviado) {
          const arr = [];
          for (const s of semanasDelMes(anteriorAnio, anteriorMes)) {
            const totales = await computeSemanaContable(s.desde, s.hasta);
            arr.push({ ...s, totales, periodo: `${Number(s.desde.slice(8,10))} – ${Number(s.hasta.slice(8,10))} ${nombreMes(anteriorMes).toUpperCase()} ${anteriorAnio}` });
          }
          try { await enviarContabilidad({ req: { user: { nombre: 'sistema (cron)' } }, anio: anteriorAnio, mes: anteriorMes, semanas: arr, esMensual: true }); await db.query("insert into bitacora(usuario, accion, detalle, resource_type, resource_id) values('sistema','contabilidad_enviar_mensual','auto',$1,$2)", ['contable', `${anteriorAnio}-${anteriorMes}`]); console.log('[contabilidad] mensual enviado', anteriorAnio, anteriorMes); }
          catch (e) { console.warn('[contabilidad] mensual falló:', e.message); }
        }
      }
      // Semanales: enviar el día hábil siguiente al cierre (11, 18, 25...).
      // Excepción: la última semana del mes (25-fin) cierra el mismo día que
      // termina el mes, así que se notifica ESE mismo día — no un día después,
      // que quedaría confundido con el resumen mensual del día 1 siguiente.
      // Aquí, para simplicidad y siendo cron horario, verificamos si toca alguna semana cerrada sin enviar.
      const semanas = semanasDelMes(ay, am);
      for (const s of semanas) {
        const esUltimaSemana = s.semana === 4;             // 25 → último día del mes
        if (esUltimaSemana ? s.hasta > hoy : s.hasta >= hoy) continue; // aún no cierra (o, si no es la última, cierra hoy)
        const g = (await db.query('select id, estado from cortes_contables where anio=$1 and mes=$2 and semana=$3', [ay, am, s.semana])).rows[0];
        if (g && g.estado === 'Enviado') continue;
        const totales = await computeSemanaContable(s.desde, s.hasta);
        const periodo = `${Number(s.desde.slice(8,10))} – ${Number(s.hasta.slice(8,10))} ${nombreMes(am).toUpperCase()} ${ay}`;
        try { await enviarContabilidad({ req: { user: { nombre: 'sistema (cron)' } }, anio: ay, mes: am, semanas: [{ ...s, totales, periodo }], esMensual: false, semanaN: s.semana }); console.log('[contabilidad] semanal enviado', ay, am, 'S' + s.semana); }
        catch (e) { console.warn('[contabilidad] semanal falló:', e.message); }
      }
    } catch (e) { console.warn('[contabilidad] cron error:', e.message); }
  };
  // Corre 1 vez al arranque (5 min después) y luego cada hora.
  setTimeout(evaluar, 5 * 60 * 1000);
  setInterval(evaluar, 60 * 60 * 1000);
}

/* ---------- arranque ---------- */
(async () => {
  try {
    const kind = await db.initDB(); console.log('Base de datos:', kind);
    // Puebla el ledger desde `contracargos`/`financiamientos` legacy (idempotente,
    // seguro de correr en cada arranque — usa on conflict do nothing).
    try { await L.backfillDesdeLegacy(db); } catch (e) { console.warn('⚠ ledger backfill:', e.message); }
  }
  catch (e) { console.error('No se pudo inicializar la BD:', e.message); }
  app.listen(PORT, () => console.log(`Polipay POS Settlement en http://localhost:${PORT}`));
  // Agenda el snapshot WORM diario (best-effort; si SES no está o falla, se reintenta).
  if (sesEnabled()) WORM.agendar(wormDeps());
  // Envío automático de contabilidad: al día hábil siguiente al cierre de
  // cada semana (1-10, 11-17, 18-24, 25-fin) sale un correo con el detalle;
  // el día 1 de cada mes sale también el resumen mensual del mes anterior.
  agendaContabilidad();
  // Contabilidad de Cards (mismo calendario): semanas del mes y resumen mensual por correo.
  if (cardsHooks.agendarContabilidad) cardsHooks.agendarContabilidad();
  // Vencimiento automático de contracargos notificados (pasan a ACCEPTED al vencer su fecha límite).
  if (disputasMod && disputasMod.autoVencerCB && db.isReady()) {
    const correr = () => disputasMod.autoVencerCB().catch(e => console.error('[autoVencerCB]', e && e.message));
    setTimeout(correr, 45 * 1000);
    setInterval(correr, 60 * 60 * 1000);
  }
})();
