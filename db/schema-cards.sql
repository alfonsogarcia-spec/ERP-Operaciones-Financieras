-- ============================================================================
-- Cards (BSO) · Control interno de tesorería: fondeos de Empresas, Unidades de negocio y Tarjetas.
-- Schema aislado `cards` (igual que `disputa` y `cumplimiento`). Idempotente.
--   La empresa manda: fondeo neto + comisión (% del fondeo) + IVA (% de la comisión).
--   Cada entidad tiene una CLABE designada a la que debe llegar su fondeo.
-- ============================================================================
create schema if not exists cards;

-- Estructura: EMPRESA → UN (unidad de negocio) → TARJETA. La tarjeta puede colgar directo de la empresa.
create table if not exists cards.entidades (
  id            serial primary key,
  nivel         text not null check (nivel in ('EMPRESA','UN','TARJETA')),
  parent_id     integer references cards.entidades(id) on delete restrict,
  empresa_id    integer,                                   -- raíz de la rama (la propia empresa se apunta a sí misma)
  nombre        text not null,
  referencia    text,                                      -- RFC (empresa) · clave interna (UN) · últimos 4 / alias (tarjeta)
  clabe         text not null,                             -- CLABE designada para recibir su fondeo
  comision_pct  numeric check (comision_pct is null or (comision_pct >= 0 and comision_pct <= 25)),   -- null = hereda del padre
  iva_pct       numeric check (iva_pct is null or (iva_pct >= 0 and iva_pct <= 25)),
  activo        boolean not null default true,
  notas         text,
  creado_por    text,
  creado_at     timestamptz not null default now(),
  actualizado_at timestamptz not null default now(),
  constraint cards_entidad_clabe_uk unique (clabe),
  constraint cards_entidad_padre_ck check ((nivel = 'EMPRESA' and parent_id is null) or (nivel <> 'EMPRESA' and parent_id is not null))
);
create index if not exists idx_cards_ent_parent on cards.entidades(parent_id);
create index if not exists idx_cards_ent_empresa on cards.entidades(empresa_id);

create sequence if not exists cards.fondeos_folio_seq;

-- Un fondeo = un depósito recibido en la CLABE de una entidad. Las tasas y la CLABE se congelan al registrar.
create table if not exists cards.fondeos (
  id               serial primary key,
  folio            text not null unique,
  entidad_id       integer not null references cards.entidades(id),
  empresa_id       integer not null,
  fecha            date not null,                          -- fecha en que se recibió (según CEP / estado de cuenta)
  monto_recibido   numeric not null check (monto_recibido > 0),
  fondeo           numeric not null,                       -- neto que se abona a la entidad
  comision         numeric not null,
  iva              numeric not null,
  redondeo         numeric not null default 0,             -- centavos que no cuadran en el desglose
  comision_pct     numeric not null,
  iva_pct          numeric not null,
  fondeo_solicitado numeric,                               -- lo que la empresa dijo que iba a fondear (opcional, para detectar diferencias)
  clabe_destino    text not null,
  clave_rastreo    text,
  banco_ordenante  text,
  estatus          text not null default 'REGISTRADO' check (estatus in ('REGISTRADO','VALIDADO','CANCELADO')),
  validado_por     text,
  validado_at      timestamptz,
  nota_validacion  text,
  cancelado_por    text,
  cancelado_at     timestamptz,
  motivo_cancelacion text,
  notas            text,
  creado_por       text,
  creado_at        timestamptz not null default now()
);
create index if not exists idx_cards_fon_fecha on cards.fondeos(fecha desc);
create index if not exists idx_cards_fon_ent on cards.fondeos(entidad_id);
create index if not exists idx_cards_fon_emp on cards.fondeos(empresa_id, fecha);
-- Evita registrar dos veces el mismo SPEI (misma clave de rastreo el mismo día), salvo cancelados.
create unique index if not exists uq_cards_fon_rastreo on cards.fondeos(upper(clave_rastreo), fecha)
  where clave_rastreo is not null and estatus <> 'CANCELADO';

