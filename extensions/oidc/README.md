# OIDC sign-in extension (oidc)

Adds a "Sign in with …" button to the browser's sign-in screen, under the password: the browser
goes to an OpenID Connect provider (Dex, Keycloak, Authentik…) and comes back signed in as the
owner. Off by default. Nothing in the code is specific to one provider: Dex is a value of the
settings.

- **The core decides, the extension speaks OIDC.** The extension registers a sign-in method
  (`ctx.registerLoginMethod`) while it runs. The core owns the routes
  (`/api/auth/external/oidc/start` and `/callback`), `state` (single use, 10 minutes, bound to the
  browser through the `hooked_login_tx` cookie), an attempt limit of its own and the session cookie
  (`server/loginMethods.js`). The limit (10 refusals per client per 15 minutes) counts only refusals
  after a valid transaction and never touches the password's: a forged callback costs nothing, and
  cannot lock the password out. The extension does discovery, the authorization code
  flow with PKCE S256 and a nonce, the code exchange and the ID token checks (signature against
  the issuer's JWKS, issuer, audience, expiry, nonce, `azp`), then the allow lists.
- **Whoever gets in becomes the owner**: hooked has a single user, who can run commands. With both
  allow lists empty, nobody can sign in. An e-mail counts only when the ID token says
  `email_verified: true`.
- **Only in `login` mode**, and the password stays: switching to `login` still needs one, and the
  button never replaces it. Extension off: no button, and a sign-in already at the provider comes
  back to the sign-in screen with "not available any more".
- **Keys are read from the issuer's JWKS**, and read again when a token names a key ID hooked does
  not know (Dex rotates its signing keys every 6 h by default), at most once every 10 s.

## Settings

Under `oidc` in hooked's `settings.json`, edited in Settings → Extensions → OIDC sign-in.

| Key | What |
|---|---|
| `oidc.issuer` | The issuer URL, exactly as the provider's discovery document names it (`https://dex.example.com`, or `…/dex` when Dex runs under a path). |
| `oidc.clientId` | The client registered at the provider. |
| `oidc.clientSecret` | **A reference to the secret, never the secret**: `env:NAME` (a variable of hooked's process) or `file:/path` (`file:~/…` works). Anything else is refused. Empty for a public client (PKCE only). |
| `oidc.label` | The button's text (default "Sign in with SSO"). |
| `oidc.allowedEmails` | Verified e-mails that may sign in (case does not matter). |
| `oidc.allowedGroups` | Groups of the ID token's `groups` claim that may sign in. When this list is not empty, hooked asks for the `groups` scope. |
| `oidc.publicUrl` | Optional: the origin the provider sends the browser back to (`https://hooked.example.com`). Empty: the origin the browser used to reach hooked. |

No button shows until `issuer` and `clientId` are set. The settings apply to the next sign-in.

The callback URL to register at the provider is `<public URL>/api/auth/external/oidc/callback`.
The iOS and Android apps sign in through the same URL, so there is nothing more to register.

## Dex

A complete `config.yaml` (tested with Dex v2.46.1): a local user, a GitHub connector, and a client
for hooked. Replace the hosts with yours; the issuer must be the URL the browser and hooked both
reach Dex at.

```yaml
issuer: https://dex.example.com/dex

storage:
  type: sqlite3
  config:
    file: /var/dex/dex.db

web:
  http: 0.0.0.0:5556

oauth2:
  skipApprovalScreen: true

# Local users (the "local" connector). Generate the bcrypt hash with
# `htpasswd -nbBC 10 x 'the password' | cut -d: -f2`.
enablePasswordDB: true
staticPasswords:
  - email: owner@example.com
    hash: "$2y$10$…"
    username: owner
    userID: 08a8684b-db88-4b73-90a9-3cd1661f5466

# GitHub accounts: register an OAuth App on GitHub whose callback is Dex's
# (<issuer>/callback), not hooked's. Without `orgs`, any GitHub account can
# authenticate at Dex; hooked lets in only `oidc.allowedEmails`.
connectors:
  - type: github
    id: github
    name: GitHub
    config:
      clientID: $GITHUB_CLIENT_ID
      clientSecret: $GITHUB_CLIENT_SECRET
      redirectURI: https://dex.example.com/dex/callback
      # For groups (`oidc.allowedGroups`), list organisations; teams come as `org:team`:
      # orgs:
      #   - name: my-org

staticClients:
  - id: hooked
    name: hooked
    secretEnv: HOOKED_CLIENT_SECRET
    redirectURIs:
      - https://hooked.example.com/api/auth/external/oidc/callback
```

And in hooked's `settings.json`:

```json
{
  "auth": "login",
  "extensions": { "oidc": true },
  "oidc": {
    "issuer": "https://dex.example.com/dex",
    "clientId": "hooked",
    "clientSecret": "file:~/.config/hooked/oidc-secret",
    "label": "Sign in with Dex",
    "allowedEmails": ["owner@example.com"]
  }
}
```

## Traps

- **Open hooked on its public URL.** The callback must land on the host the sign-in started from:
  the transaction cookie belongs to that host. Started on `localhost` with `publicUrl` set to
  another host, it comes back "expired". The redirect URI must also match the one registered at
  the provider character for character (scheme, host, port, path).
- **`env:` reads hooked's own environment**, which under launchd is not your shell's. Prefer
  `file:` on a workstation; `env:` suits a container (a Kubernetes Secret as a variable).
- **The issuer is compared exactly**, trailing slash included, with what discovery returns.
- **An http issuer is accepted** (a local Dex for testing), and then only http endpoints of that
  issuer; an https issuer's endpoints must all be https.
- **Which e-mail GitHub gives.** Dex sends the public e-mail of the GitHub profile when there is
  one, else the primary verified e-mail. Allow that address in `oidc.allowedEmails`.
- **Groups need a connector that has them.** Dex's local users have no groups: allow them by e-mail.
- **No sign-out at the provider.** hooked's Sign out ends the hooked session only; the next click
  on the button may sign straight back in while the provider's session lasts.
- **In an app, `publicUrl` is what the pairing link carries.** The app's sign-in ends on
  `hooked://connect?host=…&port=…&code=…`, built from the origin the browser reached hooked at, and
  the app then talks to that host. Behind a proxy, make sure `X-Forwarded-Host` is passed on.
- **A hooked restart forgets the sign-ins in flight** (in memory): the user clicks the button again.
- Refusals are logged with their reason (`[hooked] extension oidc: sign-in refused: …`), never with
  a code, a token or the secret. The browser only gets a fixed word (`denied`, `failed`, `expired`…).
