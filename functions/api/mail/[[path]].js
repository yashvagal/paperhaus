/**
 * Paperhaus mail API: connect a Gmail account and send from it. Behind the Paperhaus
 * sign-in (Cloudflare Access), so every request carries the signed-in person's email.
 *
 *   GET  /api/mail/status          { configured, connected, accounts: [{ gmail, name }], primary }
 *   GET  /api/mail/connect         starts Google sign-in (opened in a popup)
 *   GET  /api/mail/callback        Google sends the person back here
 *   POST /api/mail/disconnect      { gmail } forget that account and revoke it at Google
 *   POST /api/mail/primary         { gmail } send from this account by default
 *   POST /api/mail/send            { to, subject, text, from?, esign?: { id, t, index } }
 *   POST /api/mail/esign           { id, t, title, senderName, notify, remind, from, signers: [{ name, email }] }
 *   POST /api/mail/remind          { id, t, index, link }  remind one signer now (reply in their invite thread)
 *   POST /api/mail/file            "Email it": body is the multipart body (text + attachment) built in the
 *                                  browser; headers x-ph-to, x-ph-subject, x-ph-from, x-ph-boundary (URI-encoded)
 *
 * One person can connect several Gmail accounts and pick which one sends.
 *
 * /api/mail/esign records what Paperhaus needs to email people about a signing request
 * later (functions/api/esign/ sends "signed", "your turn" and "everyone signed" notes).
 * See functions/_shared/gmail.js for how tokens are kept.
 */
import { accessUser } from '../../_shared/access.js';
import {
  scheduleReminders,
  stopReminders,
  sendReminder,
} from '../../_shared/reminders.js';
import {
  GMAIL_SCOPE,
  deleteAccount,
  getAccounts,
  googleUrls,
  getAccount,
  getRequestMail,
  isEmail,
  mailConfigured,
  randomHex,
  saveAccount,
  saveRequestMail,
  sendMail,
  sendFileMail,
  setPrimary,
  sha256hex,
} from '../../_shared/gmail.js';

export async function onRequest(context) {
  const { request, env, params } = context;
  const parts = Array.isArray(params.path)
    ? params.path
    : [params.path].filter(Boolean);
  const action = parts[0] || '';
  const user = await accessUser(request, env);
  if (!user) return json({ error: 'sign_in_required' }, 401);
  if (!mailConfigured(env)) {
    return action === 'status'
      ? json({ configured: false, connected: false })
      : json({ error: 'mail_not_configured' }, 503);
  }
  const url = new URL(request.url);
  const redirectUri = `${url.origin}/api/mail/callback`;
  try {
    if (request.method === 'GET' && action === 'status') {
      const all = await getAccounts(env, user);
      const accounts = all
        ? all.accounts.map((a) => ({ gmail: a.gmail, name: a.name }))
        : [];
      return json({
        configured: true,
        connected: accounts.length > 0,
        accounts,
        primary: all ? all.primary : null,
      });
    }
    if (request.method === 'GET' && action === 'connect') {
      const state = randomHex(16);
      await env.ESIGN.put(`gs:${state}`, JSON.stringify({ user }), {
        expirationTtl: 600,
      });
      const hint = url.searchParams.get('hint');
      const q = new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: `openid email profile ${GMAIL_SCOPE}`,
        access_type: 'offline',
        prompt: 'select_account consent',
        include_granted_scopes: 'true',
        state,
      });
      if (hint && isEmail(hint)) q.set('login_hint', hint);
      return Response.redirect(`${googleUrls(env).auth}?${q}`, 302);
    }
    if (request.method === 'GET' && action === 'callback')
      return await callback(env, url, user, redirectUri);
    if (request.method === 'POST' && action === 'disconnect') {
      const b = await request.json().catch(() => ({}));
      const gone = await deleteAccount(env, user, b.gmail || '');
      for (const a of gone) {
        if (a.refresh)
          await fetch(
            `${googleUrls(env).revoke}?token=${encodeURIComponent(a.refresh)}`,
            { method: 'POST' }
          ).catch(() => undefined);
      }
      return json({ ok: true });
    }
    if (request.method === 'POST' && action === 'primary') {
      const b = await request.json().catch(() => ({}));
      return (await setPrimary(env, user, b.gmail))
        ? json({ ok: true })
        : json({ error: 'not_connected' }, 404);
    }
    if (request.method === 'POST' && action === 'send')
      return await send(request, env, user);
    if (request.method === 'POST' && action === 'file')
      return await sendFile(request, env, user);
    if (request.method === 'POST' && action === 'esign')
      return await esignSetup(request, env, user);
    if (request.method === 'POST' && action === 'remind')
      return await remind(request, env, user);
    return json({ error: 'not_found' }, 404);
  } catch (err) {
    return json(
      {
        error: err.code || 'server_error',
        detail: err.detail || String(err.message || err),
      },
      err.code === 'gmail_not_connected'
        ? 409
        : err.code === 'bad_recipient' || err.code === 'bad_message'
          ? 400
          : err.code === 'too_big'
            ? 413
            : 500
    );
  }
}

