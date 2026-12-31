import type { APIContext } from 'astro';
import { feed } from '../lib/feed';

// RSS at /feed.xml. The old WordPress address, /feed/, is served by feed/index.html.ts.
export const GET = (context: APIContext) => feed(context, 'en');