-- CEP (Comprobante Electrónico de Pago): uno o varios archivos por fondeo. Contenido cifrado (AES-GCM), igual que las evidencias de Disputas.
create table if not exists cards.fondeo_ceps (
  id            serial primary key,
  fondeo_id     integer not null references cards.fondeos(id) on delete cascade,
  filename      text not null,
  mime          text,
  bytes_cifrado bytea not null,
  bytes_size    integer,
  sha256_hash   text,
  subido_por    text,
  subido_at     timestamptz not null default now()
);
create index if not exists idx_cards_cep_fon on cards.fondeo_ceps(fondeo_id);

create table if not exists cards.fondeo_eventos (
  id         serial primary key,
  fondeo_id  integer not null references cards.fondeos(id) on delete cascade,
  ts         timestamptz not null default now(),
  actor      text,
  tipo       text not null,          -- alta · edicion · cep_alta · cep_baja · validado · cancelado
  detalle    text
);
create index if not exists idx_cards_evt_fon on cards.fondeo_eventos(fondeo_id, ts);

-- Lectura automática del CEP (clave de rastreo, monto, CLABE, partes…) y quién envió el depósito.
alter table cards.fondeo_ceps add column if not exists datos     jsonb;      -- lo que el CEP dice
alter table cards.fondeo_ceps add column if not exists formato   text;       -- cep_banxico · dispersion_polipay · xml · pdf_generico · consulta_estado_banxico …
alter table cards.fondeo_ceps add column if not exists confianza text;
alter table cards.fondeo_ceps add column if not exists es_cep    boolean;    -- false = el documento dice que NO es un CEP
alter table cards.fondeos add column if not exists ordenante_nombre text;
alter table cards.fondeos add column if not exists ordenante_rfc    text;

-- ===== Ciclo de solicitud → CEP → asignación de saldo (comercial solicita · tesorería asigna) =====
-- SOLICITADO (esperando CEP) → POR_ASIGNAR (CEP aceptado) → ASIGNADO (tesorería confirma) · RECHAZADO · CANCELADO.
-- Una solicitud nace sin fecha ni monto recibido: se llenan con lo que dice el CEP.
alter table cards.fondeos alter column monto_recibido drop not null;
alter table cards.fondeos alter column fecha drop not null;
alter table cards.fondeos add column if not exists origen          text not null default 'MANUAL';   -- SOLICITUD (la pide un comercial) | MANUAL (tesorería registra algo ya recibido)
alter table cards.fondeos add column if not exists monto_esperado  numeric;                          -- total que la empresa debe depositar (fondeo + comisión + IVA), cotizado al solicitar
alter table cards.fondeos add column if not exists solicitante_id     integer;
alter table cards.fondeos add column if not exists solicitante_nombre text;
alter table cards.fondeos add column if not exists solicitado_at   timestamptz;
alter table cards.fondeos add column if not exists rechazado_por   text;
alter table cards.fondeos add column if not exists rechazado_at    timestamptz;
alter table cards.fondeos add column if not exists motivo_rechazo  text;
alter table cards.fondeos drop constraint if exists fondeos_estatus_check;
update cards.fondeos set estatus = case when exists (select 1 from cards.fondeo_ceps c where c.fondeo_id = cards.fondeos.id) then 'POR_ASIGNAR' else 'SOLICITADO' end where estatus = 'REGISTRADO';
update cards.fondeos set estatus = 'ASIGNADO' where estatus = 'VALIDADO';
alter table cards.fondeos add constraint fondeos_estatus_check check (estatus in ('SOLICITADO','POR_ASIGNAR','ASIGNADO','RECHAZADO','CANCELADO'));
alter table cards.fondeos alter column estatus set default 'SOLICITADO';
-- validado_por / validado_at / nota_validacion = quién asignó el saldo (tesorería), cuándo y su nota.
create index if not exists idx_cards_fon_estatus on cards.fondeos(estatus);
create index if not exists idx_cards_fon_solic on cards.fondeos(solicitante_id);
-- Comercial responsable de la empresa (usuarios.id). Solo se llena en EMPRESA.
alter table cards.entidades add column if not exists agente_id integer;

