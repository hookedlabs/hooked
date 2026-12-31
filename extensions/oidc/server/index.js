/*
 * The oidc extension: registers a browser sign-in method with the core (ctx.registerLoginMethod)
 * while it runs and is configured. The core owns the routes, `state`, the browser binding and the
 * session; lib/oidc.js speaks OpenID Connect.
 *
 * The configuration is read again on every sign-in, so a settings change applies to the next one;
 * applySettings only re-registers, for the label and for a configuration that appears or goes.
 */
import { createOidc, configProblem } from '../lib/oidc.js';

let ctx = null;
let oidc = null;

function readConfig(values) {
  return {
    issuer: values['oidc.issuer'] || '',
    clientId: values['oidc.clientId'] || '',
    clientSecret: values['oidc.clientSecret'] || '',
    label: values['oidc.label'] || 'Sign in with SSO',
    allowedEmails: values['oidc.allowedEmails'] || [],
    allowedGroups: values['oidc.allowedGroups'] || [],
    publicUrl: values['oidc.publicUrl'] || '',
  };
}

// `env:NAME` / `file:PATH` → the secret, through the core's secret references; '' for a public client.
function clientSecret(ref) {
  if (!ref) return '';
  const value = ref.startsWith('env:') ? { fromEnv: ref.slice(4) } : { file: ref.slice(5) };
  const { values, errors } = ctx.resolveSecretMap({ 'client secret': value });
  if (errors.length) throw new Error(errors.join('; '));
  return values['client secret'];
}

const method = {
  async start({ state, callbackPath, request }) {
    const cfg = readConfig(ctx.settings());
    const problem = configProblem(cfg);
    if (problem) throw new Error(problem);
    const origin = cfg.publicUrl || ctx.publicOrigin(request);
    return oidc.start(cfg, { state, redirectUri: origin + callbackPath });
  },
  async finish({ params, data }) {
    const cfg = readConfig(ctx.settings());
    let out;
    try {
      out = await oidc.finish(cfg, { params, data, clientSecret: clientSecret(cfg.clientSecret) });
    } catch (e) {
      out = { ok: false, reason: 'failed', why: e?.message || String(e) };
    }
    ctx.log(out.ok ? `signed in: ${out.name}` : `sign-in refused: ${out.why}`);
    return out;
  },
};

function register() {
  const cfg = readConfig(ctx.settings());
  const problem = configProblem(cfg);
  if (problem) {
    ctx.unregisterLoginMethod();
    ctx.log(`no sign-in button: ${problem}`);
    return;
  }
  if (!cfg.allowedEmails.length && !cfg.allowedGroups.length) ctx.log('both allow lists are empty: every sign-in will be refused');
  ctx.registerLoginMethod({ label: cfg.label, start: method.start, finish: method.finish });
}

export default {
  start(c) {
    ctx = c;
    oidc = createOidc({ verifyJwt: c.verifyJwt });
    register();
  },
  stop() {
    ctx?.unregisterLoginMethod();
    oidc = null;
  },
  applySettings() {
    if (oidc) register();
  },
};
