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
