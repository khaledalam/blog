import type { APIContext } from 'astro';
import { feed } from '../../lib/feed';
import { postLangs } from '../../lib/posts.mjs';

export const getStaticPaths = () => postLangs.filter((l: string) => l !== 'en').map((lang: string) => ({ params: { lang } }));
export const GET = (context: APIContext) => feed(context, context.params.lang!);
