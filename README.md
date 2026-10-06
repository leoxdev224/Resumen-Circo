# Circo / Audit

## Tres visualizadores HG Cash

La aplicación separa los movimientos, cursores y estados de `MARTIN` (`martin.cuentaa1@gmail.com`), `THOMY` (`recashgestion@gmail.com`) y `VICTOR` (`gestionusdt@atomicmail.io`). El selector recibe esa lista desde el backend; los tokens nunca llegan al navegador. Las cuentas de cada visualizador se obtienen de sus propios movimientos sincronizados.

En el `.env` de la VPS configurá estas líneas con los valores reales, sin comillas ni espacios alrededor de `=`:

```text
HG_MARTIN_TOKEN=<token_actual_de_MARTIN>
HG_RECASH_TOKEN=<token_de_THOMY>
HG_GESTIONUSDT_TOKEN=<token_de_VICTOR>
```

Si el token actual de Martín ya está en `HG_TOKEN`, podés conservar esa línea y dejar `HG_MARTIN_TOKEN` sin definir. Las otras dos variables son independientes. `.env` está ignorado por Git y nunca debe copiarse al frontend. El webhook existente se asigna a MARTIN; no registres un webhook de THOMY o VICTOR en esa misma URL hasta contar con rutas y secretos separados.

El primer inicio con PostgreSQL agrega `source_key = 'martin'` a los registros existentes, crea una clave primaria compuesta `(source_key, id)` y migra el cursor anterior a `viewer_sync_state` para MARTIN. Los registros y el cursor existentes se conservan. Los índices nuevos se construyen de forma concurrente; en una tabla de millones de filas el primer arranque puede tardar. Hacé un respaldo de la base y desplegá en una ventana de mantenimiento. No hace falta descargar nuevamente el histórico de MARTIN.

Para descargar el histórico de THOMY y VICTOR, seleccioná cada uno y pulsá **Sincronizar API**. La primera descarga arranca el `2026-01-01` y termina en el día de inicio de la sincronización. Cada página se confirma con su cursor en PostgreSQL; si el proceso se interrumpe, el mismo botón reanuda el rango pendiente. En la siguiente sincronización se incorporan los días nuevos. La sección **Facturación** suma en PostgreSQL todo el período visible para el visualizador elegido.

### Sincronización automática cada 30 minutos

En el `.env` de la VPS agregá `HG_AUTO_SYNC_ENABLED=true` y reiniciá PM2 con `pm2 restart circo-audit --update-env`. El servidor inicia una pasada 30 segundos después de arrancar y luego cada 30 minutos, aunque nadie tenga abierta la página. Procesa los visualizadores configurados uno por uno y evita iniciar una segunda descarga para el mismo visualizador. Necesita PostgreSQL (`DATABASE_URL`).

El primer histórico de cada visualizador se inicia con **Sincronizar API**. Si quedó un cursor pendiente, la pasada automática reanuda ese rango. Cuando ya hay datos y no hay un rango pendiente, comienza desde los movimientos recientes y se detiene al encontrar el primero de la pasada anterior. Guarda una página de solapamiento y actualiza registros repetidos por `(source_key, id)`. Si todavía no existe esa referencia, consulta desde el día anterior al último movimiento guardado para establecerla. Los errores aparecen en el estado del visualizador y en `pm2 logs circo-audit`; la siguiente pasada vuelve a intentar desde el cursor guardado.

En la VPS, después de editar `.env`, desplegá desde `C:\Users\Administrator\Desktop\Resumen-Circo`:

```powershell
pm2 stop circo-audit
git pull origin main
npm ci
npm run check
npm run build
pm2 restart circo-audit --update-env
pm2 logs circo-audit --lines 50
```

Confirmá en la interfaz que MARTIN conserva sus datos y su cursor, y que THOMY y VICTOR aparecen sin sincronizar antes de iniciar sus descargas.

Aplicación local para auditar las comisiones de transferencias. Replica y amplía la lógica observada en el HAR de HG Cash:

- registra comisión de plataforma, billetera/COELSA y comisión global;
- compara el cobro con la tarifa esperada (por defecto: 3,00 % para entradas y 0,20 % para salidas);
- muestra el desvío por operación y por cuenta (`esperado - cobrado`); y
- permite importar datos y exportar el resultado filtrado a CSV.

## Regla comercial cargada

