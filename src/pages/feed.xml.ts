import type { APIContext } from 'astro';
import { feed } from '../lib/feed';

// RSS at /feed.xml. The old WordPress feed lived at /feed — a Cloudflare
// redirect /feed -> /feed.xml (added during cutover) keeps old subscribers working.
export const GET = (context: APIContext) => feed(context, 'en');