-- ===== CANDADO DE ASIGNACIÓN =====
-- Un fondeo solo puede quedar ASIGNADO si tiene al menos un CEP VALIDADO por el sistema (lo marca `validado` al aceptarlo:
-- es CEP legible, la CLABE beneficiaria es la de la entidad, trae monto y clave de rastreo) y ya tiene monto, fecha y clave de rastreo.
-- Se aplica en la propia base de datos: ninguna ruta, script o consulta directa puede saltárselo. Y una vez asignado, su CEP no se toca.
alter table cards.fondeo_ceps add column if not exists validado boolean not null default false;
-- CEP cargados antes de existir la marca: se validan con la misma regla.
update cards.fondeo_ceps c set validado = true
 where c.validado = false and c.datos is not null and coalesce(c.es_cep, true) and c.formato in ('cep_banxico','xml','dispersion_polipay')
   and (c.datos->>'monto')::numeric > 0 and nullif(c.datos->>'clave_rastreo','') is not null
   and c.datos->'beneficiario'->>'cuenta' = (select f.clabe_destino from cards.fondeos f where f.id = c.fondeo_id);

-- Única excepción: tesorería puede asignar SIN CEP (asignado_sin_cep) dejando el motivo; entonces solo se exigen monto, fecha y motivo.
alter table cards.fondeos add column if not exists asignado_sin_cep boolean not null default false;
alter table cards.fondeos add column if not exists sin_cep_motivo text;
create or replace function cards.candado_asignacion() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and old.estatus = 'ASIGNADO' and new.asignado_sin_cep is distinct from old.asignado_sin_cep then
    raise exception 'El fondeo % ya está asignado: no se cambia si se asignó sin CEP.', new.folio using errcode = '23514';
  end if;
  if new.estatus = 'ASIGNADO' and (tg_op = 'INSERT' or old.estatus is distinct from 'ASIGNADO') then
    if new.asignado_sin_cep then
      if new.monto_recibido is null or new.monto_recibido <= 0 or new.fecha is null or length(btrim(coalesce(new.sin_cep_motivo, ''))) < 10 then
        raise exception 'Candado de tesorería: asignar sin CEP exige monto, fecha y el motivo (mínimo 10 caracteres) en el fondeo %.', new.folio using errcode = '23514';
      end if;
    elsif new.monto_recibido is null or new.monto_recibido <= 0 or new.fecha is null or new.clave_rastreo is null
       or not exists (select 1 from cards.fondeo_ceps c where c.fondeo_id = new.id and c.validado) then
      raise exception 'Candado de tesorería: no se puede asignar el saldo del fondeo % sin un CEP validado.', new.folio using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists trg_cards_candado on cards.fondeos;
create trigger trg_cards_candado before insert or update of estatus, asignado_sin_cep on cards.fondeos
  for each row execute function cards.candado_asignacion();

create or replace function cards.cep_inmutable() returns trigger language plpgsql as $$
declare est text; fid integer;
begin
  fid := case when tg_op = 'DELETE' then old.fondeo_id else new.fondeo_id end;
  select estatus into est from cards.fondeos where id = fid;
  if est = 'ASIGNADO' then
    raise exception 'Candado de tesorería: el CEP de un fondeo asignado no se modifica ni se elimina.' using errcode = '23514';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;
