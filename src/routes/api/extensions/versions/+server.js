import { json } from '@sveltejs/kit';
import { listVersions } from '#lib/server/core.js';
import { fail, readJson } from '#lib/server/respond.js';
import { authMode, canInstallExtensions } from '#server/auth.js';

// { repo }: the versions a git repository offers (tags, branches, default branch), read with
// `git ls-remote`, for the install dialog and the update of an extension installed from git.
// Same guard as an install: it makes this machine reach a URL the caller chose.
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
  if (!allowed) return fail(403, 'only the owner can look up an extension, from hooked itself');
  const body = await readJson(event.request);
  if (!body || typeof body.repo !== 'string') return fail(400, 'expected { repo }');
  try {
    return json({ ok: true, ...(await listVersions(body.repo)) });
  } catch (e) {
    return fail(400, e.message || String(e));
  }
}