async function callback(env, url, user, redirectUri) {
  const state = url.searchParams.get('state') || '';
  const saved = state && (await env.ESIGN.get(`gs:${state}`, 'json'));
  if (state) await env.ESIGN.delete(`gs:${state}`);
  if (!saved || saved.user !== user)
    return page(
      'This sign-in link expired. Close this window and press Connect Gmail again.',
      false
    );
  if (url.searchParams.get('error'))
    return page('Gmail was not connected. You can close this window.', false);
  const r = await fetch(googleUrls(env).token, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: url.searchParams.get('code') || '',
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.refresh_token)
    return page(
      'Google did not allow sending. Close this window and try again.',
      false
    );
  if (
    !String(data.scope || '')
      .split(' ')
      .includes(GMAIL_SCOPE)
  ) {
    return page(
      'Paperhaus needs permission to send email. Try again and tick "Send email on your behalf".',
      false
    );
  }
  // The id_token came straight from Google over TLS, so its claims can be read as is.
  let claims;
  try {
    claims = JSON.parse(
      atob(
        String(data.id_token)
          .split('.')[1]
          .replace(/-/g, '+')
          .replace(/_/g, '/')
      )
    );
  } catch {
    claims = {};
  }
  if (!isEmail(claims.email))
    return page(
      'Could not read which Gmail account this is. Try again.',
      false
    );
  await saveAccount(env, user, {
    refresh: data.refresh_token,
    gmail: claims.email,
    name: claims.name || '',
    at: Date.now(),
  });
  return page(
    `Connected ${claims.email}. You can close this window.`,
    true,
    claims.email
  );
}

