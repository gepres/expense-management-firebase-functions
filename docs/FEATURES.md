# Features

Catálogo de capacidades del sistema, agrupadas por canal de entrada y por capa.

> Versión: 2.6.0 · NLU: Anthropic Sonnet 4.6 + Haiku 4.5 (por env, `src/config/models.ts`) · Transcripción: `gpt-4o-mini-transcribe`

---

## Canales de entrada

| Canal  | Pipeline interno                                                | Latencia típica |
|--------|------------------------------------------------------------------|-----------------|
| Texto  | Regex (`message-parser.ts`) → fallback Anthropic                | ~500 ms – 2 s   |
| Imagen | Descarga Twilio → Anthropic Vision (`extractReceiptData`)       | ~5 – 8 s        |
| Audio  | Descarga Twilio → Whisper (`transcribeAudio`) → Anthropic       | ~6 – 10 s       |

Para cada canal el resto del pipeline es idéntico: inferencia → guardado → confirmación.

---

## Texto

### Formatos reconocidos por regex

```
50 almuerzo
25.50 taxi
100 supermercado

50 en almuerzo
25.50 en taxi

Gasté 50 en almuerzo
Pagué 25.50 soles en taxi
```

### Fallback a Anthropic
Si el regex falla, `AnthropicService.parseExpenseMessage` se encarga del parseo. Útil para mensajes con redacción libre o con información parcial.

### Comandos detectados antes del parseo
Si el texto exacto es uno de los siguientes, se trata como comando y no como gasto:

| Comando  | Aliases                                       |
|----------|-----------------------------------------------|
| `inicio` | `hola`, `hi`, `start`                          |
| `resumen`| `summary`, `total`, `ver gastos`               |
| `ayuda`  | `help`, `comandos`, `commands`, `menu`; soporta `ayuda <tema>` |

`ayuda` lo resuelve `MessageParser.parseHelpCommand` (no `isCommandMessage`): acepta `ayuda` (menú) o `ayuda <tema>` (gastos/cuentas/saldo/pendientes/historial, con aliases y normalización de tildes). También se aceptan prefijos `/comando` (ej: `/resumen`).

---

## Imagen (Anthropic Vision)

### Tipos soportados
- `image/jpeg`
- `image/png`
- `image/gif`
- `image/webp`

### Contenidos esperados
- Capturas de **Yape** y **Plin**.
- Boletas, facturas, recibos físicos fotografiados.
- Screenshots de transferencias bancarias.

### Datos extraídos por el modelo

```ts
{
  monto: number,
  comercio: string,
  descripcion: string,
  fecha: string,        // YYYY-MM-DD HH:MM:SS
  metodoPago: string,   // yape | plin | tarjeta | transferencia | efectivo
  moneda: string,       // PEN | USD | EUR | ...
  categoria: string,    // valor sugerido, se reinfiere contra Firestore
  subcategoria: string | null
}
```

