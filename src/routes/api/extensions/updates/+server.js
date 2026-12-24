import { json } from '@sveltejs/kit';
import { checkUpdates, applyUpdates, listExtensions } from '#lib/server/core.js';
import { fail, readJson } from '#lib/server/respond.js';
import { authMode, canInstallExtensions } from '#server/auth.js';

// The updates of the extensions installed from git (docs/extensions.md).
//   {}                    reads every repository again now; the listing shows each `update`
//   { apply: [ids] }      moves those extensions to their update ([] for all that have one)
// Same guard as an install: it reaches URLs and runs the code it fetches.
export async function POST(event) {
  const h = event.request.headers;
  const allowed = canInstallExtensions({
    mode: authMode(),
    principal: event.locals?.principal,
    origin: h.get('origin'),
    referer: h.get('referer'),
    host: h.get('host'),
    forwardedHost: h.get('x-forwarded-host'),
  });
  if (!allowed) return fail(403, 'only the owner can update extensions, from hooked itself');
  const body = (await readJson(event.request)) || {};
  try {
    if (Array.isArray(body.apply)) {
      const results = await applyUpdates(body.apply.filter((x) => typeof x === 'string'));
      return json({ ok: true, ...listExtensions(), results });
    }
    return json({ ok: true, ...(await checkUpdates({ force: true })) });
  } catch (e) {
    return fail(400, e.message || String(e));
  }
}
