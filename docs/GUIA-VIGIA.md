# Guía rápida: vigía de GoldFx Digger EA

Pasos para dejar el vigía corriendo solo en tu Mac. Grupo: `goldfx-digger-ea-2730`.

El vigía solo lee y avisa. No aprueba, no rechaza, no invita y no expulsa a nadie.

## 1. Poner la versión en la Mac

Mientras no esté publicada en npm, se instala desde el repositorio:

```bash
cd RUTA/A/skool-cli
git fetch origin claude/optimistic-bell-tajhac
git checkout claude/optimistic-bell-tajhac
npm ci && npm run build
npm install -g .
skool --version        # debe decir 2.4.2 o posterior
npx playwright install chromium
```

Instalado así, el programa vive en esa carpeta: no la muevas ni la borres, y si la actualizas corre de nuevo `npm run build`.

Si `skool` responde «permission denied», la compilación dejó el programa sin permiso de ejecución (pasaba hasta la 2.4.0). Corre `npm run build` otra vez con la 2.4.1 o posterior y queda arreglado.

## 2. Iniciar sesión en Skool (lo haces tú)

Comprueba primero si ya hay una sesión que sirve:

```bash
skool whoami -g goldfx-digger-ea-2730
```

`whoami` responde dos cosas: si la sesión sigue activa y si esa cuenta ve el grupo. Si dice `OK`, salta este paso. Si dice `FAIL`:

```bash
skool login --email TU_CORREO
```

Pide la contraseña sin mostrarla y no queda en el historial de la terminal. Usa la cuenta dueña del grupo: sin ella no se ven las solicitudes.

Si `whoami` dice «Session is active, but this account cannot see the group», la sesión guardada es de otra cuenta de Skool. Entra con la cuenta dueña, forzando el cambio:

```bash
skool login --email CORREO_DE_LA_CUENTA_DUEÑA --force
```

Sobre el total de miembros: Skool no cuenta a los administradores en el total de la página (un grupo con solo su dueño dice 0). Por eso `watch-doctor` puede leer más personas de las que Skool declara, y eso es normal: la prueba de que la lista se leyó entera es la página vacía que viene después de la última.

- Si la sesión guardada todavía funciona, `login` lo dice, con su fecha de vencimiento, y no cambia nada. Para entrar de nuevo de todos modos: `skool login --email TU_CORREO --force`.
- La sesión guardada solo se reemplaza cuando la entrada nueva salió bien. Si falla, queda la anterior.
- Si falla, dice por qué y en qué página terminó: cortafuegos, correo o contraseña, o página cambiada. Si es el cortafuegos o Skool pide una verificación, prueba con el navegador a la vista: `SKOOL_CLI_HEADLESS=false skool login --email TU_CORREO`.

## 3. Configurar Telegram (lo haces tú)

```bash
skool watch --setup-telegram
```

Te pide el token del bot y tu chat id, y manda un mensaje de prueba.

## 4. Comprobar que todo se lee

```bash
skool watch-doctor -g goldfx-digger-ea-2730 --probe
```

Muestra conteos y la estructura de los datos, sin nombres ni correos. Al final dice `Result: READY` o qué falta. Esa salida se puede compartir: sirve para saber si Skool expone el nivel (Standard, Premium, VIP) y en qué campo.

## 5. Primera pasada

```bash
skool watch -g goldfx-digger-ea-2730 --once --lang es
```

Toma la foto inicial. Te llega a Telegram "Vigía iniciado: N miembros, N solicitudes pendientes". Las solicitudes que ya estaban esperando se avisan una vez.

## 6. Dejarlo corriendo solo

Para ver qué se instalaría, sin instalar nada:

```bash
skool watch-service print -g goldfx-digger-ea-2730 --lang es --daily-summary 9
```

Para instalarlo y arrancarlo:

```bash
skool watch-service install -g goldfx-digger-ea-2730 --interval 5m --lang es --daily-summary 9
```

