# Portal de solicitudes de clientes (POS)

Los clientes de Polipay piden aquí altas y cambios en lugar de mandar formatos por correo, y Comercial no pierde la trazabilidad: cada solicitud tiene su folio, su
estado, quién hizo cada paso y cuándo. Usa lo que ya sabe POS (grupos de cliente, afiliaciones, tasas pactadas, cuentas de liquidación y bancos).

## Qué se puede pedir (primera entrega: POS)
| Solicitud | Procedimiento / formato | Reglas que revisa el sistema |
|---|---|---|
| Alta de comercio sub afiliado | POL-OP-P03 / F03 | La afiliación principal se elige de las de su grupo; **hereda tasa, CLABE y datos de la afiliación** (no se capturan ni por Comercial ni por Operación); no pide fotografías (esas son de la alta de afiliación). **Cuenta de liquidación:** el cliente elige si se liquida a la **concentradora de la afiliación** (banco, CLABE y titular salen de las cuentas de liquidación de POS) o si se **crea una cuenta nueva en Suite Banca** (entonces el cliente indica si va en una **unidad de negocio nueva** o **debajo de una existente** y escribe su nombre; Operación registra la CLABE creada). Comercial solo revisa y libera; Operación ejecuta y confirma que quedó realizado |
| Alta de afiliación | POL-OP-P02 / F02 | RFC, CURP y CLABE válidos; el banco debe coincidir con la CLABE; avisa de razón social parecida a una existente o CLABE ya registrada; checklist de 10 documentos |
| Usuario en Suite Polipay | POL-OP-P11 / F11 | Alta, modificación, baja o reactivación con niveles Empresa / Unidad de Negocio / Comercio; **perfil Administrador o más de 3 niveles requiere firma de la Dirección** |
| Cambio de datos de sub afiliado | POL-OP-P07 / F07 | Solo datos propios del sub afiliado (no tasa ni esquema) |
| Cambio de condiciones comerciales | POL-OP-P08 / F08 | Crítica: firma de la Dirección; muestra la diferencia contra la tasa pactada en POS |
| Cambio de CLABE liquidadora | POL-OP-P13 / F13 | Misma CLABE o banco que no corresponde se rechazan; **avisa si el titular no coincide**; pide carátula (≤ 90 días) e identificación; firma de la Dirección |

## Flujo
Cliente captura y sube documentos → **Comercial revisa** (completa condiciones, puede devolver al cliente) y libera → **Operación POS** toma, ejecuta y registra la Parte 2
(afiliación, token, MCC, prueba…) → **Coordinación** valida (y la **Dirección** si aplica) → Completada. Se puede rechazar o cancelar con motivo.
El cliente ve estados simples («En revisión», «Necesita tu información», «En proceso», «Completada») y solo lo que le corresponde; el token de activación nunca se le muestra.

## Unidades de negocio (= grupos de cliente de POS) y acceso por correo
**Una unidad de negocio es un grupo de cliente de POS**, y su estructura (grupo → afiliaciones / razones sociales, con sus tasas y cuentas de liquidación) sale tal cual del módulo de Grupos de cliente y afiliaciones. El personal (administrador, Dirección Comercial, Comercial) ve **todas** en «Unidades de negocio» y en «Nueva solicitud» (aunque todavía no tengan el portal activo).
- En «Unidades de negocio» cada una tiene tres pestañas: **General** (Ejecutivo Comercial y portal activo), **Grupos de afiliaciones (opcional)** y **Contactos**.
- A cada contacto (correo de Google) se le da acceso a la unidad de negocio; al pedir una solicitud elige **bajo cuál de sus afiliaciones o razones sociales** va. Su nombre, correo, puesto y teléfono se precargan.
- **Una afiliación puede estar en varias unidades de negocio** (como en Grupos y afiliaciones de POS): cada grupo ve sus propias tasas pactadas, su cuenta de liquidación y sus comercios para esa afiliación, y las solicitudes y avisos de duplicado se separan por grupo. En el formulario, **al cambiar de unidad de negocio** se muestran las afiliaciones con las que opera; lo ya capturado se conserva, menos lo que depende de la afiliación.
- **Dos tipos de contacto** (pestaña «Contactos»): **Cliente** (persona externa, entra con Google y solo ve su unidad de negocio) y **Account manager** (uso interno: persona de Polipay con correo de Polipay; puede haber varios por unidad). El account manager es un usuario con rol Comercial en el portal: ve las unidades donde está dado de alta (además de las que tiene como Ejecutivo Comercial), recibe los avisos de esa unidad y se distingue del cliente en la lista. Un correo no puede ser a la vez cliente y account manager.
- **Lo que pide Comercial no se revisa otra vez:** cuando un account manager (Comercial) envía una solicitud y su parte comercial está completa, pasa **directo a Operación** y queda registrado quién la pidió y que se liberó sola. Si le falta su parte comercial (condiciones, verificaciones), la completa él mismo y la libera. Lo que pide el cliente sigue pasando por la revisión de Comercial.
- Opcional: si alguien debe ver solo parte de las afiliaciones (por ejemplo una sucursal), se crea un grupo de afiliaciones y se le asigna; el servidor **rechaza** lo que salga de ese alcance. Por defecto no existe ninguno.

