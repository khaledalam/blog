// Bundles admin/waitlist.html into src/waitlist-admin.js so the Worker can serve it.
//   npm run build:admin   (also runs before npm run deploy)
import { readFileSync, writeFileSync } from 'node:fs';
const html = readFileSync(new URL('../admin/waitlist.html', import.meta.url), 'utf8');
export const source = `// Generated from admin/waitlist.html by scripts/build-admin.mjs. Do not edit by hand.\nexport const ADMIN_HTML = ${JSON.stringify(html)};\n`;
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  writeFileSync(new URL('../src/waitlist-admin.js', import.meta.url), source);
  console.log('wrote src/waitlist-admin.js');
}