El prompt completo está en `anthropic.service.ts:21-52`. Hay parseo defensivo de bloques ```` ```json ```` y validación de `monto`.

---

## Audio (Whisper + Anthropic)

### Formatos soportados
- `audio/ogg`
- `audio/mpeg`
- `audio/mp4`
- `audio/amr`
- `audio/wav`

### Flujo
1. Descarga autenticada del archivo desde Twilio (`MediaDownloader.downloadTwilioMedia`).
2. Whisper transcribe a español (`language: "es"`).
3. La transcripción se procesa con `AnthropicService.parseExpenseMessage` (igual que un mensaje de texto).
4. Inferencia + guardado.

Mensaje intermedio al usuario:
```
📝 Entendí: "<transcripción>"
⏳ Procesando...
```

---

## Cuentas y Wallet

Cada gasto pertenece a una **cuenta canónica** (colección top-level `accounts`, dueño: web app). La cuenta define la **moneda** por defecto.

- **Desacople "Opción A":** el web app/backend es dueño único del saldo y del ledger. El bot **no** escribe `movements` ni `accounts.saldo`; `saveExpense` solo persiste el `expense`.
- **Cuenta activa:** `AccountService.resolveActiveAccount` → sesión WhatsApp (override temporal) → cuenta canónica `isDefault` → primera cuenta canónica. Si no hay ninguna → `NoCanonicalAccountError` (mensaje guiado, ver "Validación de usuario"). Ya **no** crea cuenta lazy.
- **Saldo (solo lectura):** `saldo`/`saldos` leen el saldo canónico (`bankBalance + cashBalance`) vía `AccountService.listCanonical`. `ingreso`/`transferir`/`movimientos` se **retiraron del bot** (responden derivando a la app — el ledger lo gestiona el web app).
- **Cambio de cuenta:** `usar cuenta <nombre>` (override de sesión con TTL), `cuenta actual`, `cuenta principal`.

## Clasificación (`InferenceService.classify`)

> El ranking vive en el paquete compartido **`@gastos/expense-ai`** (single source of truth con el web app `gastos-backend`, que clasifica voz/recibos con la **misma** lógica). `InferenceService` acá es un adapter que inyecta Firestore + `learning_log` + LLM. El comportamiento es idéntico al descrito abajo.

### Qué revisas antes de guardar por WhatsApp

Para buscar coincidencias, WhatsApp separa la puntuación de las palabras. El importe y la fecha se extraen antes de preparar esa copia. La biblioteca compartida conserva su orden de búsqueda.

- Con una foto, el concepto escrito se usa para la descripción y la clasificación. El comercio se sigue mostrando como referencia. Si solo hay monto, fecha o forma de pago, se utiliza el concepto del comprobante y se busca también en el comercio.
- «Comida callejera, pague con plin» queda como «Comida callejera». En «Transporte, colectivo, pague con plin» se quita el encabezado repetido cuando el catálogo confirma que «colectivo» pertenece a Transporte. Los detalles adicionales se conservan.
- Las fotos, audios y otros gastos que requieren confirmación muestran cuenta, importe y moneda, concepto, fecha de Lima, categoría, subcategoría, pago, comercio si existe y advertencias. Los gastos de texto que no necesitan revisión mantienen el registro inmediato.
- Si el mismo comentario contiene dos coincidencias de subcategoría, el resumen muestra también la alternativa. En texto se pide confirmación en lugar de guardar automáticamente si hay dos rutas posibles.
- Elige **Cambiar categoría** o escribe «cambiar clasificación». Selecciona por nombre o número, o con los botones para listas de hasta tres opciones. Puedes elegir «Sin subcategoría». La lista llega completa en un mensaje. Solo a partir de 40 opciones se divide, y el aviso indica cuántas faltan. Usa «más», «anterior», «volver» o «cancelar» según corresponda.
- La elección actualiza el borrador, sin renovar sus diez minutos ni crear un movimiento. Revisa el resumen y confirma. Si la categoría cambió o desapareció, el bot pide revisarla antes de guardar.

La prueba de integración usa solo Firestore local con mensajes, visión y voz simulados. Tras compilar, ejecuta `firebase emulators:exec --project demo-gastos-clasificacion --only firestore "node lib/scripts/smoke-classification.js"`.

### Orden de búsqueda

Orden estricto, match por **palabra/frase completa** sobre texto normalizado (sin diacríticos, minúsculas) — no `includes` substring:

1. `suggestions_ideas` de subcategorías → adopta subcategoría dueña + su categoría.
2. Nombre de subcategoría → su categoría.
3. Nombre de categoría → categoría, subcategoría `null`.
4. **Historial del usuario** (`learning_log`): se elige por **similitud de tokens** (overlap coef ≥ 0.5), priorizando correcciones explícitas (`user_correction`) sobre decisiones automáticas — ya no "la primera por recencia".
5. **LLM acotado a tu taxonomía** (solo si 1–4 fallan): **5a** reusa, sin costo, la categoría libre que el LLM ya devolvió en imagen/audio/fallback de texto y la mapea a tus categorías; **5b** si no hay hint o no mapea (camino regex), 1 llamada acotada a Anthropic que devuelve una categoría tuya o nada.
6. Sin match → `categoria: "sin_clasificar"`, `needsClassification: true`.

> **La categoría del LLM ya NO se descarta** (cambio § A.1 opción C). Se usa como **fallback acotado a tu taxonomía** tras el match exacto (1–3) e historial (4): el LLM nunca inventa categorías fuera de las tuyas, solo elige entre ellas o `sin_clasificar`. Costo controlado: en imagen/audio/fallback se reusa la llamada ya hecha; en el camino regex solo se llama si 1–4 fallan.

`matchedLevel` persistido en el expense (auditoría): `suggestion` (1) · `subcategory` (2) · `category` (3) · `history` (4) · `llm` (5) · `default` (6, = sin_clasificar). Pasos 1–3 = match por palabra completa exacto (sin plural/sinónimo/semántica).

### Método de pago (`resolvePaymentMethod`)
1. Token explícito en texto (`yape/plin/efectivo/transferencia/tarjeta` o método del usuario).
2. `explicitHint` (de imagen/Anthropic) que no mapea → `metodoPago: "otro"`, `needsReview: true`.
3. Sin señal → `efectivo` (fallback, sin review).

### Moneda (`resolveCurrency`)
- Override explícito en texto (`dólar/usd/$` → USD; `soles/sol/pen` → PEN).
- Si no, **heredada de la cuenta activa**. Se persiste `currencySource`.

### Fecha (`parseDateFromText` + fallback LLM)
- Regex: `hoy`, `ayer`, `anteayer`, `YYYY-MM-DD`, `DD-MM-YYYY`, `el N de <mes>`.
- Si el regex falla pero hay pista temporal (`hace`, `el lunes pasado`, etc.), **fallback a Anthropic** (`parseRelativeDate`) con la fecha del mensaje como referencia.
- Prioridad: fecha en texto (regex `dateSource: "regex"` / LLM `"llm"`) → fecha del mensaje (`"message"`).

## IA en decisiones (§ G.1)

Además de texto/imagen/audio, Anthropic interviene en:
- **Fecha relativa compleja:** `parseRelativeDate` cuando el regex no resuelve y hay pista temporal.
- **Método de pago ambiguo:** si un hint explícito no mapea, `disambiguatePaymentMethod` lo contrasta contra los métodos conocidos del usuario antes de marcar `otro`/`needsReview`.
- **Monto atípico:** comparación estadística contra la mediana de los últimos gastos del usuario; si supera 10× la mediana (con ≥8 de histórico) se marca `amountFlagged` y se avisa. **No bloquea** (flujo async): registra y marca para revisión vía `pendientes`.

### Voucher (`inferVoucherType`)
- `factura` | `recibo` | `nota_venta` si la descripción lo menciona; default `boleta`.

## Historial de aprendizaje (`learning_log`)

Append-only por usuario. Cada decisión de clasificación se registra; el comando `clasificar` añade una corrección (`user_correction`) que **retroalimenta** futuras clasificaciones (paso 4 de `classify`). Soft delete con `olvidar historial`.

- **Recuperación + scoring:** el paso 4 recupera candidatos por `learning_log.tokens` (Firestore `array-contains-any`, tokens ≥3 chars sin stopwords ES, máx 10) y luego **elige por solape de tokens** (overlap coef = |∩|/min, umbral 0.5), priorizando `user_correction`. Una corrección corta ("taxi") sigue aplicando a descripciones más largas que la contienen.
- **`clasificar <id>` — el ID es _case-sensitive_.** Los IDs de documento Firestore distinguen mayúsculas. Copia/pega el ID exacto que muestra `pendientes` (no lo reescribas a mano). `parseBotCommand` conserva su capitalización; `categoria`/`subcategoria` se normalizan a minúsculas.

## Idempotencia

`finalize` consulta `expenses` por `messageSid` antes de guardar. Si Twilio reintenta el webhook, el gasto no se duplica.

---

## Validación de usuario

- Lookup en `users` por `whatsappPhone` (normalizado a `+51XXXXXXXXX`).
- Si no existe, la función responde con un mensaje pidiendo vincular el número desde la app y termina con `status: "completed"` (sin retry).
- **Plan inactivo:** en cada mensaje se comprueba el plan con la misma regla que usa la API al vincular: `admin`, `pro` o `promocional` con `promoExpiresAt` vigente. Si no se cumple, el bot avisa y termina con `status: "completed"` y `error: "plan inactive"`, sin registrar nada ni usar IA. El número sigue vinculado y vuelve a funcionar al renovar.
- **Usuario sin cuenta canónica:** `resolveActiveAccount` lanza `NoCanonicalAccountError` (el bot no crea cuentas, dueño: web app). `processWhatsAppQueue` lo captura y envía un mensaje guiado ("crea tu cuenta en la app, sección Cuentas" + `WEBAPP_URL` si está seteada) cerrando con `status: "completed"` — **no** reintenta 3× ni cae al genérico de fallo.
- El `phoneNumber` que llega del webhook **no** se guarda en el expense — se guarda `userId`.

---

## Consumo y cuota de IA

Feature multi-repo (contrato completo: `gastos/docs/ai-usage.md`).

- **Tracking:** cada llamada a Anthropic/Whisper del bot registra consumo
  vía `recordUsage()` (`services/usage.service.ts`) — `aiUsageEvents` +
  `aiUsageMonthly/{uid}_{YYYY-MM}` (Admin SDK, best-effort, nunca rompe).
  Por decisión de producto **todo lo del bot es `scope:"user"`** (lo
  inició el usuario al enviar su mensaje). El `uid` se resuelve por
  `whatsappPhone`.
- **Cuota (Fase 2):** `checkQuota()` (`services/quota.service.ts`) +
  `aiQuotaBlocked()` se ejecutan **antes** de los 3 caminos con IA:
  imagen, audio y el fallback LLM de texto. Si el usuario superó su
  cuota mensual, el bot responde con la fecha de reinicio y cierra el
  item `completed` **sin retry**.
- **Límite:** el mismo que calcula la API. Manda lo guardado en el panel
  (`appConfig/aiQuota`: `standardTokens`, `promocionalTokens`,
  `proTokens`) y, si falta, las env `AI_QUOTA_*`. Se suman los tokens
  extra del mes (`aiQuotaAdjust/{uid}_{YYYY-MM}.bonusTokens`). Una
  promoción vencida usa el límite `standard`; `admin` no tiene límite.
- Los **comandos / consultas / regex** (saldo, ayuda, resumen,
  confirmaciones, gasto parseado por regex) **no** pasan por el chequeo
  → siguen funcionando aunque el usuario esté sin cuota.
- `checkQuota` es **best-effort**: si falla la lectura de rol/rollup,
  **no** bloquea (el backend es el guard duro; acá es feedback temprano
  + ahorro de costo). Firestore rules/índices se gestionan en `gastos`.

---

## Cola y reintentos (`whatsapp_queue`)

| Estado       | Cuándo                                                        |
|--------------|---------------------------------------------------------------|
| `pending`    | Recién insertado, o re-encolado tras un fallo (retry)         |
| `processing` | La función tomó el doc                                        |
| `completed`  | Procesado OK, o terminado intencionalmente (sin contenido)    |
| `failed`     | 3 intentos fallidos. Se notifica al usuario por WhatsApp      |

Reintentos: máximo **3**. El `catch` incrementa `retryCount` y deja el doc en `pending`. Como `onDocumentCreated` solo dispara en la *creación*, quien efectivamente reprocesa es **`reprocessPendingQueue`** (scheduler, cada 2 min): toma los `pending` con `retryCount ≤ 3` que no son recién creados (respeta la ventana del `onCreate`), hace un *claim* transaccional `pending → processing` (evita doble toma) y reinvoca el mismo `handleQueueDoc`. También recupera `processing` huérfano (> 10 min, función crasheada a mitad) volviéndolo a `pending`, y emite `whatsapp_queue_stuck` si un `pending` supera `retryCount > 3`. Sin este scheduler un fallo transitorio se perdía en silencio (el doc quedaba `pending` para siempre, sin alerta).

Resiliencia IA: las llamadas a Anthropic/OpenAI usan `withRetry` (backoff exponencial + jitter ante 429/408/5xx/errores de red, `src/utils/retry.ts`). Si el error persiste tras los reintentos se **propaga** (no se traga como "no pude procesar"): el pipeline deja el doc `pending` y el scheduler lo reintenta. Un error definitivo (4xx ≠ 429/408, JSON inválido) no se reintenta y sigue el camino de error normal.

Dedupe sin carrera: `twilioWebhook` encola con **ID determinístico = `MessageSid`** (`.doc(sid).create()`). Un reintento de Twilio con el mismo `MessageSid` falla con `ALREADY_EXISTS` y se ignora (200) — no se encola un 2º doc ni se dispara un 2º pipeline. La consulta `findByMessageSid` en `finalize` queda como defensa en profundidad (cubre el caso raro sin `MessageSid`, que cae a `.add()`).

---

## Onboarding (primer contacto)

La primera vez que un usuario registrado escribe tras vincular su WhatsApp, el bot envía automáticamente la bienvenida (`buildOnboarding`) antes de procesar el mensaje. Detalles:

- **Idempotente:** `OnboardingService.tryClaimFirstContact` crea un marcador en `users/{uid}/sessions/onboarding`; un reintento de Twilio o un duplicado en la cola **no** vuelve a saludar.
- **Guard anti-spam:** si el usuario ya tiene entradas en `learning_log` (usuario previo a esta feature) se reclama el marcador en silencio y **no** se saluda.
- **No pierde el primer mensaje:** si el primer mensaje era solo un saludo/`ayuda`/vacío, la bienvenida ya respondió y se cierra. Si traía un gasto o comando real, se procesa normalmente después de saludar.

## Comandos disponibles

### `inicio`
Bienvenida (`buildOnboarding`, fuente única `src/config/help.ts`), personalizada con `user.name`. Mismo contenido que el onboarding automático (sin la línea de "número vinculado").

### `resumen`
Total + breakdown por categoría:
```
📊 Resumen de Gastos