Desde ahí corre una pasada cada 5 minutos y al iniciar sesión en la Mac. Cada día después de las 9:00 llega un resumen: si un día no llega, el vigía no está corriendo.

Importante: solo corre con la Mac encendida, despierta y con tu sesión iniciada. Lo que pase mientras duerme se avisa en la primera pasada al despertar.

El instalador no instala nada si Telegram no está configurado (paso 3). Si actualizas Node o reinstalas skool-cli, corre `install` otra vez: si la ruta guardada deja de existir, el vigía no puede arrancar ni avisar. `status` revisa esas rutas.

Comprobar o quitar:

```bash
skool watch-service status -g goldfx-digger-ea-2730
skool watch-service uninstall -g goldfx-digger-ea-2730
```

## 7. Qué avisos llegan

| Aviso | Cuándo |
|---|---|
| 🟡 Solicitud pendiente | Alguien pide entrar (con sus respuestas) |
| 🟢 Nuevo miembro | Alguien entra |
| 🔴 Salida | Alguien ya no está, confirmado en dos lecturas completas seguidas (unos 10 minutos) |
| 🔁 Cambio de nivel | Solo si el nivel está configurado (paso 9) |
| ⚠️ El vigía no puede leer | Sesión vencida (al momento) o tres lecturas fallidas seguidas. Recuerda cada 6 horas |
| ⚠️ El vigía está detenido, no arranca, falló o se quedó colgado | Al momento, y cada 6 horas mientras siga |
| ✅ Volvió a leer | Cuando se recupera |
| ⏳ La sesión vence pronto | Tres días antes, si Skool lo indica |
| 📋 Resumen diario | Una vez al día |

Si llega "la sesión de Skool venció": comprueba primero con `skool whoami -g goldfx-digger-ea-2730`. Si dice `FAIL`, corre `skool login --email TU_CORREO` y el vigía se recupera solo.

Si llega "la sesión está activa, pero es de una cuenta que no puede ver este grupo": la sesión guardada es de otra cuenta. Corre `skool login --email CORREO_DE_LA_CUENTA_DUEÑA --force`.

## 8. Para el proyecto de licencias

```bash
skool watch-status -g goldfx-digger-ea-2730 --json
```

Es instantáneo y no toca Skool: devuelve lo último que vio el vigía. Para decidir si alguien sigue siendo miembro, el otro programa debe mirar:

1. `read.lastCompleteAt`: que la última lectura completa sea reciente.
2. Que la persona esté en `members` con `status: "active"`.
3. `tiers.available`: si es `false`, el campo `tier` viene vacío y no hay que confiar en él.

Las salidas confirmadas quedan en `departed`. El formato completo está en el README, sección "Watcher JSON".

## 9. El nivel (Standard, Premium, VIP)

Hoy el nivel sale vacío a propósito: no se sabe en qué campo lo manda Skool y el programa no lo inventa. El paso 4 lista los campos candidatos. Si alguno lo trae, se crea `~/.skool-cli/watch/goldfx-digger-ea-2730.config.json`:

```json
{
  "tier": {
    "field": "member.metadata.CAMPO",
    "map": { "VALOR_PREMIUM": "premium", "VALOR_VIP": "vip" },
    "whenMissing": "standard"
  }
}
```

Con eso el vigía avisa de cambios de nivel y cancelaciones, y el JSON trae el nivel. Si Skool no lo manda en la lista de miembros, no se puede leer por esta vía.

## 10. Prueba que conviene hacer una vez

Una lista de solicitudes vacía no demuestra que la pestaña se esté leyendo bien. Antes del lanzamiento, pide entrar al grupo con otra cuenta y comprueba que llega el aviso 🟡 en menos de 5 minutos.

## Registro

- `~/.skool-cli/logs/watch-goldfx-digger-ea-2730.log`: una línea por pasada, con conteos.
- `~/.skool-cli/logs/watch-goldfx-digger-ea-2730.launchd.log`: errores graves.
- `skool watch-status -g goldfx-digger-ea-2730`: resumen del estado.