function page(message, ok, gmail) {
  const payload = JSON.stringify({
    paperhausGmail: ok ? 'connected' : 'failed',
    gmail: gmail || null,
  });
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Paperhaus</title>
<body style="font-family:system-ui,sans-serif;padding:2rem;background:#fbf1e4;color:#3a2a1f"><p>${message.replace(/</g, '&lt;')}</p>
<script>try{window.opener&&window.opener.postMessage(${payload},location.origin)}catch(e){}${ok ? 'setTimeout(function(){window.close()},800)' : ''}</script>`;
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

async function send(request, env, user) {
  const body = await request.json().catch(() => ({}));
  const subject = String(body.subject || '').slice(0, 300);
  const text = String(body.text || '');
  if (!subject || !text) return json({ error: 'bad_message' }, 400);
  let rec = null;
  let id = '';
  let index = -1;
  if (body.esign) {
    ({ id, index } = body.esign);
    rec = await ownedRequest(env, user, id, body.esign.t);
    if (!rec) return json({ error: 'forbidden' }, 403);
    if (
      !(
        Number.isInteger(index) &&
        index >= 0 &&
        index < rec.mail.signers.length
      )
    )
      return json({ error: 'bad_index' }, 400);
  }
  const from = rec ? rec.mail.gmail : body.from;
  const out = await sendMail(env, user, {
    to: body.to,
    subject,
    text,
    fromName: body.fromName,
    from,
  });
  if (rec) {
    rec.mail.signers[index] = {
      ...rec.mail.signers[index],
      threadId: out.threadId,
      messageId: out.messageId,
      sentAt: Date.now(),
    };
    await saveRequestMail(
      env,
      id,
      rec.mail,
      Math.floor((rec.meta.retainUntil || rec.meta.expires) / 1000)
    );
  }
  return json({ ok: true, threadId: out.threadId, sentAt: Date.now() });
}

async function sendFile(request, env, user) {
  const h = (k) => {
    try {
      return decodeURIComponent(request.headers.get(k) || '');
    } catch {
      return '';
    }
  };
  const length = Number(request.headers.get('content-length') || 0);
  if (!request.body || !length) return json({ error: 'bad_message' }, 400);
  const subject = h('x-ph-subject').slice(0, 300) || 'A file for you';
  const to = h('x-ph-to')
    .split(/[,;\s]+/)
    .filter(Boolean);
  const out = await sendFileMail(env, user, {
    to,
    subject,
    from: h('x-ph-from') || undefined,
    boundary: h('x-ph-boundary'),
    body: request.body,
    length,
  });
  return json({
    ok: true,
    from: out.from,
    threadId: out.threadId,
    sentAt: Date.now(),
  });
}

async function esignSetup(request, env, user) {
  const b = await request.json().catch(() => ({}));
  const meta = b.id && (await env.ESIGN.get(`m:${b.id}`, 'json'));
  if (
    !meta ||
    meta.sender !== user ||
    meta.senderToken !== (await sha256hex(String(b.t || '')))
  )
    return json({ error: 'forbidden' }, 403);
  const signers = Array.isArray(b.signers) ? b.signers.slice(0, meta.n) : [];
  if (signers.length !== meta.n || !signers.every((s) => isEmail(s.email)))
    return json({ error: 'bad_signers' }, 400);
  const acct = await getAccount(env, user, b.from);
  if (!acct) return json({ error: 'gmail_not_connected' }, 409);
  const rec = {
    title: String(b.title || 'your document').slice(0, 200),
    senderName: String(b.senderName || '').slice(0, 100),
    notify: b.notify !== false,
    remind: b.remind !== false,
    notifyTo: user,
    gmail: acct ? acct.gmail : null,
    ordered: !!meta.ordered,
    signers: signers.map((s) => ({
      name: String(s.name || '').slice(0, 100),
      email: s.email,
      me: !!s.me,
    })),
  };
  // Keep what Paperhaus already knows about each invite (threads, reminders sent) when this is
  // called again, say from the Send button.
  const old = await getRequestMail(env, b.id);
  if (old && Array.isArray(old.signers)) {
    rec.signers = rec.signers.map((s, i) => {
      const o = old.signers[i];
      return o && o.email === s.email ? { ...o, ...s } : s;
    });
  }
  await saveRequestMail(
    env,
    b.id,
    rec,
    Math.floor((meta.retainUntil || meta.expires) / 1000)
  );
  if (rec.remind && meta.status === 'out')
    await scheduleReminders(env, b.id, meta);
  else if (!rec.remind) await stopReminders(env, b.id);
  return json({ ok: true });
}

/** Remind one signer now. The link is the sender's own copy (the server can't make one). */
async function remind(request, env, user) {
  const b = await request.json().catch(() => ({}));
  const rec = await ownedRequest(env, user, b.id, b.t);
  if (!rec) return json({ error: 'forbidden' }, 403);
  const i = b.index;
  if (!(Number.isInteger(i) && i >= 0 && i < rec.mail.signers.length))
    return json({ error: 'bad_index' }, 400);
  if (rec.meta.status !== 'out' || Date.now() > rec.meta.expires)
    return json({ error: 'closed' }, 409);
  if ((await env.ESIGN.list({ prefix: `s:${b.id}:${i}` })).keys.length)
    return json({ error: 'already_signed' }, 409);
  const origin = new URL(request.url).origin;
  const link =
    typeof b.link === 'string' &&
    b.link.startsWith(`${origin}/sign-request`) &&
    b.link.length < 600
      ? b.link
      : '';
  const at = await sendReminder(env, rec.meta, rec.mail, i, link);
  await saveRequestMail(
    env,
    b.id,
    rec.mail,
    Math.floor((rec.meta.retainUntil || rec.meta.expires) / 1000)
  );
  return json({ ok: true, at });
}

/** The signing request, if this signed-in person sent it and holds its sender token. */
async function ownedRequest(env, user, id, t) {
  if (!/^[A-Za-z0-9_-]{8,40}$/.test(String(id || ''))) return null;
  const meta = await env.ESIGN.get(`m:${id}`, 'json');
  if (
    !meta ||
    meta.sender !== user ||
    meta.senderToken !== (await sha256hex(String(t || '')))
  )
    return null;
  const mail = await getRequestMail(env, id);
  return mail ? { meta, mail } : null;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  });
}
