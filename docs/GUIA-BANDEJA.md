# Guía de la bandeja para el agente

Para el agente que atiende la comunidad con `skool-cli` (versión 2.4.2 o posterior). Qué llamar, qué devuelve y qué hacer con cada error.

**Regla de oro.** Leer se puede siempre. Publicar, solo el texto exacto que Mario aprobó, y una sola vez. Si algo falla, se informa con su código: nunca se inventa contenido ni se da por vacía una bandeja que no se pudo leer.

**Cómo trabaja Mario (decidido el 12 de diciembre de 2026).** El agente le presenta cada propuesta por Telegram. Mario la aprueba, la modifica o la deniega, y el agente publica. Sin respuesta de Mario no se publica nada.

## 1. Qué llamar

| Para | Comando | Herramienta MCP |
|------|---------|-----------------|
| Ver qué hay nuevo | `skool inbox -g GRUPO --json` | `skool_inbox` |
| Ver lo pendiente sin tocar Skool | `skool inbox -g GRUPO --json --no-fetch` | `skool_inbox` con `fetch: false` |
| Leer una conversación entera | `skool thread ENLACE -g GRUPO --json` | `skool_thread` |
| Ver qué se enviaría, sin enviar | `skool reply --item ID --text "..." --dry-run --json` | `skool_reply_preview` |
| Publicar lo aprobado | `skool reply --item ID --text "..." --confirm HUELLA --json` | `skool_reply` |
| Marcar como atendido | `skool inbox-done ID [ID...] -g GRUPO --json` | `skool_inbox_done` |
| Comprobar que todo se lee | `skool inbox-doctor -g GRUPO` | (solo por comando) |

`inbox`, `thread`, `inbox-done`, `inbox-doctor` y la vista previa **nunca escriben en Skool**. Solo `reply` sin `--dry-run` escribe, y escribe un único comentario por llamada.

## 2. El ciclo

1. Llama a `inbox` cada 15 a 30 minutos. No más seguido.
2. Mira `status` (sección 4). Si es `failed`, `locked` o `state_error`, informa a Mario con `error.code` y para.
3. Por cada elemento de `items`, redacta un borrador usando su `context`. Si necesitas más contexto, lee la conversación con `thread`.
4. Pide la vista previa (`--dry-run`) y envía la propuesta a Mario: el texto tal cual sale en `request.body.metadata.content`, a quién responde y el enlace `target.url`. Una propuesta por elemento.
5. Según lo que responda Mario:
   - **Aprueba**: llama a `reply` con el mismo texto y la `confirm` de esa vista previa. Si `sent` es `true`, confírmale con `comment.url`. El elemento queda marcado como atendido solo.
   - **Modifica**: el texto que Mario devuelve es el aprobado. Pide una vista previa nueva con ese texto, sin cambiarle nada, y publícalo con la `confirm` nueva. No hace falta volver a preguntarle. Si tú necesitas tocar algo de su texto, eso es una propuesta nueva y vuelve a pasar por él.
   - **Deniega**: no publiques. Marca el elemento con `inbox-done`.
   - **No responde**: no publiques. El elemento sigue esperando; no insistas más de una vez.
   - Si `reply` devuelve `confirm_mismatch`, lo que se iba a enviar ya no es lo que Mario vio: no se publicó nada. Previsualiza de nuevo y vuelve a presentárselo.
   - Si devuelve cualquier otro error, díselo con el código (sección 4). No lo intentes por otra vía.
6. Lo que no marques sigue saliendo en la próxima llamada. No se entrega dos veces como nuevo (`counts.new` cuenta solo lo que apareció en esta pasada) y no se pierde si el proceso se reinicia.

Los mensajes privados llegan en la bandeja (`type: "dm"`) pero no se contestan con `reply`: los contesta Mario.

## 3. Qué devuelve `inbox`

Ejemplo con personas inventadas:

