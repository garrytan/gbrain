/**
 * creds/errors — the typed credential error catalog.
 *
 * Every failure a user can hit while connecting or refreshing a credential
 * maps to one CredentialError with four user-facing fields: what happened
 * (problem), why (cause), the exact fix, and a doc link. Two renderings:
 *  - conversational one-liner, fix first (stderr / [SHOW USER] blocks)
 *  - structured JSON (`--json` envelopes: { code, problem, cause, fix, doc_url })
 *
 * The catalog is the single source of truth for
 * docs/guides/google-connect.md's troubleshooting table — update both
 * together. No CLI imports here: the hosted product reuses this module.
 */

export type CredentialErrorCode =
  // client-credential intake
  | 'client_json_wrong_type'
  | 'client_shape_invalid'
  | 'client_json_unreadable'
  // non-vault access modes (--access command|env)
  | 'access_command_failed'
  | 'access_env_missing'
  // gbrain.io terminal reads (--access gbrainio)
  | 'gbrainio_not_connected'
  | 'gbrainio_limit_reached'
  | 'gbrainio_account_mismatch'
  | 'gbrainio_command_missing'
  | 'gbrainio_command_failed'
  | 'gbrainio_unsupported'
  | 'private_senders_unreadable'
  // consent flow
  | 'redirect_uri_mismatch'
  | 'access_denied_test_user'
  | 'pasted_wrong_url'
  | 'state_mismatch'
  | 'admin_policy_enforced'
  | 'wrong_account_consented'
  | 'port_in_use'
  | 'consent_timeout'
  // token lifecycle
  | 'invalid_grant_testing_expiry'
  | 'invalid_grant_revoked'
  | 'invalid_grant_clock_skew'
  | 'code_reused'
  | 'invalid_client'
  | 'no_refresh_token'
  // Personal mode and vault custody
  | 'personal_account_required'
  | 'client_user_mismatch'
  | 'client_record_mismatch'
  | 'client_swap_refused'
  | 'identity_unproven'
  | 'write_scope_refused'
  | 'import_invalid'
  | 'vault_lock_busy'
  | 'vault_generation_changed'
  | 'refresh_lease_busy'
  // generic credential vault CLI (gbrain creds set / status)
  | 'creds_env_missing'
  | 'creds_secret_empty'
  | 'creds_stdin_tty'
  | 'creds_input_invalid'
  | 'creds_already_exists'
  | 'creds_internal'
  | 'creds_key_missing'
  | 'creds_key_refused'
  | 'vault_tracked_by_git'
  | 'vault_key_unavailable'
  | 'vault_recovery_unconfirmed'
  // 1Password sync (creds/onepassword.ts)
  | 'onepassword_not_connected'
  | 'onepassword_token_invalid'
  | 'onepassword_token_file'
  | 'onepassword_rate_limited'
  | 'onepassword_unreachable'
  | 'onepassword_vault_choice'
  | 'onepassword_vault_other'
  | 'onepassword_vault_missing'
  | 'onepassword_vault_empty'
  | 'onepassword_busy'
  | 'onepassword_cannot_restore'
  // API usage
  | 'api_not_enabled'
  | 'rate_limited'
  | 'scope_missing'
  // relay (hosted fast path)
  | 'relay_unreachable'
  | 'relay_session_expired'
  | 'claim_already_used'
  | 'relay_disabled'
  // generic
  | 'not_connected'
  | 'upstream';

const DOC_BASE = 'https://github.com/garrytan/gbrain/blob/master/docs/guides/google-connect.md';
const CREDS_DOC_BASE = 'https://github.com/garrytan/gbrain/blob/master/docs/guides/credential-vault.md';

const ONEPASSWORD_DOC_BASE = 'https://github.com/garrytan/gbrain/blob/master/docs/guides/onepassword-sync.md';

function credsCli(...args: string[]): string {
  return ['gbrain', 'creds', ...args].join(' ');
}