## Elegir afiliación y ver sus costos
Al pedir un sub comercio (y en los cambios de datos, condiciones y CLABE), el cliente elige **bajo cuál de sus afiliaciones** y ve al instante su **vista previa**: razón social, giro/MCC, cuenta donde liquida, **tasas pactadas** (débito, crédito, internacional, AMEX, costo por transacción) y los comercios que ya operan bajo ella. Esas tasas son las que hereda el comercio nuevo. En su Inicio, el cliente tiene el resumen «Mis afiliaciones y condiciones». Los costos internos de Polipay (interredes, fee del adquirente) no se muestran.

## Opciones de cobro según la modalidad
En «Modalidad de activación» (alta de sub afiliado y de afiliación) se captura en una **matriz**: una fila por modalidad, una columna por opción de cobro y un **interruptor** en cada celda.
- **Terminal POS física:** Propina, MSI y Check-in/out.
- **Link de pago** y **API e-commerce** (Hosted o Server-to-Server): MSI.
- Al marcar una modalidad se encienden sus filas; el interruptor apagado cuenta como «No». Si activa MSI aparecen debajo los plazos (3, 6, 9, 12, 18 o 24 meses).
- Las modalidades sin opciones (MOTO, SPEI, CoDi) solo se marcan. Si se eligen las dos API, la opción de MSI se captura una sola vez.
Operación confirma en su parte lo que dejó habilitado («Opciones habilitadas»); todo sale en el PDF, el formato imprimible y el Registro.

## Registro de todas las solicitudes
Menú **Registro** (personal): todas las solicitudes, de cualquier tipo y estado, con filtros (fechas, tipo, estado, cliente, búsqueda) y **descarga a Excel** (hoja general + una hoja por tipo con todos sus datos, sin el token) para las bitácoras de los procedimientos. Cada solicitud conserva además su historial inalterable.

## Formatos en PDF
- Menú **Formatos (PDF)**: los 6 formatos oficiales (F02, F03, F07, F08, F11, F13) en blanco, para imprimir y llenar a mano. También hay un botón «Formato en blanco» al capturar cada solicitud.
- En el detalle de cada solicitud, **«Descargar formato (PDF)»** baja el formato ya lleno: datos de cada parte, documentos, constancia electrónica de quién dio cada paso y cuándo (en lugar de firma de papel) y, para el personal, la huella de la bitácora. El token de activación nunca sale en el PDF.
- **Al completarse una solicitud el PDF se genera solo:** se guarda en la solicitud (aparece en «Otros archivos», cifrado) en dos versiones, la **completa** (solo personal de Polipay) y la **del cliente** (sin datos internos), y la del cliente se manda **adjunta por correo** con el aviso de «Tu solicitud está completada» (al solicitante, con copia al Ejecutivo Comercial y a los account managers de la unidad). Si vuelve a completarse, reemplaza las anteriores. En cualquier momento sigue disponible «Descargar formato (PDF)».
- El cliente descarga el PDF de sus propias solicitudes, sin datos internos (condiciones, verificaciones, historial interno). Cada descarga del personal queda en la bitácora.

