/**
 * How recent a sign-in must be for an action that adds a lasting way into the
 * account without proving the current password:
 *
 * - creating an API key on an account with no local password,
 * - setting the account's first local password,
 * - linking a Plex account,
 * - linking an SSO identity,
 * - turning password sign-in back on — local login on, or SSO off while local
 *   login is on — since the password counts for nothing while it is off
 *   (password-sign-in.ts),
 *
 * and for an action that hands over or replaces a credential that signs in:
 *
 * - downloading or restoring a backup (`/api/backup/[filename]`,
 *   `/api/backup/restore`) — a backup holds `User.plexToken` and every Plex
 *   server's access token — and choosing the password backups are encrypted
 *   with (`PUT /api/settings/backup-encryption-password`). Creating one needs
 *   none: the request cannot name a passphrase, so it is the backup the
 *   schedule makes anyway,
 * - adding a Plex server by machine id, whose access token the server looks up
 *   on plex.tv and sends to the URL in the request (`POST /api/servers`),
 * - pointing a media server at a new URL while its stored token stays
 *   (`PUT /api/servers/[id]`), which sends that token to the new URL — a Plex
 *   token signs in, a Jellyfin/Emby key is an admin key,
 * - sending an integration's or the AI provider's stored API key to a new URL
 *   (stored-key-guard.ts),
 * - turning SSO on, or changing its mode or forward-auth user header, which
 *   decide whose identity signs in (`PUT /api/settings/sso`).
 *
 * Each outlives the cookie session that performs it. Logging out and changing
 * the password revoke sessions, not a key, a password or a linked identity, so
 * a stolen cookie must not be enough on its own. The checks close each other's
 * gaps: if only API-key creation asked for a recent sign-in, a stolen cookie
 * could set a first password and then create the key with that password; and
 * because `POST /api/auth/plex/token` signs in with a bare Plex token (stamping
 * a fresh `authenticatedAt`), any route that lets a cookie read a Plex token
 * would pass every check here — a stolen cookie could make a backup with a
 * passphrase of its choosing, download it, sign in with the `plexToken`
 * inside, and create an API key. Asking for a Plex PIN instead of a bare token
 * would not stop that: plex.tv links a PIN to whichever account presents a
 * token (`PUT /api/v2/pins/link`), so the token has to stay out of a stale
 * cookie's reach instead.
 *
 * Every login path goes through `rotateSession()`, which stamps
 * `authenticatedAt` (epoch ms). A session from before that stamp existed has
 * none and reads as not recent. A refusal goes out through `reauthRequired`
 * (reauth.ts), which names the ways to renew it in place — the password,
 * Plex, OIDC or the forward-auth proxy — so nobody has to sign out and back
 * in.
 */
export const RECENT_LOGIN_WINDOW_MS = 15 * 60 * 1000;

export function hasRecentLogin(session: { authenticatedAt?: number }, now = Date.now()): boolean {
  return typeof session.authenticatedAt === "number" && now - session.authenticatedAt <= RECENT_LOGIN_WINDOW_MS;
}