interface CatalogEntry {
  problem: string;
  cause: string;
  fix: string;
  /** True only when fix contains a %s placeholder that should receive detail (e.g. api_not_enabled). */
  interpolateFix?: boolean;
  /** Fills the fix's %s when the thrower gives no fixDetail. */
  fixDefault?: string;
  /** Optional per-code documentation URL overriding the default Google connect anchor. */
  doc_url?: string;
}

/**
 * The catalog. `%s` placeholders are filled by the `detail` argument of
 * credentialError() where present; entries read correctly with or without it.
 */
const CATALOG: Record<CredentialErrorCode, CatalogEntry> = {
  client_json_wrong_type: {
    problem: 'This OAuth client is a Web application, but the loopback flow needs a Desktop app client.',
    cause: 'The downloaded client_secret.json has a top-level "web" key instead of "installed". Web clients only allow pre-registered redirect URIs, so the local loopback redirect is rejected.',
    fix: 'In Google Cloud console → APIs & Services → Credentials, create a new OAuth client ID with application type "Desktop app", download its JSON, and re-run `gbrain google connect --client-json <path>`.',
  },
  client_shape_invalid: {
    problem: 'The client ID or secret looks malformed.',
    cause: 'Client IDs end in ".apps.googleusercontent.com" and secrets start with "GOCSPX-". A copy/paste through chat often picks up smart quotes, whitespace, or truncation.',
    fix: 'Re-copy the value, or skip manual copying entirely: download the client JSON from the credentials page and pass it with `--client-json <path>` (or paste its contents via `--client-json -`).',
  },
  client_json_unreadable: {
    problem: 'The client JSON could not be read or parsed.',
    cause: 'The path does not exist, or the file is not the JSON downloaded from Google Cloud console.',
    fix: 'Download the OAuth client JSON (Credentials page → your Desktop app client → Download JSON) and pass its path with `--client-json <path>`.',
  },
  redirect_uri_mismatch: {
    problem: 'Google rejected the redirect URI.',
    cause: 'Desktop-app clients accept loopback redirects automatically; this error almost always means the client is a Web application client.',
    fix: 'Create a "Desktop app" OAuth client and reconnect with its JSON.',
  },
  access_denied_test_user: {
    problem: 'Google blocked the consent screen (access_denied).',
    cause: 'The consent screen is External + Testing and this Google account is not listed as a test user — or the user clicked Cancel.',
    fix: 'Add your own email under Audience → Test users at https://console.cloud.google.com/auth/audience, then open the same consent URL again.',
  },
  pasted_wrong_url: {
    problem: 'That looks like the Google consent page URL, not the redirect.',
    cause: 'After approving, the browser lands on an http://127.0.0.1/... page that fails to load — its address bar URL is the one to paste.',
    fix: 'Approve access in the browser first, then copy the FULL address-bar URL of the "site can\'t be reached" page (it starts with http://127.0.0.1) and paste that.',
  },
  state_mismatch: {
    problem: 'The redirect did not match this connect attempt.',
    cause: 'The state parameter differs — the paste came from an older attempt, or something interfered with the flow.',
    fix: 'Re-run `gbrain google connect` and use the freshly printed URL.',
  },
  admin_policy_enforced: {
    problem: 'Your Google Workspace admin has blocked this app (Error 400: admin_policy_enforced).',
    cause: 'Workspace API controls only allow admin-trusted third-party apps — and that includes OAuth clients you created yourself.',
    fix: 'Ask your admin to trust the app (Admin console → Security → Access and data control → API controls → Manage Third-Party App Access), or create the OAuth client in a project whose consent screen is "Internal" to your Workspace.',
  },
  wrong_account_consented: {
    problem: 'A different Google account approved the consent.',
    cause: 'The browser was signed into multiple Google accounts and defaulted to another one.',
    fix: 'Re-run connect — the consent URL now pre-selects the expected account (login_hint) — and pick the right account on the chooser.',
  },
  port_in_use: {
    problem: 'The local callback port is already in use.',
    cause: 'Another process is bound to the loopback port the flow tried to listen on.',
    fix: 'Re-run connect (a fresh ephemeral port is chosen automatically), or pass --port <n>, or use --paste to skip the local listener entirely.',
  },
  consent_timeout: {
    problem: 'Timed out waiting for the consent redirect.',
    cause: 'The consent URL was never opened, or the browser session stalled.',
    fix: 'Re-run `gbrain google connect` and open the printed URL within 10 minutes. On a remote/SSH machine use --paste and paste the redirect URL back.',
  },
  invalid_grant_testing_expiry: {
    problem: 'Google revoked the refresh token (invalid_grant) — this looks like the 7-day Testing-mode expiry.',
    cause: 'Consent screens left in "Testing" with user type External expire refresh tokens after 7 days, every time.',
    fix: 'Publish the app to Production at https://console.cloud.google.com/auth/audience (safe for personal use; you\'ll click through an "unverified app" warning once), then run `gbrain google connect --reauth <email>`. Workspace accounts can instead set the consent screen to "Internal", which never expires.',
  },
  invalid_grant_revoked: {
    problem: 'Google rejected the refresh token (invalid_grant).',
    cause: 'Access was revoked — a password change, a security event, manual revocation at myaccount.google.com/permissions, or the OAuth client was deleted/rotated.',
    fix: 'Run `gbrain google connect --reauth <email>` to re-authorize.',
  },
  invalid_grant_clock_skew: {
    problem: 'Token request rejected (invalid_grant) and this machine\'s clock is off.',
    cause: 'OAuth token exchange is time-sensitive; a clock skewed by more than about a minute makes Google reject otherwise-valid grants.',
    fix: 'Fix system time sync (chrony/ntpd/systemsetup), verify with `date -u`, then retry.',
  },
  code_reused: {
    problem: 'The authorization code was already used.',
    cause: 'Authorization codes are single-use; the exchange ran twice (double paste, page reload).',
    fix: 'Re-run `gbrain google connect` to start a fresh consent.',
  },
  invalid_client: {
    problem: 'Google rejected the OAuth client credentials (invalid_client).',
    cause: 'The client secret was rotated or the client was deleted in Google Cloud console — the stored copy no longer matches.',
    fix: 'Download the current client JSON from the Credentials page and re-run `gbrain google connect --client-json <path>`.',
  },
  no_refresh_token: {
    problem: 'Google did not return a refresh token.',
    cause: 'A prior consent for this client already exists, and Google only re-issues refresh tokens when consent is re-prompted.',
    fix: 'Re-run connect (the flow always sends prompt=consent); if it persists, remove the app at myaccount.google.com/permissions and reconnect.',
  },
  personal_account_required: {
    problem: 'Personal mode needs the Google account it is for.',
    cause: 'A Personal-mode client only works for the one Google account that created it, so gbrain binds each client to one account before consent.',
    fix: 'Re-run with the account: `gbrain google setup --personal --account <email>`.',
  },
  client_user_mismatch: {
    problem: 'This Personal-mode client belongs to a different Google account%s.',
    cause: 'Google lets only the account that created a Personal-mode client sign in with it. Each mailbox needs its own one-click client, created while signed in as that mailbox.',
    fix: 'Open the Personal-mode link printed by `gbrain google setup --personal --account <email>` while signed in as that account, create the client there, and connect with its JSON.',
  },
  client_record_mismatch: {
    problem: 'The OAuth client that minted this account\'s tokens is no longer on file%s.',
    cause: 'Refresh tokens only work with the client that minted them. The stored client was replaced or removed without re-consenting this account, so gbrain refuses to refresh with a different client.',
    fix: 'Re-consent the account with its own client: `gbrain google connect --reauth <email>` (or `gbrain google setup --personal --account <email>`).',
  },
  client_swap_refused: {
    problem: 'The new OAuth client was not saved because its consent did not finish%s.',
    cause: 'A client replacement is only written together with a verified grant (a refresh token, the right account and read-only scopes). The account keeps its previous working client.',
    fix: 'Re-run the connect and finish the consent in the browser; nothing changed in the vault.',
  },
  identity_unproven: {
    problem: 'gbrain could not prove which Google account these tokens belong to%s.',
    cause: 'Before a grant replaces anything in the vault, its account must be proven by Google (a valid ID token or the OpenID userinfo answer) and must match --account.',
    fix: 'Check that the consent requested `openid email` and that --account names the account that consented, then retry. Nothing was written.',
  },
  write_scope_refused: {
    problem: 'Google returned a token that can change your data, and gbrain refused to store it%s.',
    cause: 'gbrain only persists read-only (ingest) access tokens. The grant on file includes a scope that can write (for example gmail.modify or calendar.events), and Google did not narrow the refreshed token to read-only.',
    fix: 'Reconnect with read-only scopes: `gbrain google connect --reauth <email>` (gbrain requests only read-only scopes and does not merge earlier grants). Nothing was stored.',
  },
  import_invalid: {
    problem: 'The credential import was refused before anything was written%s.',
    cause: '`gbrain google connect --import -` reads one JSON object on stdin: the client JSON (or client_id and client_secret), a refresh_token and the account. Every field is validated, and the refresh token is tried once, before the vault changes.',
    fix: 'Fix the named field and pipe the JSON again; nothing changed in the vault.',
  },
  vault_lock_busy: {
    problem: 'Another gbrain process is writing the credential vault%s.',
    cause: 'Vault writes take a short lock and never proceed without it, so a token can never be written or handed out unlocked.',
    fix: 'Retry in a few seconds. If it persists, check for a stuck gbrain process holding ~/.gbrain/credentials.json.lock.',
  },
  vault_generation_changed: {
    problem: 'The account was reconnected or disconnected while this token write was in flight%s.',
    cause: 'Every token write carries the grant generation it read. A disconnect or a new consent changed it, so this older write was dropped instead of overwriting the newer state.',
    fix: 'Nothing to do; retry the command to use the current grant.',
  },
  refresh_lease_busy: {
    problem: 'Another gbrain process is refreshing this account\'s token%s.',
    cause: 'Refreshes of one grant are serialized so a rotated refresh token is never lost; the other refresh did not finish in time.',
    fix: 'Retry in a few seconds.',
  },
  api_not_enabled: {
    problem: 'The Google API for this service is not enabled in your project.',
    cause: 'Each API (Gmail, Calendar, People) must be enabled once per Google Cloud project.',
    fix: 'Enable it, then retry: %s',
    interpolateFix: true,
  },
  rate_limited: {
    problem: 'Google rate-limited the request.',
    cause: 'Per-user or per-project quota was hit; this clears on its own.',
    fix: 'Nothing to do — the client honors Retry-After and backs off automatically. If it persists for hours, check quota in the Cloud console.',
  },
  scope_missing: {
    problem: 'The stored credential is missing a required scope.',
    cause: 'The account was connected with --scopes narrower than what this operation needs.',
    fix: 'Run `gbrain google connect --reauth <email>` to grant the full scope set (incremental auth keeps existing grants).',
  },
  relay_unreachable: {
    problem: 'The gbrain.io connect fast path is unreachable.',
    cause: 'Network failure or a relay outage.',
    fix: 'Retry later, or connect without the relay: `gbrain google connect` (BYO client) always works.',
  },
  relay_session_expired: {
    problem: 'The relay connect session expired before the consent completed.',
    cause: 'Relay sessions are valid for 10 minutes.',
    fix: 'Re-run `gbrain google connect --via gbrain.io` and complete the consent within 10 minutes.',
  },
  claim_already_used: {
    problem: 'This relay session was already claimed.',
    cause: 'Tokens are handed over exactly once; a second claim is refused by design.',
    fix: 'If you did not receive the tokens, re-run `gbrain google connect --via gbrain.io` for a fresh session.',
  },
  relay_disabled: {
    problem: 'The hosted connect fast path is not enabled in this build.',
    cause: 'GBRAIN_OAUTH_RELAY_URL is not set.',
    fix: 'Use the standard flow: `gbrain google connect` (bring-your-own OAuth client).',
  },
  not_connected: {
    problem: 'No Google account is connected%s.',
    cause: 'The credential vault has no matching entry.',
    fix: 'Run `gbrain google connect` (or `gbrain google setup` for the full guided flow).',
  },
  access_command_failed: {
    problem: 'The configured token command did not produce a Google access token%s.',
    cause:
      'This source uses `--access command`: gbrain runs your command (e.g. a gog/gcloud/gateway CLI) and expects an access token on stdout. It exited non-zero, timed out, or printed nothing usable.',
    fix: 'Run the command by hand and confirm it prints a bare token (or JSON with a `token`/`access_token` field). Update it: `gbrain sources add <id> --kind google --access command --token-command "<cmd>" ...`.',
  },
  access_env_missing: {
    problem: 'The configured token environment variable is empty%s.',
    cause:
      'This source uses `--access env`: gbrain reads a Google access token from the named env var, refreshed by something outside gbrain. The variable is unset or blank in this process.',
    fix: 'Export the variable with a live access token before running the sync (short-lived tokens: refresh them externally, e.g. via cron), or switch the source back to the vault flow: `gbrain google setup`.',
  },
  gbrainio_not_connected: {
    problem: 'The gbrain.io terminal is not connected or may not read this mailbox%s.',
    cause:
      'This source uses `--access gbrainio`: gbrain reads mail through the `gbrainio` command line. Its terminal has ended, was never approved, or does not have mail at Read on this account.',
    fix: 'Run `gbrainio terminal show` to see the terminal and its end date. Approve or extend it on gbrain.io and give it Read on this account, then retry the sync.',
  },
  gbrainio_limit_reached: {
    problem: 'gbrain.io refused the read because a usage limit was reached%s.',
    cause: 'gbrain.io meters reads per day; the allowance for this terminal or account is used up. Nothing was lost: the unread range stays open and the next run resumes it.',
    fix: 'Wait for the limit to reset, or lower how often this source syncs. The Limits tab on gbrain.io shows the allowance.',
  },
  gbrainio_account_mismatch: {
    problem: 'gbrain.io answered for a different mailbox than this source names%s.',
    cause: 'The answer\'s account field did not match the source\'s account, so nothing from it was written.',
    fix: 'Check that the source\'s --account and the mailbox the gbrain.io terminal reads are the same address.',
  },
  gbrainio_command_missing: {
    problem: 'The gbrainio command line was not found%s.',
    cause: 'This source uses `--access gbrainio`, which runs the `gbrainio` command; it is not installed or not on PATH for this process.',
    fix: 'Install the gbrain.io terminal client, or re-add the source with --gbrainio-command set to its full path.',
  },
  gbrainio_command_failed: {
    problem: 'A gbrain.io read failed%s.',
    cause: 'The `gbrainio` command exited with an error or printed an answer gbrain could not read. The range it was reading stays open for the next run.',
    fix: 'Run the same `gbrainio tool gmail ...` command by hand to see the error; retry the sync once it works.',
  },
  gbrainio_unsupported: {
    problem: 'This step is not available when mail is read through gbrain.io%s.',
    cause: 'gbrain.io gives search, thread reads and labels; it has no change feed, raw attachment download or delete scan.',
    fix: 'Nothing to fix: sources on `--access gbrainio` read by date window instead. Use a vault-connected source for this step.',
  },
  private_senders_unreadable: {
    problem: 'The private-senders file for this source is missing, unreadable or empty%s.',
    cause: 'The source names a private-senders file, so it refuses to import anything it cannot check against that list.',
    fix: 'Restore the file (one address or @domain per line), or re-add the source without --private-senders-file.',
  },
  creds_env_missing: {
    problem: 'Credential environment variable is not set%s; nothing stored.',
    cause: 'creds set --from-env requires an environment variable that is present and non-empty in this process.',
    fix: `Export a non-empty value into the named environment variable and re-run the same ${credsCli('set')} command (or pipe the value with --stdin).`,
    doc_url: `${CREDS_DOC_BASE}#creds_env_missing`,
  },
  creds_secret_empty: {
    problem: 'Credential secret value is empty, whitespace-only, or multi-line%s; nothing stored.',
    cause: 'creds set fails closed on blank, whitespace-only, control-character, or multi-line values so broken credentials are never saved.',
    fix: `Supply a single-line non-empty secret via --from-env <VAR> or piped --stdin, then re-run the same ${credsCli('set')} command.`,
    doc_url: `${CREDS_DOC_BASE}#creds_secret_empty`,
  },
  creds_stdin_tty: {
    problem: 'Refusing --stdin on an interactive terminal%s; nothing stored.',
    cause: 'Reading a secret from a TTY blocks waiting for input and risks echoing or mis-capturing terminal characters.',
    fix: `Pipe the secret into the same command (printf '%s' "$VAR" | ${credsCli('set', '<provider>', '--account', '<account>', '--stdin')}) or pass --from-env <VAR>.`,
    doc_url: `${CREDS_DOC_BASE}#creds_stdin_tty`,
  },
  creds_input_invalid: {
    problem: 'Invalid credential command arguments%s; nothing stored.',
    cause: 'Secrets must arrive exclusively via --from-env <VAR> or piped --stdin (never as positional arguments), with a valid provider slug and kind.',
    fix: `Run ${credsCli('set', '--help')} and pass exactly one of --from-env <VAR> or --stdin.`,
    doc_url: `${CREDS_DOC_BASE}#creds_input_invalid`,
  },
  creds_key_missing: {
    problem: 'The program wasn\'t started, because this key isn\'t saved:%s.',
    cause: '`gbrain creds run` never starts a program with a variable missing or empty.',
    fix: '%s',
    interpolateFix: true,
    fixDefault: '`gbrain creds list` shows the names of the saved keys.',
    doc_url: `${CREDS_DOC_BASE}#creds_key_missing`,
  },
  creds_key_refused: {
    problem: 'The program wasn\'t started, because it can\'t have this:%s.',
    cause: '`gbrain creds run` gives a program only saved API keys that are switched on and haven\'t expired.',
    fix: '%s',
    interpolateFix: true,
    fixDefault: '`gbrain creds list` shows what is saved.',
    doc_url: `${CREDS_DOC_BASE}#creds_key_refused`,
  },
  creds_already_exists: {
    problem: 'Credential already exists%s; nothing stored.',
    cause: 'Overwriting a stored credential bumps grant_generation and revokes synced device copies on next sync, so overwrite requires explicit --replace.',
    fix: `To overwrite it and bump grant_generation, re-run the same command with --replace: ${credsCli('set', '%s', '--replace', '--from-env', '<VAR>')} (or --stdin).`,
    interpolateFix: true,
    fixDefault: '<provider> --account <account>', // without --account the command means <provider>:default, which can be another key
    doc_url: `${CREDS_DOC_BASE}#creds_already_exists`,
  },
  vault_tracked_by_git: {
    problem: 'Git would commit the file this secret is saved in, or can\'t say%s; nothing stored.',
    cause: 'The GBrain folder is inside a Git checkout, and the file is already tracked or its .gitignore leaves it out. The next commit or push would publish the secret.',
    fix: 'In that folder run `git rm --cached <file>`, make sure a .gitignore covers it, commit, then save again. If Git can\'t say, run `git status` there and fix what it reports. If the file was ever pushed, replace every key in it at its provider.',
    doc_url: `${CREDS_DOC_BASE}#vault_tracked_by_git`,
  },
  vault_key_unavailable: {
    problem: 'The saved keys are encrypted, and GBrain can\'t open them%s. Nothing was changed.',
    cause: 'The machine key is missing or changed, the encrypted file is damaged, or a restored key hasn\'t been accepted yet.',
    fix: 'Run `gbrain custody doctor`; it names what is missing. When your host keeps the machine key as a secret file, put it back there and restart. With a lost machine key, run `gbrain custody machine-key new` and enter the recovery key. On another computer, first restore the backup made with `gbrain custody backup`, then accept `saved-keys` from it.',
    doc_url: `${CREDS_DOC_BASE}#vault_key_unavailable`,
  },
  vault_recovery_unconfirmed: {
    problem: 'The saved keys were not encrypted%s, because no recovery key is confirmed.',
    cause: 'Without a saved recovery key, a lost machine key would make every saved key unreadable for good.',
    fix: 'Run `gbrain custody init --recovery-out <file>`, save that key in two places away from this computer, then run `gbrain custody recovery confirm`. That encrypts the saved keys too.',
    doc_url: `${CREDS_DOC_BASE}#vault_recovery_unconfirmed`,
  },
  onepassword_not_connected: {
    problem: '1Password isn\'t connected%s.',
    cause: 'GBrain has no 1Password token saved.',
    fix: `Make a service account in 1Password that may read one vault, then give its token to ${credsCli('1password', 'connect', '--stdin')}. With a 1Password Connect server of your own, add --server <address> and give it an access token of that server.`,
    doc_url: `${ONEPASSWORD_DOC_BASE}#onepassword_not_connected`,
  },
  onepassword_token_invalid: {
    problem: '1Password doesn\'t accept the token%s. No key was changed or removed.',
    cause: 'The token is incomplete, ran out, was replaced, or its service account or Connect access token was deleted in 1Password.',
    fix: 'Copy the whole token, or make a new service account or Connect access token for the same vault, and connect again with it. When the token comes from a file, put the new one in there instead. Everything that is synced stays as it is.',
    doc_url: `${ONEPASSWORD_DOC_BASE}#onepassword_token_invalid`,
  },
  onepassword_token_file: {
    problem: 'GBrain can\'t take the 1Password token from its file%s. No key was changed or removed.',
    cause: 'The token comes from a file that the host keeps, and that file is missing, holds something else, or other users may open it.',
    fix: `Put the file back at the same path, with only the token in it; GBrain then goes on by itself. Or give it the token another way: ${credsCli('1password', 'connect', '--stdin')}.`,
    doc_url: `${ONEPASSWORD_DOC_BASE}#onepassword_token_file`,
  },
  onepassword_rate_limited: {
    problem: '1Password says that there were too many requests%s. No key was changed or removed.',
    cause: '1Password limits what a service account may read in an hour and an account in a day. Other programs with the same account count too.',
    fix: 'Nothing to do: GBrain tries again by itself, later each time. Try "sync" again in an hour if you don\'t want to wait.',
    doc_url: `${ONEPASSWORD_DOC_BASE}#onepassword_rate_limited`,
  },
  onepassword_unreachable: {
    problem: '1Password can\'t be reached right now%s. No key was changed or removed.',
    cause: 'The network, 1Password or your own Connect server didn\'t answer, or answered with something GBrain doesn\'t know.',
    fix: 'Nothing to do: GBrain tries again by itself. If it stays like this, check your Connect server if you use one, and otherwise this computer\'s internet connection and https://status.1password.com.',
    doc_url: `${ONEPASSWORD_DOC_BASE}#onepassword_unreachable`,
  },
  onepassword_vault_choice: {
    problem: 'Choose the one vault GBrain reads%s. Nothing was saved.',
    cause: 'The token opens several vaults, or none with that name.',
    fix: 'Connect again and name the vault: --vault <name or ID>.',
    doc_url: `${ONEPASSWORD_DOC_BASE}#onepassword_vault_choice`,
  },
  onepassword_vault_other: {
    problem: 'GBrain is connected to another 1Password vault%s. Nothing was changed.',
    cause: 'Keys come from one vault. Changing it silently would mix up which vault a key comes from.',
    fix: 'To go over to another vault or 1Password account, connect with --move: every key stays in use, and so does what you picked to send. To only replace the token, use one that opens the connected vault.',
    doc_url: `${ONEPASSWORD_DOC_BASE}#onepassword_vault_other`,
  },
  onepassword_vault_missing: {
    problem: 'The token can\'t open the 1Password vault%s. No key was changed or removed.',
    cause: 'The vault was deleted, or the token lost its access. Neither counts as "the keys are gone".',
    fix: 'Make a new service account, or a new access token for your Connect server, that opens that vault, and connect again with it. The access of a service account can\'t be changed later, and 1Password\'s built-in vaults (Personal, Private, Employee, the default Shared one) are closed to both.',
    doc_url: `${ONEPASSWORD_DOC_BASE}#onepassword_vault_missing`,
  },
  onepassword_vault_empty: {
    problem: 'The 1Password vault came back empty, although keys were synced from it%s. No key was changed or removed.',
    cause: 'An empty answer can also mean that the token lost its access, so GBrain doesn\'t take it as "everything was deleted".',
    fix: `If you did empty the vault, say so: ${credsCli('1password', 'sync', '--vault-is-empty')}. GBrain then stops using those keys and keeps them for 30 days.`,
    doc_url: `${ONEPASSWORD_DOC_BASE}#onepassword_vault_empty`,
  },
  onepassword_busy: {
    problem: 'Another sync with 1Password is running%s. This one did nothing.',
    cause: 'Two at once could undo each other, and the running one didn\'t finish within half a minute.',
    fix: `Try again in a minute, or look at ${credsCli('1password', 'status')}.`,
    doc_url: `${ONEPASSWORD_DOC_BASE}#onepassword_busy`,
  },
  onepassword_cannot_restore: {
    problem: 'That key can\'t be brought back%s. Nothing was changed.',
    cause: 'GBrain keeps a copy for 30 days after its item was deleted or lost its tag, and never puts it over a key that is in use.',
    fix: `${credsCli('1password', 'status')} lists what can be brought back. If another key has the name now, remove that one first.`,
    doc_url: `${ONEPASSWORD_DOC_BASE}#onepassword_cannot_restore`,
  },
  creds_internal: {
    problem: 'Unexpected credential vault error%s.',
    cause: 'An internal vault error occurred; all error output and any trace file were scrubbed so no secret value is exposed.',
    fix: `Inspect the scrubbed trace file if present, verify permissions on ~/.gbrain/credentials.json (0600), and retry ${credsCli('status', '--json')}.`,
    doc_url: `${CREDS_DOC_BASE}#creds_internal`,
  },
  upstream: {
    problem: 'Google returned an unexpected error%s.',
    cause: 'Transient upstream failure or an unhandled response shape.',
    fix: 'Retry; if it persists, run `gbrain google status --json` and file the output.',
  },
};