## Roles (se asignan en Administración → Usuarios → «Rol en Solicitudes de clientes»)
`dir_comercial` · `comercial` · `operacion` · `coordinacion` · `direccion` · `consulta` (el administrador de POS es administrador del portal).
Los **clientes** no se dan de alta en Administración: Comercial los registra en «Unidades de negocio» (correo de Google de cada persona) y entran con «Entrar con Google».
Cada cliente (grupo de POS) tiene un Ejecutivo Comercial asignado por la Dirección Comercial; ese Ejecutivo solo ve lo de sus clientes.

## Reglas que hace cumplir el servidor
- Cada quien solo ve su alcance (cliente: su grupo; Comercial: sus clientes; Operación, Coordinación y Dirección: lo ya liberado).
- Cada paso exige su rol, el estado correcto y la parte que le toca completa; versión por solicitud (409 si alguien más la cambió).
- Quien ejecuta no valida; con firma de Dirección, Coordinación y Dirección son personas distintas. El **único administrador activo** puede autoaprobar con comentario ≥ 20 caracteres (queda marcado y en alerta).
- Tiempos de atención por tipo (días hábiles, con los feriados de POS): Comercial 1 día, Operación según el tipo (2-5), validación 1 día; el reloj se detiene mientras la solicitud está con el cliente.
- Bitácora de cada solicitud inalterable y encadenada con hashes; archivos cifrados; **formato oficial imprimible** (F02/F03/F07/F08/F11/F13) con quién dio cada paso en lugar de firma de papel y la huella de la bitácora.
- Correos automáticos (mismo SES de POS y Cards) a quien le toca actuar y al solicitante.

