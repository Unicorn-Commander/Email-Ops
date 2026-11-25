import { readdirSync, statSync } from 'fs';
import { join } from 'path';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { HUMAN_SESSION_ONLY_KEY } from '../../common/decorators/human-session-only.decorator';

export interface RestRoute {
  controller: string;
  handler: string;
  method: string;
  /** Path without the API prefix, `:param` placeholders, no leading slash. */
  path: string;
  isPublic: boolean;
  humanOnly: boolean;
}

const VERBS: Record<number, string> = {
  [RequestMethod.GET]: 'GET',
  [RequestMethod.POST]: 'POST',
  [RequestMethod.PUT]: 'PUT',
  [RequestMethod.PATCH]: 'PATCH',
  [RequestMethod.DELETE]: 'DELETE',
};

function controllerFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) controllerFiles(p, out);
    else if (name.endsWith('.controller.ts')) out.push(p);
  }
  return out;
}

const first = (v: unknown) => (Array.isArray(v) ? String(v[0]) : String(v ?? ''));
const clean = (s: string) => s.replace(/^\/+|\/+$/g, '');

/** Every REST handler of every controller under backend/src (the /mcp one excluded). */
export function walkRestRoutes(srcDir: string): RestRoute[] {
  const routes: RestRoute[] = [];
  for (const file of controllerFiles(srcDir)) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(file);
    for (const cls of Object.values(mod) as any[]) {
      if (typeof cls !== 'function') continue;
      const base = Reflect.getMetadata(PATH_METADATA, cls);
      if (base === undefined) continue;
      const proto = cls.prototype;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const h = proto[name];
        if (typeof h !== 'function') continue;
        const hp = Reflect.getMetadata(PATH_METADATA, h);
        const verb = VERBS[Reflect.getMetadata(METHOD_METADATA, h)];
        if (hp === undefined || !verb) continue;
        const path = clean(`${clean(first(base))}/${clean(first(hp))}`);
        if (path === 'mcp' || path.startsWith('mcp/')) continue;
        const flag = (key: string) =>
          Reflect.getMetadata(key, h) === true || Reflect.getMetadata(key, cls) === true;
        routes.push({
          controller: cls.name,
          handler: name,
          method: verb,
          path,
          isPublic: flag(IS_PUBLIC_KEY),
          humanOnly: flag(HUMAN_SESSION_ONLY_KEY),
        });
      }
    }
  }
  return routes;
}
