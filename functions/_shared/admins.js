import { accessUser } from './access.js';

/** The Paperhaus owner(s): ADMIN_EMAILS (comma-separated), or yashvagal@gmail.com. */
export function adminEmails(env) {
  return String((env && env.ADMIN_EMAILS) || 'yashvagal@gmail.com')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export async function isAdmin(request, env) {
  const user = await accessUser(request, env);
  return !!user && adminEmails(env).includes(user);
}
