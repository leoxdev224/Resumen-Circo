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

El botón **Sincronizar API** usa la API tRPC observada de HG Cash en `https://api.hg.cash/trpc/`, con `Authorization: Bearer ...`. Consulta `invoices.listMyInvoices` de forma paginada y luego `invoices.getInvoiceDetail` únicamente para las facturas cuyo `periodStart` cae dentro del rango elegido. El adaptador incluye reintentos para respuestas 429/500/502/503/504 y timeout de 60 segundos.

Opcionalmente se puede definir otra base tRPC y el mapeo de titulares a clientes:

```powershell
$env:HG_API_BASE_URL = 'https://api.hg.cash/trpc/'
$env:USER_MAP_JSON = '[{"cliente":"Titan","sheetName":"Dev pau titan","accountNames":["AGRO GONZALEZ MARIA CRISTINA"]}]'
```

La factura real es la fuente de verdad del costo HG: `platformFeeRows` se guarda como fee de billetera, `accountFeeRows` como fee de plataforma y la suma de ambos como fee global. Las filas conservan `invoiceId`, período, transferencias, retiros, volumen y porcentaje efectivo para las siguientes etapas de auditoría.

Los movimientos y reglas locales se guardan en `server/data/audit-store.json`, que está excluido de Git.
