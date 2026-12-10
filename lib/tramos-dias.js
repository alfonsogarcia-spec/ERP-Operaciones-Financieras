/* ============================================================================
   lib/tramos-dias.js — Parte un periodo en TRAMOS de días completos para procesar histórico largo sin cargarlo todo en memoria.
   El Panel calcula por grupo día × cliente × afiliación, y un grupo nunca cruza de día, así que sumar tramo por tramo da exactamente lo
   mismo que calcular el periodo de golpe. Función pura.
   ========================================================================= */
'use strict';

// porDia: [{ fl: 'YYYY-MM-DD', n: transacciones ese día }] en orden → [{ desde, hasta }]. Cada tramo junta días seguidos hasta ~tope
// transacciones; un día nunca se parte (si un solo día supera el tope, queda solo en su tramo).
function tramosDeDias(porDia, tope) {
  const tramos = []; let n = 0;
  for (const d of porDia || []) {
    if (!tramos.length || n + d.n > tope) { tramos.push({ desde: d.fl, hasta: d.fl }); n = 0; }
    tramos[tramos.length - 1].hasta = d.fl; n += d.n;
  }
  return tramos;
}

module.exports = { tramosDeDias };