drop trigger if exists trg_cards_cep_inmutable on cards.fondeo_ceps;
create trigger trg_cards_cep_inmutable before update of fondeo_id, filename, bytes_cifrado, sha256_hash, datos, formato or delete on cards.fondeo_ceps
  for each row execute function cards.cep_inmutable();


-- ===== BENEFICIARIO Y BANCO de cada cuenta de fondeo =====
-- Catálogo de bancos de Cards: copia del catálogo "Bancos SPEI" de MCEB (se carga al arrancar, ver lib/cards-bancos.js).
-- `prefijo` = los 3 primeros dígitos de la CLABE de ese banco; con él se identifica el banco al capturar la CLABE.
create table if not exists cards.bancos (
  codigo_spei integer primary key,
  nombre      text not null,
  prefijo     text,
  activo      boolean not null default true
);
create unique index if not exists uq_cards_bancos_nombre on cards.bancos(lower(nombre));
create index if not exists idx_cards_bancos_prefijo on cards.bancos(prefijo);

-- Quién es el titular de la CLABE y en qué banco está; el CEP debe decir lo mismo.
alter table cards.entidades add column if not exists beneficiario text;
alter table cards.entidades add column if not exists banco_codigo integer references cards.bancos(codigo_spei);
-- Igual que la CLABE y las tasas, se congelan en el fondeo al crearlo.
alter table cards.fondeos add column if not exists beneficiario_destino   text;
alter table cards.fondeos add column if not exists banco_destino          text;
alter table cards.fondeos add column if not exists banco_codigo_destino   integer;

-- ===== DESTINATARIOS del aviso de "nueva solicitud" =====
-- Quien registra la solicitud es quien tiene la sesión abierta (solicitante_id / solicitante_nombre). Al registrarla, se avisa por
-- correo a estas personas. Correo y nombre van cifrados (igual que los demás destinatarios del sistema).
create table if not exists cards.destinatarios (
  id             serial primary key,
  email_cifrado  text not null,
  email_hash     text not null unique,
  nombre_cifrado text,
  tipo           text not null default 'to' check (tipo in ('to','cc','bcc')),
  activo         boolean not null default true,
  creado_por     text,
  creado_at      timestamptz not null default now()
);

-- ===== COMPROBANTE DEL SALDO ASIGNADO =====
-- Evidencia que tesorería sube del sistema donde se ve el saldo ya asignado (captura, PDF o Excel). Cifrada igual que el CEP.
create table if not exists cards.fondeo_comprobantes (
  id            serial primary key,
  fondeo_id     integer not null references cards.fondeos(id) on delete cascade,
  filename      text not null,
  mime          text,
  bytes_cifrado bytea not null,
  bytes_size    integer,
  sha256_hash   text,
  subido_por    text,
  subido_at     timestamptz not null default now()
);
create index if not exists idx_cards_comp_fon on cards.fondeo_comprobantes(fondeo_id);

-- ===== DESTINATARIOS POR CORREO =====
-- Cada correo de Cards (nueva solicitud, por asignar, asignado, rechazado, cancelada) tiene sus propios destinatarios:
-- los automáticos (quien solicitó · usuarios con rol Tesorería Cards), configurados en cards.avisos, y los fijos de cards.destinatarios.
alter table cards.destinatarios add column if not exists evento text not null default 'solicitado';
alter table cards.destinatarios drop constraint if exists destinatarios_email_hash_key;
create unique index if not exists uq_cards_dest_evento_email on cards.destinatarios(evento, email_hash);
create table if not exists cards.avisos (
  evento        text primary key,
  activo        boolean not null default true,        -- enviar este correo
  a_solicitante boolean not null default false,       -- recibe quien solicitó
  a_tesoreria   boolean not null default false        -- reciben los usuarios con rol Tesorería Cards
);
insert into cards.avisos(evento, a_solicitante, a_tesoreria) values
  ('solicitado', false, false), ('por_asignar', false, true), ('asignado', true, false), ('rechazado', true, false), ('cancelado', true, false)