```jsonc
{
  "schemaVersion": 1,
  "group": "mi-grupo",
  "groupName": "Mi Grupo",
  "generatedAt": "2026-12-14T15:15:00.000Z",
  "status": "ok",                    // ok | degraded | failed | locked | state_error | not_fetched
  "error": null,                     // { code, message, hint } cuando status es failed, locked o state_error
  "firstRun": false,                 // true: esta pasada tomó el punto de partida (no entrega lo anterior)
  "counts": {
    "waiting": 2,                    // elementos en "items"
    "new": 1,                        // de esos, los que aparecieron en esta pasada
    "byType": { "post": 0, "comment": 0, "reply": 1, "dm": 1 },
    "mentions": 1,
    "deferredThreads": 0,            // conversaciones con novedades que quedaron para la próxima pasada
    "partialThreads": 0              // conversaciones leídas solo en parte
  },
  "sources": {                       // salud de cada fuente en esta pasada
    "feed":          { "ok": true, "skipped": false, "problem": null },
    "threads":       { "ok": true, "skipped": false, "problem": null },
    "notifications": { "ok": true, "skipped": false, "problem": null },
    "messages":      { "ok": true, "skipped": false, "problem": null }
  },
  "requests": 5,                     // peticiones hechas a Skool en esta pasada
  "lastOkAt": "2026-12-14T15:15:00.000Z",
  "items": [
    {
      "id": "comment:51000007000000000000000000000007",   // estable: es lo que se pasa a inbox-done y a reply --item
      "type": "reply",               // post | comment | reply | dm
      "mentionsMe": true,            // el texto menciona al dueño
      "toMe": true,                  // comentario en un post del dueño, respuesta a un comentario suyo, o privado
      "author": { "id": "…", "name": "Ana Ejemplo", "handle": "ana-ejemplo-1234" },
      "text": "¿Y tú qué opinas, @Mario Dueño?",
      "url": "https://www.skool.com/mi-grupo/duda-con-el-broker?p=51000007",
      "createdAt": "2026-12-14T15:05:00.000Z",
      "firstSeenAt": "2026-12-14T15:15:00.000Z",
      "context": {
        "post":   { "id": "…", "title": "Duda con el broker", "url": "…", "author": { "…": "…" }, "text": "¿Cuál usan?" },
        "parent": { "id": "…", "author": { "…": "…" }, "text": "Yo uso uno de prueba" },
        "thread": [ { "id": "…", "author": { "…": "…" }, "text": "Yo uso uno de prueba", "createdAt": "…" } ]
      },
      "replyTo": { "postId": "…", "parentId": "…", "mention": "[@Ana Ejemplo](obj://user/…)" }
    }
  ]
}
```

Notas:

- `items` trae **todo lo que espera**, de más antiguo a más nuevo, no solo lo de esta pasada.
- En un privado, `context.conversation` trae con quién es y los mensajes anteriores; `replyTo` es `null`.
- `context.thread` son los comentarios anteriores del mismo hilo (hasta 10).
- Los textos largos llegan recortados (terminan en `…`). Para el texto completo usa `thread`.
- La primera pasada solo toma el punto de partida. Para empezar con lo reciente: `skool inbox -g GRUPO --since 24h` (solo vale en la primera).
- Lo que escribe el propio dueño no aparece como elemento.
- Dentro de `schemaVersion: 1` solo se añaden campos; no se quitan ni cambian de significado.

`thread` devuelve `post` y `comments` en orden de lectura (cada comentario seguido de sus respuestas), con `id`, `depth` (1 comentario, 2 respuesta), `author`, `text`, `createdAt` y `url`. Si `complete` es `false`, faltan comentarios: dilo.

`reply` devuelve `sent` (true solo si Skool aceptó el comentario), `request` (lo exacto que se envía), `confirm` (su huella), `comment.url` (el enlace al comentario publicado) y `markedDone` (el elemento que quedó atendido).

## 4. Qué hacer con cada estado y error

`status` de `inbox`:

| status | Significa | Qué hacer |
|--------|-----------|-----------|
| `ok` | Todo se leyó | Trabaja con `items` |
| `degraded` | Se leyó, pero algo quedó a medias | Trabaja con `items`. Si se repite 3 pasadas seguidas, avisa a Mario con los `problem` de `sources` |
| `failed` | No se pudo leer | Avisa con `error.code`. `items` trae solo lo que ya esperaba de antes |
| `locked` | Otra pasada está corriendo | Espera un minuto y reintenta una vez |
| `state_error` | El archivo de memoria está dañado | Avisa a Mario y para. No borres nada |
| `not_fetched` | Se listó sin tocar Skool (`--no-fetch`) | Normal |

Códigos de error (`error.code`, `sources.*.problem.kind` y `error.code` de `reply` y `thread`):

| Código | Significa | Qué hacer |
|--------|-----------|-----------|
| `no_session` | No hay sesión guardada en esta máquina | Avisa: Mario debe comprobar primero con `skool whoami -g GRUPO` y, si dice `FAIL`, correr `skool login`. No reintentes |
| `session_expired` | La sesión de Skool venció | Avisa: Mario debe comprobar primero con `skool whoami -g GRUPO` y, si dice `FAIL`, correr `skool login`. No reintentes hasta que lo haga |
| `blocked` | El cortafuegos de Skool rechazó la petición | Espera al menos 15 minutos. Si pasa 3 veces seguidas, avisa y para |
| `rate_limited` | Skool dijo que son demasiadas peticiones | Espera al menos 15 minutos y baja la frecuencia. Avisa a Mario |
| `no_access` | La sesión está activa, pero es de una cuenta que no puede ver este grupo (o no puede comentar ahí) | Avisa: Mario debe entrar con la cuenta dueña del grupo (`skool login --force`) y comprobar con `skool whoami -g GRUPO`. No reintentes |
| `not_found` | El post o comentario no existe o se borró | Marca el elemento como atendido y sigue |
| `network` | Falló la red | Reintenta en la próxima pasada |
| `http_error` | Skool respondió con error | Reintenta en la próxima pasada. Si dura más de una hora, avisa |
| `structure_changed` | Skool respondió con una forma que el programa no conoce | Avisa a Mario con la salida de `skool inbox-doctor`. No adivines contenido |
| `budget_exhausted` | La pasada llegó a su límite de peticiones | Nada: lo que falta se lee en la siguiente |
| `partial` | Se leyó solo una parte | Usa lo que hay y di que puede estar incompleto |
| `bad_request` | A la llamada le falta algo | Corrige la llamada |
| `empty_text`, `too_long` | Texto vacío o de más de 10 000 caracteres | Corrige el texto |
| `bad_target`, `target_not_found`, `item_not_found` | No se entiende a qué se responde | Revisa el id o el enlace; lee la conversación con `thread` |
| `not_supported` | Ese elemento no se contesta con un comentario (es un privado) | Pásaselo a Mario |
| `confirm_mismatch` | Lo que se enviaría ya no es lo que se previsualizó | No se publicó nada. Previsualiza otra vez y pide el sí de nuevo |
| `locked` (en `reply`) | Otro comentario se está enviando en este momento | No se publicó nada con esta llamada. Espera un minuto y reintenta una vez |
| `duplicate` | Ese mismo texto ya se envió a ese mismo sitio | No se publicó nada. No fuerces; pregunta a Mario |
| `unknown_outcome` | La conexión se cortó al enviar: no se sabe si se publicó | **No reenvíes.** Lee la conversación con `thread` y mira si el comentario está |
| `bad_response` (en `reply`) | Skool contestó algo ilegible tras el envío | Igual que `unknown_outcome` |

Códigos de salida de los comandos: `0` bien, `1` llamada mal hecha, `2` no se pudo leer, `3` no se publicó.

## 5. Cuidado con la cuenta

El programa ya va despacio por su cuenta: una petición a la vez, 1,5 segundos entre una y otra, 40 peticiones como máximo por pasada, 8 conversaciones como máximo por pasada y 20 segundos como mínimo entre dos comentarios publicados. Lo que no cabe en una pasada se lee en la siguiente. De tu parte:

