import { json } from '@sveltejs/kit';
import { authMode } from '#server/auth.js';
import { listLoginMethods } from '#server/loginMethods.js';

// The sign-in methods the login screen offers besides the password (server/loginMethods.js): an id
// and a label each. Public (exempt from the guard): the screen shows before anyone is signed in.
// Empty outside 'login' mode, where a browser cannot sign in.
export function GET() {
  return json({ ok: true, methods: authMode() === 'login' ? listLoginMethods() : [] }, { headers: { 'Cache-Control': 'no-store' } });
}