on conflict do nothing;

-- ===== HILO DE CORREO =====
-- El primer correo que se envía de un fondeo (normalmente "Nueva solicitud") fija el hilo: su Message-ID y su asunto.
-- Los correos de estatus posteriores salen como respuesta suya ("Re: …") y caen en la misma conversación.
alter table cards.fondeos add column if not exists correo_msgid  text;
alter table cards.fondeos add column if not exists correo_asunto text;

-- ===== CONTABILIDAD: corte de comisiones (acumulado, como el corte de MCEB) =====
-- Razón social con la que se factura a la empresa (el RFC es `referencia`, como siempre).
alter table cards.entidades add column if not exists razon_social text;
-- Nombre comercial de la empresa: con el que se le conoce. El `nombre` sigue siendo la razón social con la que se factura.
alter table cards.entidades add column if not exists nombre_comercial text;
-- Cada corte congela lo cobrado y guardado hasta ese momento: fondeos ASIGNADOS con su fecha de depósito, que aún no entraron a otro corte.
-- Lo que no estaba guardado (o se asigna después) cae en el siguiente corte. Cada fondeo entra a un solo corte.
create table if not exists cards.cortes_comision (
  id             serial primary key,
  fecha_corte    date not null,                          -- día en que se hizo (hora de CDMX)
  depositos_hasta date not null,                         -- entran los depósitos hasta esta fecha
  origen         text not null default 'MANUAL' check (origen in ('MANUAL','POS')),
  pos_corte_id   integer,                                -- el corte de POS Settlement con el que se hizo
  estado         text not null default 'GENERADO' check (estado in ('GENERADO','ENVIADO')),
  resumen        jsonb not null default '[]'::jsonb,     -- por empresa: razón social, RFC, fondeos, comisión, IVA, total a facturar
  detalle        jsonb not null default '[]'::jsonb,     -- por fondeo
  totales        jsonb not null default '{}'::jsonb,
  generado_por   text,
  generado_at    timestamptz not null default now(),
  enviado_at     timestamptz,
  enviado_por    text,
  enviado_a      text,
  message_id     text
);
alter table cards.fondeos add column if not exists corte_comision_id integer references cards.cortes_comision(id) on delete set null;
create index if not exists idx_cards_fon_corte on cards.fondeos(corte_comision_id);
-- "Corte de comisiones" en Destinatarios: ¿se hace junto con cada corte de POS Settlement?
alter table cards.avisos add column if not exists con_corte_pos boolean not null default true;
insert into cards.avisos(evento, a_solicitante, a_tesoreria) values ('corte', false, false) on conflict do nothing;

-- Correo de quien asignó el saldo (el usuario que "realiza el fondeo"): sale en el correo de saldo asignado.
alter table cards.fondeos add column if not exists validado_por_email text;

-- ===== COMPROBANTE DEL SALDO ASIGNADO: validación del monto =====
-- Al subirlo se lee (PDF/Excel) o tesorería captura el monto que ve (captura de pantalla), y debe ser igual al fondeo neto calculado.
-- Los comprobantes anteriores quedan con validado=false ("sin validar").
alter table cards.fondeo_comprobantes add column if not exists monto_leido    numeric;
alter table cards.fondeo_comprobantes add column if not exists monto_esperado numeric;                 -- el calculado al momento de validar
alter table cards.fondeo_comprobantes add column if not exists origen_monto   text;                    -- lectura (del archivo) | captura (la escribió tesorería)
alter table cards.fondeo_comprobantes add column if not exists validado       boolean not null default false;
alter table cards.fondeo_comprobantes add column if not exists datos          jsonb;