- Una pasada cada 15 a 30 minutos. Nunca en bucle ni varias a la vez.
- Ante `blocked` o `rate_limited`, espera. No reintentes enseguida.
- No uses otras herramientas de lectura para "completar" lo que la bandeja no pudo leer.
- Un comentario por aprobación. Nunca publiques el mismo texto en varios sitios.
- Cuando informes a alguien que no sea Mario, usa conteos («4 comentarios nuevos, 1 privado»), no nombres ni textos de miembros.

## 6. Modos del servidor MCP

```jsonc
// El modo para atender la comunidad: lectura y, además, publicar un comentario aprobado.
// Nada más que escriba existe.
{ "command": "skool-mcp-server", "args": ["--read-only", "--allow-reply"] }

// Solo lectura: tampoco existe la herramienta de publicar. Para el primer pase real,
// o si Mario quiere volver a copiar y pegar él mismo.
{ "command": "skool-mcp-server", "args": ["--read-only"] }
```

También con `SKOOL_MCP_READ_ONLY=1` y `SKOOL_MCP_ALLOW_REPLY=1`. Sin `--read-only` el servidor expone todas las herramientas, incluidas las de crear, editar y borrar: no lo uses así para atender la comunidad.

En solo lectura existen `skool_inbox`, `skool_inbox_done`, `skool_thread`, `skool_reply_preview` y las de consulta que ya había. `skool_reply` exige la `confirm` que devolvió `skool_reply_preview` para ese mismo texto y lugar.

## 7. Lo que esto no hace

- No aprueba, rechaza, expulsa ni borra. No toca pagos.
- No contesta mensajes privados.
- No inicia sesión: eso lo hace Mario en su terminal. Primero comprueba con `skool whoami -g GRUPO`; solo si dice `FAIL` corre `skool login`. Si la sesión guardada sigue activa, `login` lo dice y no cambia nada.
- No edita ni borra un comentario ya publicado.

## 8. Dónde guarda las cosas

- Memoria de la bandeja: `~/.skool-cli/inbox/GRUPO.json` (y una copia `.bak`).
- Registro de comentarios enviados, sin textos: `~/.skool-cli/inbox/GRUPO.sent.json`.
- Registro de pasadas, con conteos y códigos, sin nombres ni textos: `~/.skool-cli/logs/inbox-GRUPO.log`.

## 9. Pendiente de comprobar contra Skool real

Esto se construyó sin acceso al sitio real. Antes de confiar en ello, Mario corre una vez en su Mac:

```bash
skool inbox-doctor -g GRUPO        # solo imprime conteos y nombres de campos; se puede compartir
skool inbox -g GRUPO --json        # primera pasada: toma el punto de partida
```

`inbox-doctor` da tres resultados por comprobación:

- `OK`: se leyó y tiene la forma esperada.
- `N/A`: sin datos para comprobar. El grupo todavía no tiene con qué probar esa parte (ningún comentario, ninguna conversación privada). No es un fallo y el comando termina bien.
- `FAIL`: esa parte no se pudo leer o Skool la manda con otra forma. Hay que ajustarla.

Una comunidad vacía no es una comunidad rota: sin comentarios y sin conversaciones privadas, `inbox` responde `ok` con cero elementos.

`skool whoami -g GRUPO` responde dos cosas: si la sesión sigue activa y si esa cuenta ve el grupo. Una sesión de otra cuenta de Skool está activa y aun así no ve nada del grupo: en ese caso dice `FAIL` y pide entrar con la cuenta dueña (`skool login --force`).

Qué confirmó el pase real del 2026-12-12 y qué falta por comprobar con actividad real está en `docs/INBOX.md`.

Publicar tampoco se ha probado de verdad. El primer comentario que Mario apruebe es la prueba: después de enviarlo, lee la conversación con `thread` y comprueba que está, una sola vez y en el sitio correcto. Si no está o `reply` dio error, avisa a Mario y no publiques más hasta que se revise.
