/**
 * Paperhaus mail: send email from each person's own Gmail (Gmail API, gmail.send scope).
 *
 * Someone signed in to Paperhaus connects their Gmail once (Google sign-in in a popup).
 * Google gives back a refresh token, which is kept in the ESIGN KV namespace encrypted
 * with a key derived from GOOGLE_CLIENT_SECRET, so the KV data alone cannot be used.
 * Paperhaus can then send signing invites, "your turn" notes and notifications as that
 * person, from their own address, without them pressing Send in Gmail.
 *
 * Needs two Pages variables: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (DEPLOY.md, step
 * 3c). Without them, mailConfigured() is false and Paperhaus falls back to opening a
 * Gmail draft, as before. The gmail.send scope can only send; it cannot read mail.
 */

const enc = new TextEncoder();
const dec = new TextDecoder();
export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.send';

// Google's endpoints. MAIL_TEST_BASE (local testing only) points them at a stand-in.
export function googleUrls(env) {
  const t = env && env.MAIL_TEST_BASE;
  return {
    auth: t ? `${t}/auth` : 'https://accounts.google.com/o/oauth2/v2/auth',
    token: t ? `${t}/token` : 'https://oauth2.googleapis.com/token',
    revoke: t ? `${t}/revoke` : 'https://oauth2.googleapis.com/revoke',
    send: t ? `${t}/send` : 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
    upload: t ? `${t}/upload` : 'https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media',
  };
}

export function mailConfigured(env) {
  return !!(env && env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.ESIGN);
}

// ---------------------------------------------------------------- small helpers

