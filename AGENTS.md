# AGENTS.md

Reglas para agentes de código (Codex, Claude Code u otros) en las Functions de Gastos
(bot de WhatsApp). Las convenciones técnicas están en `CLAUDE.md`. Léelo antes de
cambiar código.

## Despliegues: solo desde commits

1. **Nada llega a producción sin un commit pusheado.** Antes de publicar, el cambio
   está en una rama con PR y `git status` está limpio, salvo archivos locales ignorados.
   El CI (`ci.yml`) corre build, lint, pruebas y emulador en cada PR.
2. **Cada despliegue referencia su SHA.** En la tarjeta de Foundry vincula el commit o
   el PR con `link_repo` y escribe en el avance el SHA y las revisiones publicadas.
3. **Publica solo lo que cambió:** `firebase deploy --only functions:<nombre>` desde un
   checkout limpio del SHA. No dejes carpetas temporales de despliegue dentro del repositorio.
   En Windows, haz el checkout con `core.autocrlf=false`: con CRLF el lint del predeploy falla.
   La configuración pública se carga desde `.env.expense-app-gepres`. No copies .env de otro
   checkout. El identificador `META_PHONE_NUMBER_ID` se vincula mediante Secret Manager
   a `metaWebhook`, `processWhatsAppQueue` y `reprocessPendingQueue`. Directrices y
   migración en `docs/WHATSAPP_META.md`. Nunca lo incluyas en un archivo .env.
4. **Secretos** en Secret Manager (`defineSecret`). Lo que no es secreto va en `.env.example`
   documentado.
5. **Biblioteca de IA:** `@gastos/expense-ai` se instala desde `vendor/*.tgz`. Al cambiarla,
   ejecuta `npm run verify:consumers` en `gastos-expense-ai` y commitea en los dos
   consumidores el mismo tarball y su lockfile.
6. **Servicios externos** (Meta, Twilio, Cloud Scheduler): no se apagan ni se cambian sin una
   decisión registrada y aceptada por una persona.

## Tablero (Foundry · tablero GIYC)

- Un cambio, una tarjeta. El trabajo que queda fuera del alcance de una tarjeta va en una
  tarjeta nueva, no en los comentarios de otra.
- Las decisiones (atrasos, proveedores, modelos, apagar un servicio) se registran con
  `record_decision`. Las que afectan a producción esperan a que una persona las acepte.
- `done` lo decide una persona.