| Movimiento | Plataforma | Billetera | Total |
| --- | ---: | ---: | ---: |
| Pay In | 1,98 % | 1,02 % | 3,00 % |
| Pay Out (saliente) | 0,20 % | — | 0,20 % |

El HAR anterior mostraba otro “tope” de auditoría (2,6 % para entradas y 0 % para salidas), que no coincide con la tarifa confirmada. Por eso la app inicia con 3,00 % y 0,20 %; ambas tasas se pueden cambiar desde **Configurar reglas**, incluso por cuenta si hubiera acuerdos especiales.

## Estructura

- `server/`: API Node.js con Express y TypeScript. Conserva el token, sincroniza la API y almacena reglas/movimientos.
- `client/`: interfaz React + TypeScript construida con Vite.

## Ejecutar en desarrollo

Requiere Node.js 18 o posterior.

```powershell
npm install
npm run dev
```

Abrir `http://localhost:5173`. Vite deriva las llamadas `/api` al servidor en `http://localhost:3100`.

Para comprobar tipos y generar las dos compilaciones:

```powershell
npm run check
npm run build
```

## Seguridad y acceso

La aplicación requiere autenticación antes de mostrar datos, importar archivos, sincronizar HG o cambiar reglas. El usuario inicial es `adminhg@circo`. La contraseña no se guarda en texto plano: el servidor compara un hash `scrypt` y entrega una sesión temporal mediante una cookie `HttpOnly`.

Para crear una contraseña aleatoria y obtener las variables que deben agregarse al `.env` de la raíz:

```powershell
npm run admin:password
```

El comando muestra una única contraseña aleatoria y su `ADMIN_PASSWORD_HASH`. Copiá ambos valores al `.env` local, junto con `ADMIN_EMAIL=adminhg@circo`, y reiniciá el servidor. No subas `.env` ni compartas la contraseña; `.env` está excluido de Git.

## Deploy recomendado en Render

La configuración de `render.yaml` prepara un único Web Service gratuito: compila el cliente React, inicia Express, sirve la interfaz y expone la API desde el mismo dominio. El endpoint público `/healthz` se usa para el health check y no requiere login.

Para persistencia real, agregá un Postgres administrado y configurá `DATABASE_URL` junto con los secretos. El servidor usa PostgreSQL como fuente principal y conserva el JSON como respaldo local. Si no existe `DATABASE_URL`, funciona con el JSON como fallback para desarrollo.

Desde Render, creá un Blueprint conectado a este repositorio y cargá como secretos `HG_TOKEN`, `DATABASE_URL` y `ADMIN_PASSWORD_HASH`. `ADMIN_EMAIL` ya queda definido como `adminhg@circo`. No agregues la contraseña ni la URL de la base en el repositorio.

### Webhooks de HG Cash

Para recibir movimientos nuevos, registrá la URL pública `https://recash.cloud/webhooks/hg` en HG Cash y guardá el secreto que genera HG como variable de entorno del deploy:

```text
HG_WEBHOOK_SECRET=secreto-entregado-por-hg
```

El servidor valida el header `X-HG-Webhook-Signature` usando HMAC-SHA256 sobre el cuerpo original de la solicitud. No expongas este valor en el navegador, en la URL ni en el repositorio. El endpoint acepta transacciones de ledger y actualiza por ID las entregas repetidas; los eventos de `transaction request` se confirman pero no se incorporan como movimientos de auditoría.

## Deploy de demo en Vercel

El repositorio también incluye una entrada `src/index.js` que carga el servidor compilado para que Vercel detecte Express como una única Function sin volver a compilar el workspace del frontend. El build copia el frontend compilado a `public/`, que Vercel sirve como contenido estático.

En Vercel importá el repositorio y configurá estas variables de entorno en Production:

```text
HG_TOKEN
HG_WEBHOOK_SECRET
ADMIN_EMAIL=adminhg@circo
ADMIN_PASSWORD_HASH
NODE_ENV=production
```

Esta modalidad es solo para demo: el store se ubica en `/tmp` cuando corre en Vercel y puede reiniciarse o perderse entre invocaciones. Para producción habrá que usar una base persistente. Vercel documenta que las aplicaciones Express se despliegan como una única Function y que los archivos estáticos deben servirse desde `public/`.

## Importar movimientos

Se admite un CSV o JSON. Las columnas/campos más útiles son:

```text
id,occurredAt,account,direction,type,amount,platformFee,networkFee,globalFee,reference,status
```

También se reconocen variantes como `transaction_id`, `account_name`, `fee_real`, `coelsa_fee`, `fee_global` y `created_at`.