export function b64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
}
function unb64(s) {
  const bin = atob(s);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
const b64url = (u8) => b64(u8).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export async function sha256hex(s) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)));
  return [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export function randomHex(n) {
  return [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export const isEmail = (s) => typeof s === 'string' && s.length <= 254 && /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]+$/.test(s);
const oneLine = (s, max = 300) => String(s || '').replace(/[\r\n]+/g, ' ').slice(0, max);

// ---------------------------------------------------------------- encryption at rest

let keyCache = null;
async function mailKey(env) {
  if (keyCache && keyCache.secret === env.GOOGLE_CLIENT_SECRET) return keyCache.key;
  const base = await crypto.subtle.importKey('raw', enc.encode(env.GOOGLE_CLIENT_SECRET), 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('paperhaus-mail-v1'), info: enc.encode('kv') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  keyCache = { secret: env.GOOGLE_CLIENT_SECRET, key };
  return key;
}

export async function lock(env, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await mailKey(env), enc.encode(JSON.stringify(obj))));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return b64(out);
}

export async function unlock(env, s) {
  if (!s) return null;
  try {
    const u = unb64(s);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: u.subarray(0, 12) }, await mailKey(env), u.subarray(12));
    return JSON.parse(dec.decode(pt));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- connected accounts

const userKey = async (email) => `g:${await sha256hex(String(email).toLowerCase())}`;
const tokenKey = async (user, gmail) => `gt:${(await userKey(user)).slice(2, 34)}:${(await sha256hex(String(gmail).toLowerCase())).slice(0, 32)}`;

/**
 * The Gmail accounts a Paperhaus user connected (one person can connect several):
 * { accounts: [{ refresh, gmail, name, at }], primary } or null.
 */
export async function getAccounts(env, user) {
  if (!user) return null;
  const data = await unlock(env, await env.ESIGN.get(await userKey(user)));
  if (!data) return null;
  // First version kept a single account.
  if (data.refresh) return { accounts: [data], primary: data.gmail };
  return data.accounts && data.accounts.length ? data : null;
}

/** One connected account: the one for this address, or the primary one. */
export async function getAccount(env, user, gmail) {
  const all = await getAccounts(env, user);
  if (!all) return null;
  const want = String(gmail || all.primary || '').toLowerCase();
  return all.accounts.find((a) => a.gmail.toLowerCase() === want) || all.accounts[0];
}

/** Add or replace a connected account; a newly connected one becomes the primary. */
export async function saveAccount(env, user, acct) {
  const all = (await getAccounts(env, user)) || { accounts: [], primary: null };
  const rest = all.accounts.filter((a) => a.gmail.toLowerCase() !== acct.gmail.toLowerCase());
  const next = { accounts: [...rest, acct].slice(-10), primary: acct.gmail };
  await env.ESIGN.put(await userKey(user), await lock(env, next));
}

export async function setPrimary(env, user, gmail) {
  const all = await getAccounts(env, user);
  if (!all || !all.accounts.some((a) => a.gmail.toLowerCase() === String(gmail).toLowerCase())) return false;
  all.primary = all.accounts.find((a) => a.gmail.toLowerCase() === String(gmail).toLowerCase()).gmail;
  await env.ESIGN.put(await userKey(user), await lock(env, all));
  return true;
}

/** Forget one account (or all of them when gmail is empty). Returns the removed ones. */
export async function deleteAccount(env, user, gmail) {
  const all = await getAccounts(env, user);
  if (!all) return [];
  const drop = all.accounts.filter((a) => !gmail || a.gmail.toLowerCase() === String(gmail).toLowerCase());
  const keep = all.accounts.filter((a) => !drop.includes(a));
  for (const a of drop) await env.ESIGN.delete(await tokenKey(user, a.gmail));
  if (keep.length) {
    const primary = keep.some((a) => a.gmail === all.primary) ? all.primary : keep[0].gmail;
    await env.ESIGN.put(await userKey(user), await lock(env, { accounts: keep, primary }));
  } else await env.ESIGN.delete(await userKey(user));
  return drop;
}

/** A short-lived Gmail access token for one of this user's accounts, refreshed when needed. */
async function accessToken(env, user, gmail) {
  const acct = await getAccount(env, user, gmail);
  if (!acct || !acct.refresh) throw mailError('gmail_not_connected');
  const cacheKey = await tokenKey(user, acct.gmail);
  const cached = await unlock(env, await env.ESIGN.get(cacheKey));
  if (cached && cached.exp > Date.now() + 60000) return cached;
  const r = await fetch(googleUrls(env).token, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: acct.refresh,
      grant_type: 'refresh_token',
    }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.access_token) {
    // Revoked or expired at Google's end: forget it, so Paperhaus asks to connect again.
    if (data.error === 'invalid_grant') await deleteAccount(env, user, acct.gmail);
    throw mailError(data.error === 'invalid_grant' ? 'gmail_not_connected' : 'gmail_token_failed');
  }
  const tok = { token: data.access_token, exp: Date.now() + (Number(data.expires_in) || 3600) * 1000, gmail: acct.gmail, name: acct.name };
  await env.ESIGN.put(cacheKey, await lock(env, tok), { expirationTtl: Math.max(120, (Number(data.expires_in) || 3600) - 120) });
  return tok;
}

function mailError(code) {
  const e = new Error(code);
  e.code = code;
  return e;
}

// ---------------------------------------------------------------- sending