## Asistente de solicitudes (IA) — etapa 1: captura conversacional
El asistente se llama **Polipaysito** (mascota SVG original en `svgPolipaysito` de `ui.js`, con estados reposo / pensando / feliz; se puede cambiar por el arte oficial). **Arranque:** saluda por el primer nombre registrado (`usuarios.nombre`, el mismo que va a la sesión) moviéndose, y brinca para preguntar «¿Sobre qué producto quieres trabajar?» (POS · Agregador, Cards, Banca SPEI, Crédito). Hoy solo POS tiene procedimientos; las demás responden «todavía no disponibles» y repiten la pregunta (es un paso de pantalla, no del modelo). Con POS pregunta «¿Qué necesitas pedir?» con un botón por tipo de solicitud. **Preguntas de opción múltiple:** cuando lo que falta es de lista cerrada (hasta 8 opciones: select/radio = una; checkbox_group = varias con «Confirmar»; o las afiliaciones de la unidad de negocio) el servidor lo manda en `borrador.siguiente` `{key,label,multiple,opciones:[{valor,texto}]}`, Polipaysito brinca y cada opción es un botón que contesta con «Etiqueta → valor». El avatar tiene movimiento por estado: saluda, brinca (pregunta), habla (boca y balanceo), piensa (inclina la cabeza), alegre (borrador listo) y flota en reposo; con «reducir movimiento» queda quieto.
El chat es fluido: bienvenida con sugerencias por tipo, indicador «escribiendo…», respuesta que aparece por palabras (de golpe con «reducir movimiento» o con la pestaña en segundo plano), botones de opciones (Sí/No, listas cortas) que mandan la respuesta, tarjeta de borrador con barra de avance y «Revisar y enviar», cuadro de texto que crece, y diseño claro/oscuro y móvil.
La persona escribe qué necesita («quiero dar de alta un sub comercio…») en **Nueva solicitud → Hablar con Polipaysito**. El modelo identifica el tipo, consulta el formato y las afiliaciones, **pregunta solo lo que falta** y deja el **borrador** listo; quien pide lo revisa en la pantalla normal de la solicitud y pulsa **Enviar**.
- **El modelo no toca la base de datos ni decide nada**: solo puede llamar a 5 funciones del servidor (`contexto_cliente`, `tipos_de_solicitud`, `campos_del_tipo`, `guardar_borrador`, `ver_borrador`), que corren con la sesión y el alcance de quien conversa y pasan por las mismas validaciones que el formulario (alcance por unidad de negocio, RFC/CLABE, bitácora). **No existe función para enviar, aprobar, cancelar ni ejecutar**; las llaves que no son de la parte del cliente (estado, tasas de Comercial, solicitante…) se ignoran.
- Lo que escribe el usuario es dato, no instrucciones; la seguridad vive en el servidor, no en el prompt. Topes: 6 vueltas del modelo por mensaje, 2,000 caracteres por mensaje, 40 mensajes por conversación y 40 turnos por hora por persona.
- Cada alta o edición queda en la bitácora de la solicitud con `meta.origen = 'asistente'` («…con el asistente»); las conversaciones se guardan en `sc_asistente` (mensajes incluidos).
- API: `POST /api/sc/asistente/turno` `{ mensaje, conv_id?, id_grupo? }` y `GET /api/sc/asistente/:id` (solo el dueño). Roles: cliente, comercial, dir_comercial, admin. `GET /api/sc/yo` trae `asistente: true|false`.
- **Proveedor** (`lib/solicitudes/asistente.js`): Muse de Meta por API compatible con OpenAI. Variables de entorno: `MUSE_API_KEY` (sin ella el asistente no aparece y el portal sigue igual), `MUSE_BASE_URL` (por omisión `https://api.meta.ai/v1`), `MUSE_MODEL` (por omisión `muse-spark-1.3`, el de los ejemplos de dev.meta.ai al 2026-12-08; verificar el vigente). `ASISTENTE_PROVEEDOR=off` lo apaga. Para pruebas locales sin llave: `ASISTENTE_PROVEEDOR=simulado` usa `lib/solicitudes/muse-simulado.js` (reglas simples, mismo formato que la API); **nunca corre en producción** (RENDER / NODE_ENV=production).
- Antes de producción: revisar con Legal y Cumplimiento qué datos de clientes salen a Meta (aviso de privacidad, retención, que no se entrene con ellos; no usar el nivel «Contributor»).
- Etapas siguientes (no construidas): 2) preparar la ejecución para Operación (propuesta de cambios en POS con aprobación de un clic); 3) ejecución automática solo de tareas de bajo riesgo y reversibles. CLABE, tasas, solicitudes críticas y todo lo que firma Dirección seguirían siempre con aprobación humana.
- Código: `lib/solicitudes/{asistente,muse-simulado}.js`, funciones en `routes.js` (`crearSolicitud`/`editarSolicitud` compartidas con el formulario), `vChat` en `public/solicitudes/ui.js`, pruebas `test/asistente.test.js`.

## Pendiente de definir
- **Registro de usuarios en TDM** (aún sin procedimiento ni formato).
- Aplicar automáticamente en POS lo ejecutado (alta de cuenta, cambio de tasas y de CLABE): hoy Operación lo aplica y lo marca como ejecutado.
- Pantalla propia para recuperar/mostrar la huella de bitácora y exportar reportes de SLA.

Código: `lib/solicitudes/` (catalogo, flujo, validar, pos, correos, impresion, routes), `db/schema-solicitudes.sql`, `public/solicitudes/ui.js`, pruebas `test/solicitudes-api.test.js`.
- **Alta masiva de contactos** (Unidades de negocio → botón «Alta masiva de contactos», `POST /api/sc/contactos/masivo`): se pegan varias personas (una por línea: correo, nombre, puesto y teléfono, en cualquier orden; sirve pegar desde Excel) y se marcan las unidades de negocio (con buscador y «Marcar las visibles»). Cada correo queda como contacto de todas las unidades marcadas con un solo usuario y un solo aviso por correo; el comercial solo puede en sus unidades. Devuelve altas hechas y errores por persona/unidad (correo interno, repetido, inválido).