`direction` admite `IN`/`OUT`; `type` admite `TRANSACTION`, `OUTBOUND` o `C2C_INTERCOMPANY`. Si no se informa `globalFee`, se calcula como `platformFee + networkFee`.

## Conectar HG Cash

El token nunca se guarda en el navegador ni en los archivos del proyecto. Definilo solo para el proceso del servidor:

```powershell
# En la raíz del repo: .env
HG_TOKEN=token-completo-aqui

npm run dev
```

También se puede definir `HG_TOKEN` como variable de entorno de PowerShell. El archivo `.env` está excluido de Git.

### PostgreSQL local

La aplicación usa el archivo JSON como respaldo si no existe `DATABASE_URL`. Para probar la persistencia local, creá una base `circo_audit` en PostgreSQL y agregá al `.env`:

```text
DATABASE_URL=postgresql://postgres:tu_contrasena@localhost:5432/circo_audit
```

Al primer acceso, el servidor crea las tablas y migra automáticamente el contenido existente de `server/data/audit-store.json`. La tabla `transfers` conserva también la respuesta original de HG en `raw` para evitar perder campos durante la normalización.

El botón **Sincronizar API** usa la API tRPC observada de HG Cash en `https://api.hg.cash/trpc/`, con `Authorization: Bearer ...`. Consulta `invoices.listMyInvoices` de forma paginada y luego `invoices.getInvoiceDetail` únicamente para las facturas cuyo `periodStart` cae dentro del rango elegido. El adaptador incluye reintentos para respuestas 429/500/502/503/504 y timeout de 60 segundos.

Opcionalmente se puede definir otra base tRPC y el mapeo de titulares a clientes:

```powershell
$env:HG_API_BASE_URL = 'https://api.hg.cash/trpc/'
$env:USER_MAP_JSON = '[{"cliente":"Titan","sheetName":"Dev pau titan","accountNames":["AGRO GONZALEZ MARIA CRISTINA"]}]'
```

La factura real es la fuente de verdad del costo HG: `platformFeeRows` se guarda como fee de billetera, `accountFeeRows` como fee de plataforma y la suma de ambos como fee global. Las filas conservan `invoiceId`, período, transferencias, retiros, volumen y porcentaje efectivo para las siguientes etapas de auditoría.

Los movimientos y reglas locales se guardan en `server/data/audit-store.json`, que está excluido de Git.

## Cierres semanales y Telegram

La sección **Cierres** genera el registro únicamente cuando se pulsa **Generar registro semanal**. El flujo previsto es: sincronizar la API, elegir el jueves de cierre y generar el registro. El período siempre abarca desde el viernes anterior hasta ese jueves; no se recalcula solo si luego cambian los movimientos. Después de generarlo, el selector **Caja** permite mostrar y enviar todas las cajas o una sola.

Cada cierre agrupa las cajas según los equipos creados en la sección **Equipos**, suma las transferencias y calcula `transferencia × porcentaje ÷ precio BI`. El precio BI y el porcentaje son editables en pantalla; sus valores iniciales pueden configurarse con:

```text
WEEKLY_CLOSURE_BI_PRICE=1600
WEEKLY_CLOSURE_RATE_PERCENT=1.11
```

Después de sincronizar, abrí **Equipos**, creá un equipo y marcá sus cajas. Una caja solo puede pertenecer a un equipo dentro del mismo visualizador. Los equipos se guardan en la misma configuración persistente de la aplicación, tanto con PostgreSQL como en el almacenamiento local.

`USER_MAP_JSON` continúa admitido únicamente como compatibilidad con instalaciones anteriores. Las asignaciones creadas desde la interfaz tienen prioridad:

```text
USER_MAP_JSON=[{"cliente":"Pedro","accountNames":["BOCAYA SUC 11","OTRO TITULAR"]}]
```

El cierre se puede copiar como texto, descargar como PNG o enviar como mensaje/foto con un bot de Telegram. En el PNG, cada caja se presenta como un bloque de resumen semanal independiente. El token queda solo en el servidor:

```text
TELEGRAM_BOT_TOKEN=<token-entregado-por-BotFather>
TELEGRAM_CHAT_ID=<id-del-chat-grupo-o-canal>
```

Agregá el bot al chat de destino y dale permiso para publicar. Si esas dos variables no están configuradas, la generación, copia y descarga siguen disponibles, pero los botones de envío quedan desactivados.
