// Puts a book file into the private BOOK_FILES KV namespace, where /store/download reads it.
//   npm run upload-book -- freedom ar /path/to/book.pdf
// Uploading again replaces the file; buyers' existing links then download the new version.
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { FILES } from '../src/store.js';

const [book, lang, path] = process.argv.slice(2);
const spec = FILES[book]?.[lang];
if (!spec || !path) {
  console.error('usage: npm run upload-book -- <book> <lang> <file>\nknown editions: ' +
    Object.entries(FILES).flatMap(([b, l]) => Object.keys(l).map((x) => `${b} ${x}`)).join(', '));
  process.exit(1);
}
const size = statSync(path).size;
if (size > 25 * 1024 * 1024) { console.error('KV values are limited to 25 MiB; this file is ' + size + ' bytes.'); process.exit(1); }
execFileSync('npx', ['wrangler', 'kv', 'key', 'put', `${book}/${lang}`, '--path', path, '--binding', 'BOOK_FILES', '--remote'], { stdio: 'inherit' });
console.log(`Uploaded ${path} (${(size / 1048576).toFixed(1)} MiB) as ${book}/${lang}; buyers download it as ${spec.name}.`);
