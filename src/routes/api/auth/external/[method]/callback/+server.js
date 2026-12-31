import { finishExternalLogin } from '#server/loginMethods.js';

// Back from the method's provider: a session cookie, or the sign-in screen with an error word
// (server/loginMethods.js). Open without a principal in 'login' mode, like start (server/auth.js:
// guardDecision).
export const GET = (event) => finishExternalLogin(event, event.params.method);
