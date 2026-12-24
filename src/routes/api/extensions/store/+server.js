import { json } from '@sveltejs/kit';
import { readStore } from '#lib/server/core.js';
import { fail } from '#lib/server/respond.js';

// The extension store (docs/extensions.md, "Store"): the index of extensions published by the
// organisation, with what this hooked has of each. `?refresh` reads the index again now.
export async function GET({ url }) {
  try {
    return json(await readStore({ refresh: url.searchParams.has('refresh') }));
  } catch (e) {
    return fail(502, e.message || String(e));
  }
}