💰 Total: S/ 305.00
📝 Cantidad: 8 gastos

Por categoría:
  • Comida: S/ 125.00
  • Transporte: S/ 80.00
  • ...
```

> **Nota técnica:** `getExpenseSummary` acepta un parámetro `month` que actualmente no funciona (compara string `YYYY-MM-DD` contra `Timestamp`). Ver `docs/ARCHITECTURE.md` → "Trampas conocidas".

### `ayuda` / `ayuda <tema>`
Sistema de ayuda en dos niveles (fuente única `src/config/help.ts`, escalable: agregar un flujo = editar `HELP_TOPICS`):

- `ayuda` → menú compacto que lista todas las áreas con su pista y el comando para el detalle.
- `ayuda <tema>` → detalle con ejemplos. Temas: `gastos`, `cuentas`, `saldo`, `pendientes`, `historial` (cada uno con aliases, p. ej. `ayuda foto` → gastos, `ayuda dinero` → saldo).

Cada mensaje cabe en un solo WhatsApp (~1600 chars, verificado por tests).

### Consultas (el bot responde, no solo registra)
`MessageParser.parseQueryCommand` (corre antes de `isCommandMessage` y del parseo de gasto) → `handleQueryCommand`. Solo-lectura.

| Frase del usuario | Acción |
|-------------------|--------|
| `cuánto gasté hoy` / `cuánto llevo este mes` | Total + top 5 categorías del periodo |
| `cuánto gasté en comida [periodo]` | Total de esa categoría en el periodo (mapea nombre→id vía `categoryIdForTerm`) |
| `resumen mayo` / `resumen mes pasado` | Igual que arriba con periodo explícito (`resumen` pelado = histórico legacy) |
| `gastos de hoy` / `qué gasté esta semana` | Lista de gastos individuales del periodo (máx 15) |
| `mis categorías` | Categorías + subcategorías del usuario |
| `mis cuentas` | Cuentas canónicas (marca *principal* / *activa*) |
| `mis métodos de pago` | Defaults + métodos propios |

Periodos (`MessageParser.resolveQueryPeriod`, lógica pura testeada): `hoy`, `ayer`, `esta semana` (lun–lun), `este mes`, `mes pasado`, nombre de mes (`mayo` → ese mes; si es futuro, año anterior). Sin periodo reconocible → mes en curso. Backed by `ExpenseService.getSummaryBetween` / `getExpensesBetween` (query por `fecha` en rango `[start, end)`).

> **Zona horaria:** los límites de día/mes se calculan en **hora Perú** (`TZ=America/Lima`, ver `.env` + `src/utils/timezone.ts`). Cloud Run corre en UTC; sin esto, consultar después de las 19:00 (Perú) devolvía el día siguiente y excluía los gastos del día peruano. `fecha` se guarda como `Timestamp` absoluto (correcto); solo el cálculo de la ventana dependía de la TZ.

### Cuentas y wallet
| Comando | Acción |
|---------|--------|
| `saldo` / `mi saldo` | Saldo de la cuenta activa (lectura canónica) |
| `saldos` / `saldo de cuentas` | Saldo de todas las cuentas (lectura canónica) |
| `movimientos` | Deriva a la app + sugiere `gastos de hoy` / `resumen` |
| `ingreso <monto> <desc>` | Deriva a la app (ingresos = web app) |
| `transferir <monto> a <cuenta>` | Deriva a la app (transferencias = web app) |
| `usar cuenta <nombre>` | Cambia la cuenta activa de la sesión |
| `cuenta actual` / `cuenta principal` | Consulta / vuelve a la principal |

### Clasificación y aprendizaje
| Comando | Acción |
|---------|--------|
| `pendientes` | Lista gastos `sin_clasificar` o por revisar |
| `clasificar <id> <cat> [subcat]` | Reclasifica un gasto y lo aprende |
| `mi historial` / `aprendizajes` | Decisiones recientes |
| `olvidar historial` | Pide confirmación (acción destructiva) |
| `olvidar historial confirmar` | Ejecuta el soft delete del historial |

`olvidar historial confirmar` hace **soft delete paginado** (BulkWriter, auto-batch ≤500 — un `batch()` único reventaba con >500 entradas). El **hard delete** lo hace el job `purgeDeletedLearningLog` (`onSchedule` diario): borra vía `collectionGroup("learning_log")` las entradas con `deletedAt` más viejo que `LEARNING_LOG_PURGE_DAYS` (default 30 días), con tope por corrida (drena en las siguientes). Sin esto el `learning_log` crecía sin cota.

### Editar el último gasto + estado de conversación
Acciones que mutan/destruyen requieren confirmación. Se modela con un **estado de conversación corto**: `PendingActionService` guarda un `PendingAction` en `users/{uid}/sessions/pending_action` (TTL 10 min).

Orden en `processTextMessage` (crítico): la **confirmación se evalúa primero**, antes de cuenta/bot/ayuda/consulta/gasto.
- `parseConfirmation` → `yes` ejecuta la acción y limpia; `no` cancela; mensaje **no relacionado** → se abandona la pendiente y se procesa normal (no atrapar al usuario).
- `parseEditCommand` (sin IDs): `borrar último` / `eliminar el último` / `deshacer`; `corregir monto <n>` / `"no, eran <n>"` / `"el último era <n>"`.

| Comando | Acción |
|---------|--------|
| `borrar último` / `deshacer` | Deja pendiente → al confirmar, `ExpenseService.deleteExpense` |
| `corregir monto <n>` | Deja pendiente → al confirmar, `ExpenseService.updateAmount` |
| `sí` / `no` | Resuelve la confirmación pendiente |

`getLastExpense` (por `createdAt` desc) evita que el usuario copie un ID. No toca saldo/ledger (consistente con el desacople "Opción A").

---

## Observabilidad

Dos superficies de alerta (la policy las cubre con `combiner: OR`):

- `onWhatsAppQueueFailed` (`onDocumentUpdated` sobre `whatsapp_queue`): capta cualquier transición a `status: "failed"` y emite `whatsapp_queue_failed`. Guard con early-return → costo ~nulo en los updates normales (`pending`/`processing`/`completed`).
- `reprocessPendingQueue` (scheduler): emite `whatsapp_queue_stuck` cuando un doc `pending` con `retryCount > 3` no progresa (el `failed` clásico puede no alcanzarse).

```
resource.type="cloud_run_revision"
jsonPayload.event="whatsapp_queue_failed"
severity=ERROR
```
```
resource.type="cloud_run_revision"
jsonPayload.event="whatsapp_queue_stuck"
severity=ERROR
```

La **alert policy** está versionada en [`ops/alert-policy.json`](../ops/alert-policy.json); el deploy de funciones **no** la crea. Aplicarla una vez con el runbook [`ops/README.md`](../ops/README.md) (`gcloud` + canal de notificación). El deep-link de los mensajes al web app se controla con `WEBAPP_URL` en `.env` (apunta a `/cuentas`).

---

## Configuración de runtime y límites

`setGlobalOptions` (en `index.ts`) fija config explícita en vez de defaults sin gestionar: `region: us-central1` (la **misma** implícita actual → no recrea funciones ni cambia la URL del webhook), `memory: 512MiB`, `timeoutSeconds: 120`, `maxInstances: 20` (acota el fan-out de los caminos con IA para no reventar el TPM de Anthropic/OpenAI). `concurrency` se deja en default (HTTP 80, event-trigger forzado a 1). Overrides por función: `twilioWebhook` sube a `maxInstances: 50` y baja memoria/timeout (ingesta liviana, no estrangular); `reprocessPendingQueue` y `purgeDeletedLearningLog` usan `timeoutSeconds: 300`.

**Caché in-instance de taxonomía** (`src/utils/ttl-cache.ts`): `getCategories`/`getPaymentMethods` se cacheaban por usuario con TTL 60 s para no releer la subcolección en cada mensaje. ⚠️ **Consistencia eventual:** un alta de categoría/método en la app web tarda **hasta 60 s** en verse por WhatsApp; no asumir lectura fresca por mensaje. No se cachea `[]` (distingue "sin datos" de fallo de lectura).

Clientes SDK (Twilio/Anthropic/OpenAI) son **singletons lazy por instancia** (reuso de pool TLS); antes se instanciaba uno nuevo en cada `new XService()`, varias veces por mensaje.

## CI

`.github/workflows/ci.yml` en cada push/PR a `main`:
- **`test`** (gate obligatorio): `npm ci` → lint → build → `npm test` (Node 22).
- **`smoke`**: Java 21 + `.secret.local` dummy → `npm run smoke` (end-to-end en emulador). Más confiable en CI que local (VM efímera, sin el cuelgue del puerto 8080).

---

## Persistencia

Esquema completo en [`../README.md`](../README.md#modelo-de-datos-firestore). Resumen:

- `users/{uid}` — usuario, con subcolecciones `categories` y `payment_methods`.
- `whatsapp_queue/{queueId}` — inbox de mensajes entrantes.
- `expenses/{expenseId}` — gastos vinculados por `userId` (no por `phoneNumber`).

Campos en español: `monto`, `categoria`, `descripcion`, `fecha`, `metodoPago`, `moneda`, `subcategoria`, `recurrente`, `reimbursementStatus`, `voucherType`.

---

## Mensajería (Twilio)

### Confirmación de gasto (texto)
```
✅ *Gasto registrado exitosamente!*

