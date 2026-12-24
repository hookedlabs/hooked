import { json } from '@sveltejs/kit';
import { installExtension, listExtensions } from '#lib/server/core.js';
import { fail, readJson } from '#lib/server/respond.js';
import { authMode, canInstallExtensions } from '#server/auth.js';

// { repo, ref?, path?, id?, dryRun? }: fetches an extension from git and loads it, with no restart
// (docs/extensions.md). `id` makes it an update of that extension; `dryRun` only describes it.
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
  if (!allowed) return fail(403, 'only the owner can install an extension, from hooked itself');
  const body = await readJson(event.request);
  if (!body || typeof body.repo !== 'string') return fail(400, 'expected { repo, ref?, path?, id?, dryRun? }');
  try {
    const result = await installExtension({ repo: body.repo, ref: body.ref || 'main', path: body.path || '.', id: body.id || null, dryRun: body.dryRun === true });
    return json({ ok: true, ...listExtensions(), result });
  } catch (e) {
    return fail(400, e.message || String(e));
  }
}
