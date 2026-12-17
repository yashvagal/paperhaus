// @vitest-environment node
/**
 * The API's sign-in check (functions/_shared/access.js). Through pdf.studiko.app the Access
 * email header doesn't reach the app, so the Access token is verified instead (Dec 16, 2026).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { accessUser, resetAccessKeys } from '../../functions/_shared/access.js';

const { subtle } = globalThis.crypto;
const env = {
  ACCESS_TEAM_DOMAIN: 'team.example.com',
  ACCESS_AUD: 'AUD1',
  ACCESS_CERTS_URL: 'https://team.example.com/certs',
};
const b64 = (u: string | Uint8Array) => Buffer.from(u).toString('base64url');
type Pair = {
  publicKey: Parameters<typeof subtle.exportKey>[1];
  privateKey: Parameters<typeof subtle.sign>[1];
};

async function setup() {
  const gen = () =>
    subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify']
    );
  const kp = (await gen()) as unknown as Pair;
  const other = (await gen()) as unknown as Pair;
  const jwk = await subtle.exportKey('jwk', kp.publicKey);
  vi.stubGlobal(
    'fetch',
    async () =>
      new Response(
        JSON.stringify({ keys: [{ ...jwk, kid: 'k1', alg: 'RS256' }] })
      )
  );
  const tok = async (claims: object, key = kp.privateKey, kid = 'k1') => {
    const h = b64(JSON.stringify({ alg: 'RS256', kid })),
      p = b64(JSON.stringify(claims));
    const sig = await subtle.sign(
      'RSASSA-PKCS1-v1_5',
      key,
      new TextEncoder().encode(`${h}.${p}`)
    );
    return `${h}.${p}.${b64(new Uint8Array(sig))}`;
  };
  return { tok, other };
}
const now = Math.floor(Date.now() / 1000);
const base = {
  iss: 'https://team.example.com',
  aud: ['AUD1'],
  email: 'Yash@Example.com',
  exp: now + 3600,
  nbf: now,
};
const withCookie = (t: string) =>
  new Request('https://pdf.example.com/api/files', {
    headers: { cookie: `a=1; CF_Authorization=${t}` },
  });

describe('Access sign-in check', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetAccessKeys();
  });

  it('takes the email from a valid Access token (custom domain path)', async () => {
    const { tok } = await setup();
    expect(await accessUser(withCookie(await tok(base)), env)).toBe(
      'yash@example.com'
    );
  });

  it('still takes the header Access adds on paperhaus.pages.dev', async () => {
    const r = new Request('https://x/api/files', {
      headers: { 'cf-access-authenticated-user-email': 'A@b.com' },
    });
    expect(await accessUser(r, env)).toBe('a@b.com');
  });

  it('refuses no sign-in, other apps, other teams, expired, foreign or tampered tokens', async () => {
    const { tok, other } = await setup();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await accessUser(new Request('https://x/api/files'), env)).toBe('');
    expect(
      await accessUser(withCookie(await tok({ ...base, aud: ['OTHER'] })), env)
    ).toBe('');
    expect(
      await accessUser(
        withCookie(
          await tok({ ...base, iss: 'https://evil.cloudflareaccess.com' })
        ),
        env
      )
    ).toBe('');
    expect(
      await accessUser(withCookie(await tok({ ...base, exp: now - 3600 })), env)
    ).toBe('');
    expect(
      await accessUser(withCookie(await tok(base, other.privateKey)), env)
    ).toBe('');
    const good = await tok(base);
    const forged = good.replace(
      /^([^.]+)\.[^.]+\./,
      (_m, h) =>
        `${h}.${b64(JSON.stringify({ ...base, email: 'evil@x.com' }))}.`
    );
    expect(await accessUser(withCookie(forged), env)).toBe('');
    expect(
      await accessUser(
        withCookie(
          `${b64(JSON.stringify({ alg: 'none', kid: 'k1' }))}.${b64(JSON.stringify(base))}.`
        ),
        env
      )
    ).toBe('');
  });
});
