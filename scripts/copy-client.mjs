import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const source = resolve('client/dist');
const target = resolve('public');
if (!existsSync(source)) throw new Error('No existe client/dist. Ejecutá el build del cliente antes de copiarlo.');
mkdirSync(target, { recursive: true });
for (const item of readdirSync(target)) rmSync(resolve(target, item), { recursive: true, force: true });
cpSync(source, target, { recursive: true });
