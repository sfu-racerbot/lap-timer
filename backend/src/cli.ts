// Registers a lap timer with the reference backend.
//
//   npm run add-device -- lt-01 "Track timer"
//
// Generates a random 256-bit shared secret, stores it in devices.json (which
// is gitignored), and prints the USB-serial command that provisions the ESP32.
// The secret is shown once; it is never committed or logged by the server.

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadConfig } from './config.ts';

const [, , id, name] = process.argv;
if (!id || !/^[A-Za-z0-9_-]{1,32}$/.test(id)) {
  console.error('Usage: npm run add-device -- <id> [name]   (id: letters, digits, - and _, max 32)');
  process.exit(2);
}

const cfg = loadConfig();
const devices: { id: string; secret: string; name?: string }[] = existsSync(cfg.devicesFile)
  ? JSON.parse(readFileSync(cfg.devicesFile, 'utf8'))
  : [];
if (devices.some((d) => d.id === id)) {
  console.error(`Device "${id}" already exists in ${cfg.devicesFile}. Remove it there first to rotate its secret.`);
  process.exit(1);
}
const secret = randomBytes(32).toString('hex');
devices.push({ id, secret, ...(name ? { name } : {}) });
mkdirSync(dirname(cfg.devicesFile), { recursive: true });
writeFileSync(cfg.devicesFile, JSON.stringify(devices, null, 2) + '\n', { mode: 0o600 });

console.log(`Registered "${id}" in ${cfg.devicesFile}.`);
console.log('');
console.log('Provision the ESP32 over USB serial (115200 baud) with ONE line, filling in your Wi-Fi and the');
console.log('URL the timer can reach this server at (no trailing slash):');
console.log('');
console.log(
  `{"cmd":"net_config","ssid":"<wifi name>","pass":"<wifi password>","url":"http://<server-ip>:${cfg.port}","dev":"${id}","key":"${secret}","on":true}`,
);
console.log('');
console.log('Keep this secret private. Restart the backend to load the new device.');