/** The code of the CredentialError whose message `text` contains, for a record that kept only the message. */
export function credentialErrorCodeIn(text: string): CredentialErrorCode | null {
  return (Object.keys(CATALOG) as CredentialErrorCode[]).find(code => text.includes(CATALOG[code].problem.split('%s')[0]!)) ?? null;
}

export class CredentialError extends Error {
  readonly code: CredentialErrorCode;
  readonly problem: string;
  readonly cause_text: string;
  readonly fix: string;
  readonly doc_url: string;

  constructor(code: CredentialErrorCode, detail?: string, causeErr?: unknown, fixDetail?: string) {
    const entry = CATALOG[code];
    const problem = entry.problem.includes('%s')
      ? entry.problem.replace('%s', detail ?? '')
      : entry.problem;
    const fix =
      entry.interpolateFix && entry.fix.includes('%s')
        ? entry.fix.replace('%s', () => fixDetail ?? entry.fixDefault ?? detail ?? '')
        : entry.fix;
    super(`${problem} ${fix}`);
    this.name = 'CredentialError';
    this.code = code;
    this.problem = problem;
    this.cause_text = entry.cause;
    this.fix = fix;
    // Per-code doc_url when supplied; otherwise Google's troubleshooting table.
    this.doc_url = entry.doc_url ?? `${DOC_BASE}#troubleshooting`;
    if (causeErr !== undefined) (this as { cause?: unknown }).cause = causeErr;
  }

  /** Structured shape for --json envelopes (Stripe-style five fields). */
  toJSON(): { code: string; problem: string; cause: string; fix: string; doc_url: string } {
    return {
      code: this.code,
      problem: this.problem,
      cause: this.cause_text,
      fix: this.fix,
      doc_url: this.doc_url,
    };
  }

  /** Conversational one-liner, fix first (Elm-style): for stderr. */
  toHuman(): string {
    return `${this.problem}\n  fix: ${this.fix}\n  why: ${this.cause_text}\n  docs: ${this.doc_url}`;
  }
}

export function isCredentialError(e: unknown): e is CredentialError {
  return e instanceof CredentialError;
}
