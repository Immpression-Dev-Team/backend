// One account per email address, whichever way someone signs in
// (email + password, Google or Apple).
import UserModel from '../models/users.js';

export const normalizeEmail = (email) =>
  typeof email === 'string' ? email.trim().toLowerCase() : email;

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Finds the user for an email regardless of letter case. New accounts are
 * stored lowercase; older ones may not be, so fall back to a
 * case-insensitive match.
 */
export async function findUserByEmail(email, { withPassword = false } = {}) {
  const normalized = normalizeEmail(email);
  if (!normalized) return null;
  const select = withPassword ? '+password' : '';
  const exact = await UserModel.findOne({ email: normalized }).select(select);
  if (exact) return exact;
  return UserModel.findOne({
    email: new RegExp(`^${escapeRegex(normalized)}$`, 'i'),
  }).select(select);
}

// Accounts created through Google/Apple have no password (older Google
// accounts have a placeholder that was never hashed).
export const hasUsablePassword = (user) =>
  typeof user?.password === 'string' && user.password.startsWith('$2');

// "Google", "Apple" or "Google or Apple" for messages.
export function socialProviderLabel(user) {
  const names = [user?.isGoogleUser && 'Google', user?.isAppleUser && 'Apple'].filter(Boolean);
  return names.join(' or ') || 'Google or Apple';
}

// ---- Usernames (stored in `name`, shown as the artist/profile name) ----
export const USERNAME_RULE = /^[A-Za-z0-9._]{4,30}$/;
export const USERNAME_HINT = '4–30 characters: letters, numbers, periods and underscores.';

// Someone else already using this name, ignoring letter case.
export async function isUsernameTaken(username, excludeUserId) {
  const query = { name: new RegExp(`^${escapeRegex(username)}$`, 'i') };
  if (excludeUserId) query._id = { $ne: excludeUserId };
  return !!(await UserModel.exists(query));
}

// "John Smith" / "john.smith@gmail.com" -> "johnsmith" (a starting point
// for the username field; availability is checked separately).
export function suggestUsername(name, email) {
  const clean = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9._]/g, '');
  let u = clean(name);
  if (u.length < 4) u = clean(String(email || '').split('@')[0]);
  if (u.length < 4) return '';
  return u.slice(0, 30);
}
