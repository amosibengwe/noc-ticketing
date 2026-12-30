/* ============================================================
   NOC Desk backend - voice call ICE configuration
   Free Cloudflare STUN (stun.cloudflare.com) plus short-lived
   Cloudflare Realtime TURN credentials generated server-side.
   The Cloudflare API token and TURN key ID live only in
   environment variables:
     CLOUDFLARE_API_TOKEN, CLOUDFLARE_TURN_KEY_ID
   ============================================================ */
'use strict';

const STUN_SERVER = { urls: 'stun:stun.cloudflare.com:3478' };
const TURN_TTL_SECONDS = 3600; // credentials are re-generated hourly
const TURN_CACHE_MS = 50 * 60 * 1000;

let cachedTurn = null; // { iceServers, expiresAt }
let inflight = null;

async function fetchTurnCredentials(env, fetchFn) {
  const token = env.CLOUDFLARE_API_TOKEN;
  const keyId = env.CLOUDFLARE_TURN_KEY_ID;
  if (!token || !keyId) return null;
  const doFetch = fetchFn || fetch;
  const res = await doFetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
  });
  if (!res.ok) throw new Error(`Cloudflare TURN credential request failed with HTTP ${res.status}`);
  const body = await res.json();
  // Current endpoint: iceServers is an array (STUN + TURN entries).
  // Older endpoint returned a single object; accept both shapes.
  const ice = body && body.iceServers;
  const servers = Array.isArray(ice) ? ice : ice ? [ice] : [];
  const usable = servers.filter((s) => s && s.urls);
  if (!usable.length) throw new Error('Cloudflare TURN response did not include ICE servers');
  return usable;
}

async function getIceServers(env = process.env, fetchFn) {
  const servers = [STUN_SERVER];
  let turnConfigured = false;
  if (env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_TURN_KEY_ID) {
    turnConfigured = true;
    try {
      if (cachedTurn && cachedTurn.expiresAt > Date.now()) {
        servers.push(...cachedTurn.iceServers);
      } else {
        if (!inflight) {
          inflight = fetchTurnCredentials(env, fetchFn)
            .then((ice) => {
              cachedTurn = { iceServers: ice, expiresAt: Date.now() + TURN_CACHE_MS };
              return ice;
            })
            .finally(() => { inflight = null; });
        }
        servers.push(...(await inflight));
      }
    } catch (_) {
      // TURN is best-effort: STUN alone still connects peers on open networks.
    }
  }
  return { iceServers: servers, turnConfigured };
}

module.exports = { getIceServers, fetchTurnCredentials, STUN_SERVER };