function encodeHeader(s) {
  s = oneLine(s, 500);
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(enc.encode(s))}?=`;
}
function address(name, email) {
  const n = oneLine(name, 100).replace(/"/g, "'");
  return n ? `${encodeHeader(`"${n}"`)} <${email}>` : `<${email}>`;
}

/**
 * Send a plain-text email from this Paperhaus user's connected Gmail.
 * to: an address or a list; from: which connected Gmail (default: the primary one).
 * Returns { id, threadId, messageId, from }.
 */
export async function sendMail(env, userEmail, { to, subject, text, threadId, inReplyTo, fromName, from }) {
  const list = (Array.isArray(to) ? to : [to]).map((x) => String(x).trim()).filter(Boolean);
  if (!list.length || list.length > 20 || !list.every(isEmail)) throw mailError('bad_recipient');
  const tok = await accessToken(env, userEmail, from);
  // Message-ID on the sender's own domain, so nothing in the headers names Paperhaus.
  const messageId = `<${randomHex(16)}@${tok.gmail.split('@')[1] || 'mail.gmail.com'}>`;
  const body = b64(enc.encode(String(text || '').slice(0, 20000))).replace(/.{1,76}/g, '$&\r\n');
  const headers = [
    `From: ${address(fromName || tok.name, tok.gmail)}`,
    `To: ${list.join(', ')}`,
    `Subject: ${encodeHeader(subject)}`,
    `Message-ID: ${messageId}`,
    ...(inReplyTo ? [`In-Reply-To: ${oneLine(inReplyTo, 200)}`, `References: ${oneLine(inReplyTo, 200)}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
  ];
  const raw = b64url(enc.encode(`${headers.join('\r\n')}\r\n\r\n${body}`));
  const r = await fetch(googleUrls(env).send, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(threadId ? { raw, threadId } : { raw }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = mailError(r.status === 401 || r.status === 403 ? 'gmail_not_allowed' : 'gmail_send_failed');
    e.detail = data.error && data.error.message;
    throw e;
  }
  return { id: data.id, threadId: data.threadId, messageId, from: tok.gmail };
}

/**
 * Send an email with a file attached, from this user's connected Gmail ("Email it").
 * The browser builds the multipart body (a text part and the attachment, base64) with its own
 * boundary; this adds the headers and streams both to Gmail's upload endpoint without reading
 * the file, so a large attachment costs the Worker almost no CPU.
 * body: ReadableStream of the multipart body; length: its size in bytes.
 * Returns { id, threadId, from }.
 */
export const MAX_FILE_MAIL = 26 * 1024 * 1024; // Gmail takes 25 MB of attachments, counted after encoding
export async function sendFileMail(env, userEmail, { to, subject, fromName, from, boundary, body, length }) {
  const list = (Array.isArray(to) ? to : [to]).map((x) => String(x).trim()).filter(Boolean);
  if (!list.length || list.length > 20 || !list.every(isEmail)) throw mailError('bad_recipient');
  if (!/^[A-Za-z0-9_-]{12,70}$/.test(String(boundary || ''))) throw mailError('bad_message');
  if (!(length > 0) || length > MAX_FILE_MAIL) throw mailError('too_big');
  const tok = await accessToken(env, userEmail, from);
  const messageId = `<${randomHex(16)}@${tok.gmail.split('@')[1] || 'mail.gmail.com'}>`;
  const head = enc.encode(
    [
      `From: ${address(fromName || tok.name, tok.gmail)}`,
      `To: ${list.join(', ')}`,
      `Subject: ${encodeHeader(subject)}`,
      `Message-ID: ${messageId}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
    ].join('\r\n') + '\r\n\r\n'
  );
  const total = head.length + length;
  const { readable, writable } = new FixedLengthStream(total);
  const pump = (async () => {
    const w = writable.getWriter();
    await w.write(head);
    w.releaseLock();
    await body.pipeTo(writable);
  })();
  const r = await fetch(googleUrls(env).upload, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok.token}`, 'content-type': 'message/rfc822', 'content-length': String(total) },
    body: readable,
  });
  await pump.catch(() => undefined);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = mailError(r.status === 401 || r.status === 403 ? 'gmail_not_allowed' : r.status === 413 ? 'too_big' : 'gmail_send_failed');
    e.detail = data.error && data.error.message;
    throw e;
  }
  return { id: data.id, threadId: data.threadId, from: tok.gmail };
}

// ---------------------------------------------------------------- per-request mail record

/**
 * What Paperhaus needs to email people about one signing request later, when its sender
 * is not around: the title, names and emails, and each invite's thread. Encrypted.
 */
export async function getRequestMail(env, id) {
  return unlock(env, await env.ESIGN.get(`ml:${id}`));
}

export async function saveRequestMail(env, id, rec, expiration) {
  await env.ESIGN.put(`ml:${id}`, await lock(env, rec), expiration ? { expiration } : undefined);
}