💰 Monto: 50.00
📝 Descripción: almuerzo
🏷️ Categoría: comida
💳 Método: efectivo
📂 Subcategoría: restaurantes

Escribe "resumen" para ver tus gastos.
```

### Confirmación de gasto (imagen)
```
✅ *Gasto registrado por imagen!*

💰 Monto: PEN 45.50
📝 Descripción: Pizza personal
🏷️ Categoría: comida
💳 Método: tarjeta
📂 Subcategoría: restaurantes
🏪 Comercio: Pizza Hut
```

### Confirmación de gasto (audio)
```
✅ *Gasto registrado por audio!*

💰 Monto: PEN 25.00
📝 Descripción: almuerzo
🏷️ Categoría: comida
💳 Método: efectivo
```

### Errores comunes enviados al usuario
- Usuario no registrado.
- Formato de gasto no reconocido (con ejemplos).
- Imagen no soportada o sin información extraíble.
- Audio no soportado o sin transcripción.
- Error después de 3 reintentos.

---

## Performance

| Operación               | Latencia objetivo |
|-------------------------|-------------------|
| Texto (regex)           | < 1 s             |
| Texto (Anthropic fallback) | 2 – 4 s        |
| Imagen (Vision)         | 5 – 8 s           |
| Audio (Whisper + parse) | 6 – 10 s          |
| Cold start              | 3 – 5 s           |
| Lecturas Firestore por mensaje | 1 user + 1..N categorías + 0..1 payment_methods |

Optimizaciones pendientes en el roadmap (ver `ARCHITECTURE.md`):
- Cache por invocación de categorías/payment_methods.
- Migración a Functions v2 para mejor cold start.

---

## Seguridad

- Sanitización de input (`MessageParser.sanitizeInput`: strip `<script>`, `<`, `>`; trim a 500 chars).
- Normalización de teléfono antes de match.
- Las `firestore.rules` (gestionadas por el web app `gastos`) bloquean `whatsapp_queue`; el bot usa Admin SDK (salta reglas).
- Las credenciales son secrets v2 (`defineSecret`), expuestas como `process.env.<NAME>` en runtime; no hay claves en código.

---

## Capacidades fuera del MVP (referencia, no implementadas)

- Múltiples usuarios por hogar / familia.
- Presupuestos y alertas.
- Dashboard web con auth.
- Export CSV/Excel.
- ML para predicción de gastos.

---

**Última actualización:** 2026-05-16
