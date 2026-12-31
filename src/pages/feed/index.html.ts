import type { APIContext } from 'astro';
import { feed } from '../../lib/feed';

// The old WordPress feed address, /feed/. GitHub Pages cannot send a real redirect, and feed readers do not follow an
// HTML one, so this address holds the feed itself. Readers read the XML; a browser gets it as HTML and follows the meta tag.
export const GET = async (context: APIContext) => {
  const xml = await (await feed(context, 'en')).text();
  return new Response(xml.replace('<channel>', '<channel><meta xmlns="http://www.w3.org/1999/xhtml" http-equiv="refresh" content="0;url=/"/><meta xmlns="http://www.w3.org/1999/xhtml" name="robots" content="noindex"/>'));
};
