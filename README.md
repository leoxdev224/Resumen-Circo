# Circo / Audit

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
