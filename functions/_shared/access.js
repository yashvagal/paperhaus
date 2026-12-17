/**
 * Who is signed in (Cloudflare Access), for every Paperhaus API.
 *
 * Access sits in front of the whole app. On paperhaus.pages.dev it hands the app the
 * signed-in email in the cf-access-authenticated-user-email header. Through the custom
 * domain pdf.studiko.app (a proxied CNAME in the studiko.app zone to the Pages project) that
 * header does not reach the app, but the Access token does: the CF_Authorization cookie (and,
 * where Access adds it, the Cf-Access-Jwt-Assertion header). So when the header is missing the
 * token is checked here, the way Cloudflare documents: RS256 signature against the team's
 * published keys, issuer = the team domain, audience = the Paperhaus Access app, not expired.
 *
 * Settings (Pages variables, optional; the defaults are the live ones):
 *   ACCESS_TEAM_DOMAIN  jolly-art-4695.cloudflareaccess.com
 *   ACCESS_AUD          the Paperhaus Access app's audience tag (comma-separated for more than one)
 */

const DEFAULT_TEAM = 'jolly-art-4695.cloudflareaccess.com';
const DEFAULT_AUD =
  'c7151c9b40782d11be2471f949129238dd2e3e277159b9c64b813747cfb6fd2e'; // Access app "Paperhaus"
const SKEW_S = 60;
const KEYS_TTL_MS = 60 * 60 * 1000;

let keyCache = { team: '', at: 0, keys: new Map() };

/** The signed-in email (lowercase), or '' when the request has no valid Access sign-in. */
export async function accessUser(request, env) {
  const header = (
    request.headers.get('cf-access-authenticated-user-email') || ''
  )
    .trim()
    .toLowerCase();
  if (header) return header;
  const token =
    request.headers.get('cf-access-jwt-assertion') ||
    cookie(request, 'CF_Authorization');
  if (!token) return '';
  try {
    const claims = await verifyAccessToken(token, env);
    return claims && typeof claims.email === 'string'
      ? claims.email.trim().toLowerCase()
      : '';
  } catch (err) {
    console.warn(
      'Access token not accepted:',
      String((err && err.message) || err)
    );
    return '';
  }
}

/** Check an Access token. Resolves to its claims, or throws with the reason. */
export async function verifyAccessToken(token, env, now = Date.now()) {
  const team = String((env && env.ACCESS_TEAM_DOMAIN) || DEFAULT_TEAM)
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '');
  const auds = String((env && env.ACCESS_AUD) || DEFAULT_AUD)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const parts = String(token).split('.');
  if (parts.length !== 3) throw new Error('malformed');
  const header = JSON.parse(b64text(parts[0]));
  const claims = JSON.parse(b64text(parts[1]));
  if (header.alg !== 'RS256') throw new Error('alg');
  if (claims.iss !== `https://${team}`) throw new Error('issuer');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.some((a) => auds.includes(a))) throw new Error('audience');
  const t = Math.floor(now / 1000);
  if (typeof claims.exp !== 'number' || claims.exp + SKEW_S < t)
    throw new Error('expired');
  if (typeof claims.nbf === 'number' && claims.nbf - SKEW_S > t)
    throw new Error('not_yet_valid');
  const key = await signingKey(team, header.kid, env);
  if (!key) throw new Error('unknown_key');
  const ok = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    b64bytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  );
  if (!ok) throw new Error('signature');
  return claims;
}

async function signingKey(team, kid, env) {
  const fresh =
    keyCache.team === team && Date.now() - keyCache.at < KEYS_TTL_MS;
  if (fresh && keyCache.keys.has(kid)) return keyCache.keys.get(kid);
  // Unknown kid: Access may have rotated its keys, so fetch them again.
  const url =
    (env && env.ACCESS_CERTS_URL) || `https://${team}/cdn-cgi/access/certs`;
  const r = await fetch(url, { cf: { cacheTtl: 300 } });
  if (!r.ok) throw new Error(`certs_${r.status}`);
  const data = await r.json();
  const keys = new Map();
  for (const jwk of data.keys || []) {
    if (!jwk.kid || jwk.kty !== 'RSA') continue;
    keys.set(
      jwk.kid,
      await crypto.subtle.importKey(
        'jwk',
        { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify']
      )
    );
  }
  keyCache = { team, at: Date.now(), keys };
  return keys.get(kid) || null;
}

/** For tests: forget fetched keys. */
export function resetAccessKeys() {
  keyCache = { team: '', at: 0, keys: new Map() };
}

function cookie(request, name) {
  const all = request.headers.get('cookie') || '';
  for (const part of all.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name)
      return part.slice(i + 1).trim();
  }
  return '';
}

function b64bytes(s) {
  const b = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b + '='.repeat((4 - (b.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function b64text(s) {
  return new TextDecoder().decode(b64bytes(s));
}
