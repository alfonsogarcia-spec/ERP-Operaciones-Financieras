-- ============================================================================
-- SOBRE TASA por financiamiento de TPV (ver lib/sobretasa.js)
-- Un convenio = terminales vendidas a un grupo de cliente (o a un comercio) que se recuperan con una sobre tasa que se suma a la tasa pactada en
-- cada corte, + IVA, hasta cubrir cantidad × precio unitario. Idempotente: se aplica en cada arranque.
-- ============================================================================
create table if not exists sobretasas (
  id                    serial primary key,
  folio                 text unique,                 -- STT-YYYY-NNNNNN
  id_grupo              integer not null,
  grupo_cliente         text,                         -- nombre del grupo al dar de alta (informativo)
  numero_afiliacion     text,                         -- null = todas las afiliaciones del grupo
  comercio              text,                         -- null = todos los comercios; con valor solo cobra sobre las transacciones de ese comercio
  concepto              text,
  cantidad_terminales   integer not null check (cantidad_terminales > 0),
  precio_unitario       numeric not null check (precio_unitario > 0),
  monto_total           numeric not null check (monto_total > 0),   -- cantidad × precio unitario: lo que se recupera (sin IVA)
  sobretasa             numeric not null check (sobretasa > 0 and sobretasa < 1),
  monto_cobrado         numeric not null default 0,   -- sobre tasa cobrada a la fecha (sin IVA)
  iva_cobrado           numeric not null default 0,   -- IVA de lo cobrado (informativo: no abona al financiamiento)
  estatus               text not null default 'Activa'
                        check (estatus in ('Activa','Pausada','Liquidada','Cancelada')),
  fecha_inicio          date,                         -- no cobrar antes de esta fecha de liquidación
  fecha_liquidada       date,
  liquidada_en_corte_id integer,
  aviso_casi_at         timestamptz,                  -- cuándo se avisó que va por el 80 % (una sola vez)
  aviso_liquidada_at    timestamptz,                  -- cuándo se avisó que se liquidó (una sola vez)
  motivo_cancelacion    text,
  creado_por            text,
  creado_at             timestamptz not null default now(),
  actualizado_at        timestamptz not null default now()
);
create index if not exists idx_sobretasas_estatus on sobretasas(estatus, id_grupo);

-- Qué cobró cada corte por convenio y afiliación (permite revertir exacto al borrar o rechazar un corte, y alimenta el estado de cuenta).
create table if not exists sobretasa_aplicaciones (
  id                 serial primary key,
  corte_id           integer not null references cortes(id_corte) on delete cascade,
  sobretasa_id       integer not null references sobretasas(id),
  numero_afiliacion  text not null,
  id_grupo           integer,
  tasa               numeric not null,
  base_dom           numeric not null default 0,      -- monto operado sobre el que se calculó (bolsa DOM)
  base_amex          numeric not null default 0,
  monto_dom          numeric not null default 0,      -- sobre tasa cobrada (sin IVA) por bolsa
  monto_amex         numeric not null default 0,
  monto              numeric not null,                -- total sin IVA
  iva                numeric not null default 0,
  creado_at          timestamptz not null default now(),
  unique (corte_id, sobretasa_id, numero_afiliacion)
);
create index if not exists idx_sobretasa_ap_corte on sobretasa_aplicaciones(corte_id);
create index if not exists idx_sobretasa_ap_conv on sobretasa_aplicaciones(sobretasa_id);
