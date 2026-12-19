# Producción de Gastos · 16 de diciembre de 2026

La API y los procesadores utilizan `WHATSAPP_PROVIDER=meta`. El manejador anterior se conserva inactivo. Las instrucciones de prueba con dos canales que aparecen más abajo corresponden a la transición del 15 de diciembre.

Los modelos se administran desde Consumo IA. Los dos procesadores y la API usan el catálogo de `@gastos/expense-ai` 0.5.1. Para comprobar ambos paquetes localmente ejecuta `npm run verify:consumers` en la biblioteca.

El mensaje de alta admite el saludo preparado o el comando anterior. Solo queda la huella del código en la cola. Al desconectar desde la web, la API puede encolar una despedida dentro de las 24 horas del último contacto. Se omite si el número vuelve a vincularse, si la cuenta se elimina o si vence la ventana de atención. Una respuesta aceptada por Meta no acredita que el mensaje se entregó.

## Configuración desde Git · GIYC-16

Firebase carga `.env.expense-app-gepres` al preparar el despliegue para este proyecto. Contiene el proveedor Meta, las dos URL y la zona horaria. Para un checkout limpio no se necesita copiar la configuración local.

- Mantén `META_PHONE_NUMBER_ID` en Secret Manager. El receptor y ambos procesadores lo necesitan. El token de envío solo se vincula a los procesadores. No registres el valor en Git ni en los logs.
- Antes del primer despliegue, confirma que el secreto está habilitado. Retira la clave de los archivos .env anteriores para evitar que Firebase reciba simultáneamente un parámetro normal y uno secreto. Los modelos se administran en Consumo IA.
- Publica solo las tres funciones afectadas desde el commit aprobado. Comprueba el proveedor, las referencias de los secretos y las revisiones, sin imprimir valores. El cambio no se activa por integrar el PR.
- Para el emulador usa un proyecto demo, `.env.local` con el proveedor de pruebas y `BACKEND_BASE_URL=` vacío. Los valores ficticios de prueba van en `.secret.local`. El smoke de CI selecciona Twilio local y no necesita acceso a Meta.

## Historial de la migración

# Bot de Gastos con WhatsApp Cloud API

## WhatsApp de Gepres Design en la web principal

El 15 de diciembre de 2026 se habilitó una línea dedicada a Cloud API. Meta confirmó la suscripción de la cuenta comercial y el receptor operativo `metaWebhook` en lugar del receptor de diagnóstico. El campo `messages` quedó suscrito en v27.0. Se verificó una conversación real con la vinculación del número personal, una respuesta de ayuda y un único gasto con el débito aplicado. La publicación de la app en Meta se revisa por separado. La tarjeta GIYC-10 de Foundry recoge el avance y la evidencia.