-- ===== ESTRUCTURA HEREDADA: empresa → unidad de negocio → tarjeta =====
-- La empresa lleva todos los datos (razón social, RFC, cuenta de fondeo, comisión, IVA, tipo de operación). Sus UN y tarjetas los heredan:
-- una CLABE vacía = usa la cuenta de fondeo de su padre. La tarjeta se identifica por el correo de su usuario (no por el número de tarjeta).
alter table cards.entidades alter column clabe drop not null;
alter table cards.entidades add column if not exists correo_usuario text;
create unique index if not exists uq_cards_tarjeta_correo on cards.entidades(empresa_id, lower(correo_usuario)) where nivel = 'TARJETA' and correo_usuario is not null and activo;

-- ===== EL CEP YA ES OPCIONAL =====
-- Antes el CEP era un candado: sin CEP validado no se podía asignar el saldo (salvo la excepción «sin CEP» de tesorería). Ahora subirlo es opcional;
-- el candado de la asignación es el comprobante del saldo con su monto validado (lo aplican las rutas y la pantalla). La base solo exige que el
-- fondeo asignado tenga monto y fecha (la ruta los completa con la cotización y el día de la asignación cuando no hay CEP).
create or replace function cards.candado_asignacion() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and old.estatus = 'ASIGNADO' and new.asignado_sin_cep is distinct from old.asignado_sin_cep then
    raise exception 'El fondeo % ya está asignado: no se cambia si se asignó sin CEP.', new.folio using errcode = '23514';
  end if;
  if new.estatus = 'ASIGNADO' and (tg_op = 'INSERT' or old.estatus is distinct from 'ASIGNADO') then
    if new.monto_recibido is null or new.monto_recibido <= 0 or new.fecha is null then
      raise exception 'Candado de tesorería: el fondeo % no se puede asignar sin monto y fecha.', new.folio using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
-- Las solicitudes que esperaban CEP pasan a tesorería (ya no hay estado «Esperando CEP»).
with m as (update cards.fondeos set estatus = 'POR_ASIGNAR' where estatus = 'SOLICITADO' returning id)
insert into cards.fondeo_eventos(fondeo_id, actor, tipo, detalle)
  select id, 'sistema', 'por_asignar', 'El CEP ya es opcional: pasa a tesorería para asignar el saldo' from m;

-- ===== BENEFICIARIO FIJO DE LA CUENTA DE FONDEO =====
-- Toda cuenta de fondeo (empresa, unidad de negocio o tarjeta, con la CLABE que tenga) tiene siempre el mismo beneficiario: BECM Servicios de Occidente.
-- Se corrigen las cuentas ya registradas y los fondeos que aún no se asignan (los asignados conservan lo que tenían).
update cards.entidades set beneficiario = 'BECM Servicios de Occidente' where clabe is not null and beneficiario is distinct from 'BECM Servicios de Occidente';
update cards.fondeos set beneficiario_destino = 'BECM Servicios de Occidente'
  where estatus in ('SOLICITADO', 'POR_ASIGNAR', 'RECHAZADO') and beneficiario_destino is not null and beneficiario_destino is distinct from 'BECM Servicios de Occidente';

-- Contabilidad por calendario (como el Registro contable de POS Settlement): semanas 1-10, 11-17, 18-24 y 25-fin de cada mes, por fecha de depósito.
-- Una fila por semana ENVIADA (semana 1..4) con las cifras que se mandaron; semana 0 = resumen mensual enviado. Lo demás se calcula al consultar.
create table if not exists cards.cortes_contables (
  anio          integer not null,
  mes           integer not null check (mes between 1 and 12),
  semana        integer not null check (semana between 0 and 4),
  periodo_desde date not null,
  periodo_hasta date not null,
  fondeos       integer not null default 0,
  empresas      integer not null default 0,
  fondeo        numeric not null default 0,
  comision      numeric not null default 0,
  iva           numeric not null default 0,
  total_facturar numeric not null default 0,
  estado        text not null default 'Enviado',
  enviado_at    timestamptz,
  enviado_por   text,
  enviado_a     text,
  message_id    text,
  primary key (anio, mes, semana)
);
