import { randomBytes, scryptSync } from 'node:crypto';

const password = process.argv[2] ?? randomBytes(18).toString('base64url');
const salt = randomBytes(16).toString('hex');
const hash = scryptSync(password, salt, 64).toString('hex');

console.log(`ADMIN_EMAIL=adminhg@circo`);
console.log(`ADMIN_PASSWORD=${password}`);
console.log(`ADMIN_PASSWORD_HASH=scrypt$${salt}$${hash}`);
