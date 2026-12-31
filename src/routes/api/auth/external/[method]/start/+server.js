import { startExternalLogin } from '#server/loginMethods.js';

// The sign-in button: off to the method's provider (server/loginMethods.js). Open without a
// principal in 'login' mode (server/auth.js: guardDecision); an unknown method goes back to the
// sign-in screen.
export const GET = (event) => startExternalLogin(event, event.params.method);