- [La web principal](https://expense-app-gepres.web.app/configuracion?tab=whatsapp) ya usa la línea propia de WhatsApp. En Firebase Hosting se publicó la versión `0c4f127ba29f9ed3` el 15 de diciembre de 2026. La versión anterior era `44ec6fe370c99c53`. La web comparte las vinculaciones de Meta y los gastos del canal temporal. La caducidad del acceso de ese canal el 22 de diciembre no afecta al dominio principal. Las cuentas que solo usaron Twilio deben confirmar su teléfono con Meta.
- En Vercel, configura `WHATSAPP_PROVIDER=both` para la transición. Las rutas `/api/whatsapp/meta/link` y `/api/whatsapp/meta/unlink` son exclusivas de Meta. Los clientes anteriores conservan sus rutas de Twilio. El adaptador `api/index.ts` usa `WHATSAPP_PILOT_ORIGIN` y `WHATSAPP_PILOT_EXPIRES` para autorizar el origen exacto de este piloto hasta el instante indicado en ISO 8601 UTC.
- En las funciones, usa `WHATSAPP_PROVIDER=both` y el identificador de la línea de producción. Los dos trabajadores de la cola necesitan los secretos de ambos proveedores. Solo la entrada de Meta necesita el secreto de la app y el verificador. Conserva los valores de producción en Secret Manager, separados de los datos de emuladores.
- La primera validación debe usar el comando de ayuda. Un gasto de prueba afecta al saldo real. Confirma que el usuario ha elegido una cuenta de prueba antes de registrar un movimiento.

La configuración pública de la web está en `.env.production` del frontend. Para preservar el respaldo, la API y las funciones mantienen `WHATSAPP_PROVIDER=both`. Los despliegues se prepararon con paquetes aislados. Revisa las variables anteriores al volver a desplegar desde Git. Para una prueba independiente, usa la [línea de prueba de Meta](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started/) y emuladores.

## Receptor de diagnóstico de Gepres Design

El 14 de diciembre de 2026 se comprobó la conexión de Meta a Firebase con el evento de ejemplo de `messages` v27.0. El panel confirmó la URL y el verificador. Firebase registró la recepción de la muestra con firma válida. La prueba no cubre el alta del teléfono comercial, la conversación real ni la actualización del saldo.

| Función | Uso |
| --- | --- |
| `metaWebhookTest` en `gastos-meta-check` | Diagnóstico HTTPS de la firma y del desafío. No escribe en Firestore ni responde por WhatsApp. Usa exclusivamente `META_VERIFY_TOKEN` y `META_APP_SECRET`. |
| `metaWebhook` en `default` | Receptor operativo. Envía mensajes vinculados a la cola de Gastos. Los trabajadores necesitan un token válido de la línea de negocio. |

El receptor de prueba se publica por separado y se limita a una instancia. Para volver a crear el paquete en una carpeta temporal, ejecuta `node ops/package-meta-test.mjs` en la raíz de funciones. En esa carpeta instala las dependencias con `npm install --prefix receiver --ignore-scripts`. Si se autoriza una nueva publicación de diagnóstico usa `firebase deploy --project expense-app-gepres --only functions:gastos-meta-check:metaWebhookTest` desde esa misma carpeta. No copies archivos de entorno al paquete.

Para conectar otro entorno cambia la URL en **Gepres Design → Conectar en WhatsApp → Webhooks → Manual setup** al receptor operativo y vuelve a probar el campo `messages`. Mientras la devolución de llamada apunte al diagnóstico, los eventos firmados se aceptan y descartan. Verifica la suscripción de la cuenta de negocio y la línea con una conversación controlada antes de retirar Twilio. [Meta exige configurar los webhooks de WhatsApp desde el panel](https://developers.facebook.com/docs/graph-api/reference/app/subscriptions/).

## 1. Preparar un entorno de prueba

La web, la API y las funciones deben apuntar al mismo proyecto Firebase de prueba. Comprueba el proyecto seleccionado antes de desplegar. Una línea de prueba de Meta conectada a Firestore productivo puede crear gastos reales.

| Componente | Variable | Valor |
| --- | --- | --- |
| Funciones | `WHATSAPP_PROVIDER` | `meta` para Cloud API, `both` si aún hay tráfico por Twilio |
| Funciones | `META_PHONE_NUMBER_ID` | ID numérico del teléfono en Meta. Es distinto del número visible y del ID de la cuenta empresarial |
| Funciones | `BACKEND_BASE_URL` | URL de la API con su prefijo `/api` para actualizar saldos |
| API de Gastos | `WHATSAPP_PROVIDER` | `both` para la prueba paralela y `meta` al completar la migración |
| Web de Gastos | `VITE_WHATSAPP_BOT_NUMBER` | Número público de la línea del bot, con prefijo internacional, por ejemplo `+15550100001` |
| Web de Gastos | `VITE_API_BASE_URL` | URL de la misma API con su prefijo `/api` |

En las funciones, guarda las variables públicas en el archivo local `.env` que Git ignora. La web necesita recompilarse después de cambiar sus variables.

Para comprobar la interfaz sin cambiar la configuración habitual, en el repositorio web se puede colocar solo el número público en `.env.whatsapp.local` y ejecutar `npm run dev -- --mode whatsapp`. El perfil no se carga al ejecutar el servidor de desarrollo habitual ni al compilar en modo de producción. Si el backend sigue en Twilio, la API rechazará la vinculación de Meta. Un número visible en la web no demuestra que la línea esté registrada en Cloud API.

### Prueba local sin afectar los datos de producción

Usa el mismo ID de proyecto en los tres repositorios y arranca primero los emuladores. No mezcles la línea de prueba con datos reales. El perfil de prueba no necesita credenciales de Twilio.

1. En funciones usa `.env.local` con `WHATSAPP_PROVIDER=meta`, el ID de prueba en `META_PHONE_NUMBER_ID` y `BACKEND_BASE_URL=` vacío para omitir el proyector externo. Pon los secretos locales en `.secret.local`. En PowerShell ejecuta `$env:WHATSAPP_PROVIDER = 'both'`, `npm run build` y `firebase emulators:start --only firestore,auth,functions`.
2. En la API crea `.env.test.local` con `WHATSAPP_PROVIDER=meta`, `PORT=3301`, `FIRESTORE_EMULATOR_HOST=127.0.0.1:8080`, `FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099` y `FIREBASE_STORAGE_EMULATOR_HOST=127.0.0.1:9199`, cada variable en su línea. Arranca con `node --env-file=.env.test.local ./node_modules/@nestjs/cli/bin/nest.js start`.
3. En la web define `VITE_WHATSAPP_BOT_NUMBER` con la línea de prueba y `VITE_API_BASE_URL=http://127.0.0.1:3301/api` en `.env.whatsapp-test.local`. Ejecuta `npm run dev -- --mode whatsapp-test`. Este modo apunta a Auth, Firestore y Storage locales. Storage requiere su propio emulador para probar archivos desde la web.

Las llamadas de salida a Meta o a servicios de IA pueden ser reales si les das credenciales. Para verificar el flujo sin enviar mensajes, simula esas llamadas. Con el proveedor `meta`, la cola deja intactas las entradas antiguas de Twilio. Drena los pendientes antes de retirar ese canal en producción.

### Secretos de Firebase Functions

Desde el repositorio de funciones, indica los valores en los diálogos privados de Firebase CLI. Usa un valor aleatorio propio para `META_VERIFY_TOKEN`, el secreto de la aplicación de Meta para `META_APP_SECRET` y el token con acceso a la línea para `META_ACCESS_TOKEN`. No compartas los valores en el chat ni los añadas a variables `VITE_*`.

```powershell
firebase functions:secrets:set META_VERIFY_TOKEN
firebase functions:secrets:set META_APP_SECRET
firebase functions:secrets:set META_ACCESS_TOKEN
```

Para producción configura un token de usuario del sistema con acceso al activo y permiso `whatsapp_business_messaging`. El token temporal del panel sirve para probar. Revisa también los secretos que ya usa el bot, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` y `CRON_SECRET`. Este último debe coincidir con el del backend que aplica los movimientos de saldo. Al rotar secretos vuelve a desplegar las funciones afectadas.

## 2. Publicar y conectar el webhook

1. Verifica que los documentos de `whatsapp_meta_links`, `whatsapp_link_requests` y `whatsapp_queue` sean privados para el cliente en las reglas de Firestore. Las reglas del proyecto ya deniegan estas rutas. La web lee únicamente el estado que figura en su perfil.
2. Usa el mismo proveedor en la sesión de PowerShell y en el `.env` de funciones. El valor de la sesión permite a Firebase detectar qué secretos debe asociar a cada función durante la publicación. Conserva este ajuste en futuros despliegues.
3. Publica el receptor y las funciones de la cola de forma coordinada. Si Twilio está operativo, usa `both` en las funciones mientras haya tráfico o tareas pendientes y conserva sus secretos. La API de Gastos admite ambos canales durante el piloto. El modo `meta` desactiva los webhooks antiguos de Twilio.

```powershell
$env:WHATSAPP_PROVIDER = 'meta'
firebase deploy --project expense-app-gepres --only "functions:metaWebhook,functions:processWhatsAppQueue,functions:reprocessPendingQueue,functions:onWhatsAppQueueFailed"
```

4. En Meta, configura como callback la URL HTTPS de `metaWebhook` que devolvió Firebase. Introduce el mismo token de verificación y suscribe el campo [messages](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages) de la cuenta de WhatsApp Business. Confirma que la app está suscrita a la cuenta que contiene la línea.
5. Publica la API y la web con la configuración de la tabla. Usar la app móvil por sí sola no habilita este webhook.

El receptor valida el desafío GET y la firma HMAC del cuerpo original en POST. Solo acepta el ID de línea configurado. Ignora estados de entrega, historial y ecos. Sin vínculo activo solo permite los comandos públicos descritos a continuación y el flujo de confirmación con código. Cada mensaje tiene una clave de cola derivada de su ID de Meta. Un reintento del lote puede completar los documentos faltantes sin sobrescribir los ya creados.

### Bienvenida para números sin vincular

- Al recibir `hola`, `inicio`, `menú` o `ayuda`, el bot presenta Gastos y ofrece **Vincular WhatsApp** y **Conocer PRO**. La desvinculación por sí sola nunca dispara esta invitación.
- `conectar` muestra el acceso a **Configuración → WhatsApp Bot**. La persona inicia sesión en la web y envía el mensaje preparado desde el número solicitado. El botón del chat no vincula la cuenta por sí solo.
- `PRO` muestra el registro y la ruta **Configuración → Perfil → Solicitar cuenta PRO**. La solicitud pasa a revisión desde la web. El chat no consulta la suscripción previa ni envía solicitudes de alta.
- Cada entrada pública requiere una hora de Meta con menos de 15 minutos de antigüedad. Antes de responder, el procesador comprueba de nuevo la vigencia y que el número siga sin vincularse. Descarta imágenes, audios, importes y consultas privadas de teléfonos sin vínculo antes de crear la tarea.
- La cola de bienvenida usa la huella del ID del mensaje para evitar duplicados. Guarda el tema y el teléfono de destino temporal, omite el texto original y elimina el teléfono al completar, descartar o agotar los reintentos.
- Para probarlo en local, compila con `npm run build` y ejecuta `node ops/check-gepres-flow.cjs` con `FIRESTORE_EMULATOR_HOST` apuntando a un emulador de Firestore en 127.0.0.1. El guion usa un proyecto demo y simula los envíos a Meta.

## 3. Comprobar el flujo de principio a fin

**Alcance de la prueba.** Si el panel de Meta indica que solo entrega eventos de prueba en modo de desarrollo, valida el receptor con los eventos de prueba de la app. Una respuesta HTTP 200 de un evento de ejemplo no demuestra que funcione un chat real. Para el recorrido con un teléfono, comprueba antes que Meta esté entregando mensajes de esa línea a la aplicación y que su ID coincida con el configurado. Revisa los requisitos de publicación antes de activar el tráfico real.

1. Entra en Gastos con una cuenta PRO, administradora o en prueba vigente. Crea una cuenta de dinero de prueba si aún no tienes una.
2. En **Configuración → WhatsApp**, indica el número personal autorizado para las pruebas, pulsa **Vincular WhatsApp** y luego **Enviar código por WhatsApp**. Envía el texto preparado desde ese mismo número. El código caduca a los diez minutos. Solicitar otro invalida el anterior. Los vínculos anteriores de Twilio quedan separados y requieren confirmación para Meta.
3. Espera la confirmación en el chat y en la web. Prueba `ayuda`, `50 almuerzo`, `resumen` y `saldo`. Comprueba en Gastos que se creó un solo gasto, en la cuenta correcta, y que el saldo se actualizó una sola vez. Revisa `balanceApplied` y la ejecución de `/expenses/cron/balance-run` si el gasto aparece con el saldo anterior.
4. Prueba con una foto de un recibo ficticio y un audio corto. Los [adjuntos de Meta](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/media/) se solicitan por ID y se descargan con autenticación. Los servicios de reconocimiento y transcripción de Gastos necesitan sus propias credenciales.
5. Desvincula el teléfono de prueba y comprueba que `saldo` y los gastos ya no generan tareas. Envía `hola` y prueba ambos botones de la bienvenida. Tras vincular de nuevo, `inicio` debe mostrar el menú de usuario.

La cola asocia cada entrada de Meta al usuario validado, incluidos los intentos con código vigente. La API revoca la vinculación y retira los mensajes asociados al usuario al eliminar su cuenta. Desvincular por separado conserva el historial de gastos. Las solicitudes consumidas se eliminan. Para retirar también solicitudes abandonadas se puede aplicar una política TTL a `whatsapp_link_requests.expiresAt`. La vigencia se comprueba al confirmar aunque no exista esa política.

## Diagnóstico

- **503 al verificar**. Comprueba `WHATSAPP_PROVIDER`, `META_PHONE_NUMBER_ID` y el entorno usado al desplegar.
- **403 al verificar o recibir**. Comprueba el token de verificación de GET, el secreto de aplicación de POST y la conservación del cuerpo original.
- **200 sin respuesta**. Comprueba la suscripción, el ID de línea, el número personal vinculado y el estado de `whatsapp_queue`. Un evento que solo actualiza el estado de entrega no inicia una conversación.
- **Gasto registrado sin respuesta**. Revisa el token y los registros de envío antes de repetir el mensaje. Un fallo de la respuesta no vuelve a ejecutar el gasto.
- **Volver a Twilio**. Conserva los vínculos y secretos anteriores, termina de procesar los pendientes, vuelve a `twilio` en la API y las funciones y deja vacío `VITE_WHATSAPP_BOT_NUMBER`. Vuelve a publicar los tres componentes y comprueba que Twilio apunta a `twilioWebhook`.
