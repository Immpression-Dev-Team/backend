// Sign in with Google / Sign in with Apple for the mobile app.
// Verifies the provider's ID token, then finds or creates the matching user.
import { OAuth2Client } from 'google-auth-library';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import UserModel from '../models/users.js';
import { findUserByEmail, suggestUsername } from '../utils/emailIdentity.js';

// Android ID tokens are issued for the web client; iOS ones for the iOS
// client. GOOGLE_CLIENT_IDS (comma separated) can add more without a code
// change.
const GOOGLE_AUDIENCES = [
  '633936981185-de39dtiqk9rntfsuo9foujo35igfugcs.apps.googleusercontent.com', // web
  '633936981185-rvdeq4f6cic9tjiioudolv8i6f0aps8q.apps.googleusercontent.com', // iOS
  '633936981185-qdf6bk6j2nc938mmbf0ehjid70isadt0.apps.googleusercontent.com', // Android
  ...(process.env.GOOGLE_CLIENT_ID ? [process.env.GOOGLE_CLIENT_ID] : []),
  ...(process.env.GOOGLE_CLIENT_IDS || '').split(',').map((s) => s.trim()).filter(Boolean),
];

const APPLE_AUDIENCES = ['com.immpression.app'];
const APPLE_JWKS = createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys'));

const googleClient = new OAuth2Client();

export async function verifyGoogleIdToken(idToken) {
  const ticket = await googleClient.verifyIdToken({ idToken, audience: GOOGLE_AUDIENCES });
  const p = ticket.getPayload();
  if (!p?.email || p.email_verified === false) throw new Error('Google account email is not verified');
  return { email: p.email.toLowerCase(), name: p.name, picture: p.picture, providerId: p.sub };
}

export async function verifyAppleIdToken(identityToken) {
  const { payload } = await jwtVerify(identityToken, APPLE_JWKS, {
    issuer: 'https://appleid.apple.com',
    audience: APPLE_AUDIENCES,
  });
  return {
    email: typeof payload.email === 'string' ? payload.email.toLowerCase() : null,
    providerId: payload.sub,
  };
}

/**
 * Finds the user for a verified social identity, linking it to an existing
 * account with the same email, or creates a new one.
 * New accounts have no name yet: the app's "Set Up Your Profile" screen
 * asks for a username. Returns { user, isNewUser, suggestedUsername }.
 */
export async function findOrCreateSocialUser({ provider, email, name, picture, providerId }) {
  const idField = provider === 'apple' ? 'appleUserId' : 'googleUserId';
  const flagField = provider === 'apple' ? 'isAppleUser' : 'isGoogleUser';

  let user = providerId ? await UserModel.findOne({ [idField]: providerId }) : null;
  // Same email = same account, whether it was made with a password, Google
  // or Apple.
  if (!user && email) user = await findUserByEmail(email);

  if (user) {
    if (!user.isVerified) {
      // An email sign-up that never confirmed its code: whoever started it
      // hasn't proven they own the address, so drop their password.
      user.password = undefined;
      user.isVerified = true;
    }
    if (providerId && user[idField] !== providerId) user[idField] = providerId;
    if (!user[flagField]) user[flagField] = true;
    if (user.isModified()) await user.save({ validateModifiedOnly: true });
    return { user, isNewUser: !user.name, suggestedUsername: suggestUsername(name, user.email) };
  }

  if (!email) {
    // Apple only omits the email when the account was already created with it.
    const err = new Error('No email was shared with this sign-in.');
    err.status = 400;
    throw err;
  }

  const created = await UserModel.create({
    email,
    ...(picture ? { profilePictureLink: picture } : {}),
    [idField]: providerId,
    [flagField]: true,
    isVerified: true,
  });
  return { user: created, isNewUser: true, suggestedUsername: suggestUsername(name, email) };
}
