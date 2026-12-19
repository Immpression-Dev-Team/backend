// Import the Express framework
import express from 'express';
import bcrypt from 'bcrypt';
import crypto from 'crypto';

// Import bcryptjs for password hashing and comparison
// import bcrypt from "bcryptjs";

// Import the Mongoose library for MongoDB
import mongoose from 'mongoose';

// Destructure the compare function from bcrypt
const { compare, hash } = bcrypt;

// Import the user model
import UserModel from '../../models/users.js';
import ImageModel from '../../models/images.js';

// Import utility functions for authentication
import {
  setAuthCookies,
  generateAuthToken,
  otpRateLimiter,
  isValidEmail,
  validatePassword,
} from '../../utils/authUtils.js';

import { isUserAuthorized } from '../../utils/authUtils.js';

// Import dotenv
import dotenv from 'dotenv';
// Load environment variables from the .env file
dotenv.config();

import cloudinary from 'cloudinary';

import {
  normalizeEmail,
  findUserByEmail,
  hasUsablePassword,
  socialProviderLabel,
  USERNAME_RULE,
  USERNAME_HINT,
  isUsernameTaken,
} from '../../utils/emailIdentity.js';
import {
  verifyGoogleIdToken,
  verifyAppleIdToken,
  findOrCreateSocialUser,
} from '../../services/socialAuth.js';
import OTP from '../../models/otp.js';
import ProfileViewModel from '../../models/profile-views.js';
import { generateOtpEmailTemplate, generatePasswordResetEmailTemplate } from '../../utils/email.js';
import sendEmail from '../../services/email.js';
import { notifyAdmins } from '../../services/adminNotify.js';

cloudinary.v2.config({
  cloud_name: process.env.CLOUDINARY_CLOUD,
  api_key: process.env.CLOUDINARY_API,
  api_secret: process.env.CLOUDINARY_SECRET,
});

// helper
const isValidUSZip = (z) => /^\d{5}(-\d{4})?$/.test(z || '');

// Create a new Express router
const router = express.Router();

// Route for OTP request
router.post('/request-otp', otpRateLimiter, async (request, response) => {
  try {
    const { password } = request.body;
    const email = normalizeEmail(request.body.email);

    if (!email || !isValidEmail(email)) {
      return response
        .status(401)
        .json({ success: false, message: 'Invalid Email Address' });
    }

    if (!password) {
      return response
        .status(401)
        .json({ success: false, message: 'Please input password' });
    }

    const existingUser = await findUserByEmail(email, { withPassword: true });
    if (existingUser?.isVerified) {
      // Same email = same account. Accounts made with Google/Apple can add a
      // password through "Forgot Password".
      const message = hasUsablePassword(existingUser)
        ? 'Email already registered. Please Login.'
        : `This email is already registered with ${socialProviderLabel(existingUser)}. Sign in with ${socialProviderLabel(existingUser)}, or use "Forgot Password" to add a password to that account.`;
      return response.status(409).json({ success: false, message });
    }

    const otp = Math.floor(1000 + Math.random() * 9000).toString();
    const saltRounds = 10;
    const hashedOtp = await bcrypt.hash(otp, saltRounds);

    await OTP.findOneAndUpdate(
      { email },
      { codeHash: hashedOtp, createdAt: new Date(), verified: false },
      { upsert: true }
    );

    const html = generateOtpEmailTemplate(otp, email);
    await sendEmail(email, 'Registration OTP', html);

    const hashedPassword = await bcrypt.hash(password, saltRounds);
    if (!existingUser) {
      await UserModel.create({
        email,
        password: hashedPassword,
        isGoogleUser: false, // Explicitly set to false for email/password users
      });
    } else {
      // Unverified sign-up restarted: use the password from this attempt.
      existingUser.password = hashedPassword;
      await existingUser.save({ validateModifiedOnly: true });
    }

    return response.status(200).json({
      success: true,
      message: 'OTP sent successfully',
    });
  } catch (error) {
    console.log('OTP request failed', error);
    return response.status(500).json({
      success: false,
      message: 'OTP request failed',
      details: error?.message,
    });
  }
});

router.post('/verify-otp', async (request, response) => {
  try {
    const { otp } = request.body;
    const email = normalizeEmail(request.body.email);

    if (!email || !otp) {
      return response
        .status(401)
        .json({ success: false, message: 'Provide Email and OTP' });
    }

    const otpRecord = await OTP.findOne({ email });

    if (!otpRecord) {
      return response
        .status(401)
        .json({ success: false, message: 'Invalid Request - Not Found' });
    }

    const isOtpCorrect = await bcrypt.compare(otp, otpRecord.codeHash);

    if (!isOtpCorrect) {
      return response
        .status(400)
        .json({ success: false, message: 'Invalid OTP' });
    }

    const user = await findUserByEmail(email);
    if (!user) {
      return response
        .status(404)
        .json({ success: false, message: 'User not found' });
    }

    otpRecord.verified = true;
    user.isVerified = true;
    await user.save();
    await otpRecord.save();

    await OTP.deleteOne({ email });

    response.status(200).json({
      success: true,
      message: 'OTP verified successfully',
      email,
    });
  } catch (error) {
    console.error('OTP verification failed', error);
    return response
      .status(500)
      .json({ success: false, error: 'Internal Server Error' });
  }
});

// Route to fcomplete user signup
router.post('/signup', async (request, response) => {
  try {
    const { name } = request.body;
    const email = normalizeEmail(request.body.email);

    // Validate input
    if (!name || !email) {
      return response
        .status(400)
        .json({ success: false, error: 'Please provide all credentials' });
    }

    // Check if user already exists
    const existingUser = await findUserByEmail(email);
    if (!existingUser) {
      return response
        .status(404)
        .json({ success: false, error: 'User not found' });
    }

    existingUser.name = name;

    await existingUser.save();

    // Notify admins of new signup (fire-and-forget)
    notifyAdmins("newSignup", { name: existingUser.name, email: existingUser.email });

    // Return success response
    return response.status(201).json({
      success: true,
      message: 'Signup successful',
      user: {
        id: existingUser._id,
        name: existingUser.name,
        email: existingUser.email,
      },
    });
  } catch (error) {
    if (error instanceof mongoose.Error.ValidationError) {
      for (const field in error.errors) {
        const message = error.errors[field].message;
        return response.status(400).json({ success: false, error: message });
      }
    }

    console.error('Signup error:', error);
    response
      .status(500)
      .json({ success: false, error: 'Internal Server Error' });
  }
});

// Route for user login
router.post('/login', async (request, response) => {
  try {
    const { password } = request.body;
    const email = normalizeEmail(request.body.email);

    if (!email || !password) {
      return response
        .status(400)
        .json({ success: false, error: 'Email and password are required' });
    }

    const user = await findUserByEmail(email, { withPassword: true });

    if (!user) {
      return response
        .status(404)
        .json({ success: false, error: 'User not found' });
    }

    if (!hasUsablePassword(user)) {
      const via = socialProviderLabel(user);
      return response.status(401).json({
        success: false,
        error: `This account uses ${via} sign-in. Continue with ${via}, or use "Forgot Password" to add a password.`,
      });
    }

    const isPasswordCorrect = await bcrypt.compare(password, user.password);

    if (!isPasswordCorrect) {
      return response
        .status(401)
        .json({ success: false, error: 'Incorrect password' });
    }

    const authToken = generateAuthToken(user._id);

    setAuthCookies(response, authToken);

    response.status(200).json({
      success: true,
      message: 'Login successful',
      token: authToken,
      user: { user },
    });
  } catch (error) {
    console.error(error);
    response
      .status(500)
      .json({ success: false, error: 'Internal Server Error' });
  }
});

// Route for user logout
router.post('/logout', (request, response) => {
  try {
    setAuthCookies(response, '');

    response
      .status(200)
      .json({ success: true, message: 'User logged out successfully' });
  } catch (error) {
    console.error(error);
    response
      .status(500)
      .json({ success: false, error: 'Internal Server Error' });
  }
});

// --- in /get-profile include zipcode ---
router.get('/get-profile', isUserAuthorized, async (request, response) => {
  try {
    const userId = request.user._id;
    const user = await UserModel.findById(userId, [
      'name',
      'email',
      'views',
      'isGoogleUser',
      'zipcode',            // ✅ include
    ]);

    if (!user) {
      return response.status(404).json({ success: false, error: 'User not found' });
    }

    response.status(200).json({
      success: true,
      user: {
        name: user.name,
        email: user.email,
        views: user.views,
        isGoogleUser: user.isGoogleUser,
        zipcode: user.zipcode,   // ✅ include
      },
    });
  } catch (error) {
    console.error('Error fetching profile:', error);
    response.status(500).json({ success: false, error: 'Internal Server Error' });
  }
});

// Route to get all users' profile pictures, bio, and artist type
router.get('/all-profile-pictures', async (request, response) => {
  try {
    // All users, regardless of artist status or whether they have art for sale
    const users = await UserModel.find(
      {},
      {
        name: 1,
        email: 1,
        profilePictureLink: 1,
        bio: 1,
        artistType: 1,
        accountType: 1,
        userId: 1,
      }
    );

    // Check if any users exist in the database
    if (!users || users.length === 0) {
      return response
        .status(404)
        .json({ success: false, error: 'No users found' });
    }

    // Filter out users who do not have a profile picture link (optional)
    const usersWithProfilePictures = users.filter(
      (user) => user.profilePictureLink
    );

    // Respond with the list of users and their profile picture links, bio, and artist type
    response.status(200).json({
      success: true,
      users: usersWithProfilePictures,
    });
  } catch (error) {
    console.error(error);
    response
      .status(500)
      .json({ success: false, error: 'Internal Server Error' });
  }
});

// Route for adding/updating profile picture
router.post('/profile-picture', async (request, response) => {
  try {
    const { userId, profilePictureLink } = request.body;
    console.log(profilePictureLink);

    if (!userId || !profilePictureLink) {
      return response.status(400).json({
        success: false,
        error: 'User ID and profile picture link are required',
      });
    }

    const user = await UserModel.findById(userId);

    if (!user) {
      return response
        .status(404)
        .json({ success: false, error: 'User not found' });
    }

    // Update the user's profile picture link
    user.profilePictureLink = profilePictureLink;
    await user.save();

    response.status(200).json({
      success: true,
      message: 'Profile picture updated successfully',
      user,
    });
  } catch (error) {
    console.error(error);
    response
      .status(500)
      .json({ success: false, error: 'Internal Server Error' });
  }
});

// Route to get the user's profile picture based on userId
router.get('/profile-picture/:userId', async (request, response) => {
  try {
    const { userId } = request.params;
    console.log(`Received request for profile picture of userId: ${userId}`);

    const user = await UserModel.findById(userId);

    if (!user) {
      console.warn(`User with ID ${userId} not found.`);
      return response
        .status(404)
        .json({ success: false, error: 'User not found' });
    }

    if (!user.profilePictureLink) {
      console.warn(`User ${userId} has no profile picture.`);
      return response
        .status(404)
        .json({ success: false, error: 'Profile picture not found' });
    }

    console.log(
      `Returning profile picture for user ${userId}: ${user.profilePictureLink}`
    );

    response.status(200).json({
      success: true,
      profilePictureLink: user.profilePictureLink,
    });
  } catch (error) {
    console.error('Error fetching profile picture:', error);
    response
      .status(500)
      .json({ success: false, error: 'Internal Server Error' });
  }
});

// Route for updating profile picture
router.put('/profile-picture', async (request, response) => {
  try {
    const { userId, profilePictureLink } = request.body;

    // Check if userId and profilePictureLink are provided
    if (!userId || !profilePictureLink) {
      return response.status(400).json({
        success: false,
        error: 'User ID and profile picture link are required',
      });
    }

    // Find the user by userId
    const user = await UserModel.findById(userId);

    if (!user) {
      return response.status(404).json({
        success: false,
        error: 'User not found',
      });
    }

    // Update the user's profile picture link
    user.profilePictureLink = profilePictureLink;
    await user.save();

    response.status(200).json({
      success: true,
      message: 'Profile picture updated successfully',
      user,
    });
  } catch (error) {
    console.error(error);
    response.status(500).json({
      success: false,
      error: 'Internal Server Error',
    });
  }
});

// Route for deleting profile picture
// Update delete-profile-picture route
router.post('/delete-profile-picture', async (req, res) => {
  const { public_id } = req.body;
  console.log('DELETING', public_id);

  try {
    const result = await cloudinary.v2.api.delete_resources(
      [`artists/${public_id}`],
      {
        type: 'upload',
        resource_type: 'image',
      }
    );

    if (result.deleted[public_id] === 'deleted') {
      console.log(`Image ${public_id} deleted successfully`);
      res.json({ success: true });
    } else {
      res.status(500).json({
        success: false,
        message: 'Image not found or already deleted in Cloudinary',
      });
    }
  } catch (error) {
    console.error('Error deleting image:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to delete image',
      error,
    });
  }
});

// Endpoint to set or update the user's bio
router.put('/set-bio', isUserAuthorized, async (request, response) => {
  try {
    const { bio } = request.body;
    const userId = request.user._id; // Retrieve the authenticated user's ID

    // Check if the bio is provided
    if (!bio) {
      return response.status(400).json({
        success: false,
        error: 'Bio is required',
      });
    }

    // Find the user by userId and update the bio
    const user = await UserModel.findByIdAndUpdate(
      userId,
      { bio },
      { new: true }
    );

    if (!user) {
      return response.status(404).json({
        success: false,
        error: 'User not found',
      });
    }

    response.status(200).json({
      success: true,
      message: 'Bio updated successfully',
      bio: user.bio,
    });
  } catch (error) {
    console.error('Error updating bio:', error);
    response.status(500).json({
      success: false,
      error: 'Internal Server Error',
    });
  }
});

// Endpoint to get the user's bio
router.get('/get-bio', isUserAuthorized, async (request, response) => {
  try {
    const userId = request.user._id; // Retrieve the authenticated user's ID

    // Find the user by userId
    const user = await UserModel.findById(userId);

    if (!user) {
      return response.status(404).json({
        success: false,
        error: 'User not found',
      });
    }

    response.status(200).json({
      success: true,
      bio: user.bio || 'No bio available',
    });
  } catch (error) {
    console.error('Error fetching bio:', error);
    response.status(500).json({
      success: false,
      error: 'Internal Server Error',
    });
  }
});

// Endpoint to set or update the user's artist type
router.put('/set-artist-type', isUserAuthorized, async (request, response) => {
  try {
    const { artistType } = request.body;
    const userId = request.user._id; // Retrieve the authenticated user's ID

    // Check if the artistType is provided
    if (!artistType) {
      return response.status(400).json({
        success: false,
        error: 'Artist type is required',
      });
    }

    // Find the user by userId
    const user = await UserModel.findById(userId);

    if (!user) {
      return response.status(404).json({
        success: false,
        error: 'User not found',
      });
    }

    // Update the user's artist type
    user.artistType = artistType;
    await user.save();

    response.status(200).json({
      success: true,
      message: 'Artist type updated successfully',
      artistType: user.artistType,
    });
  } catch (error) {
    console.error('Error updating artist type:', error);
    response.status(500).json({
      success: false,
      error: 'Internal Server Error',
    });
  }
});

// Endpoint to set or update the user's art type (art-lover)
router.put(
  '/set-art-categories',
  isUserAuthorized,
  async (request, response) => {
    const userId = request.user.id;
    console.log('reqqq', request.body);

    try {
      const user = await UserModel.findById(userId);

      if (!user) {
        return response.status(404).json({ message: 'User not found' });
      }

      user.artCategories = request.body;
      await user.save();

      // Make sure to return a proper success response
      response.status(200).json({
        success: true,
        message: 'Art categories updated successfully',
      });
    } catch (error) {
      console.error(error);

      // Return a clear error response
      return response.status(400).json({
        success: false,
        message: 'Failed to update art categories',
        error: error.message, // Include the error message for debugging
      });
    }
  }
);

// Endpoint to get the user's artist type
router.get('/get-artist-type', isUserAuthorized, async (request, response) => {
  try {
    const userId = request.user._id; // Retrieve the authenticated user's ID

    // Find the user by userId
    const user = await UserModel.findById(userId);

    if (!user) {
      return response.status(404).json({
        success: false,
        error: 'User not found',
      });
    }

    response.status(200).json({
      success: true,
      artistType: user.artistType,
    });
  } catch (error) {
    console.error('Error fetching artist type:', error);
    response.status(500).json({
      success: false,
      error: 'Internal Server Error',
    });
  }
});

router.patch('/profile/increment-views/:id', async (req, res) => {
  try {
    const { id } = req.params;

    // Validate the ID parameter
    if (!id || typeof id !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'Invalid or missing user ID',
      });
    }

    // Find user by ID and increment view count
    const updatedUser = await UserModel.findByIdAndUpdate(
      id,
      { $inc: { views: 1 } },
      { new: true, runValidators: true } // Return the updated document with validators
    );

    if (!updatedUser) {
      return res.status(404).json({
        success: false,
        error: 'User not found',
      });
    }

    // Return success response
    res.status(200).json({
      success: true,
      message: 'View count incremented successfully',
      user: {
        id: updatedUser._id,
        views: updatedUser.views,
      },
    });
  } catch (error) {
    console.error('Error incrementing views:', error.message);
    res.status(500).json({
      success: false,
      error: 'Internal Server Error',
    });
  }
});

router.post('/profile/:id/unique-views', isUserAuthorized, async (req, res) => {
  try {
    const viewerId = req.user._id;
    const profileId = req.params.id;

    if (!mongoose.Types.ObjectId.isValid(profileId)) {
      return res.status(400).json({ success: false, error: 'Invalid profile ID' });
    }

    // Don't count views on your own profile
    if (viewerId.toString() === profileId.toString()) {
      return res.json({ success: true, selfView: true });
    }

    const alreadyViewed = await ProfileViewModel.findOne({ viewerId, profileId });
    if (alreadyViewed) {
      return res.json({ success: true, viewed: true });
    }

    await ProfileViewModel.create({ viewerId, profileId });
    const updatedUser = await UserModel.findByIdAndUpdate(
      profileId,
      { $inc: { views: 1 } },
      { new: true }
    );

    res.json({ success: true, viewed: false, recorded: true, views: updatedUser?.views });
  } catch (error) {
    console.error('Error recording profile view:', error);
    res.status(500).json({ success: false, error: 'Internal Server Error' });
  }
});

router.get('/get-views', async (req, res) => {
  try {
    const userId = req.user.id; // Assuming your middleware sets req.user.id based on the token
    const user = await UserModel.findById(userId);

    if (!user) {
      return res.status(404).json({
        success: false,
        error: 'User not found',
      });
    }

    res.status(200).json({
      success: true,
      views: user.views, // Return the views count from the user document
    });
  } catch (error) {
    console.error('Error fetching views:', error.message);
    res.status(500).json({
      success: false,
      error: 'Internal Server Error',
    });
  }
});

// Endpoint to update accountType
router.post('/accountType', isUserAuthorized, async (req, res) => {
  const userId = req.user.id;
  const { accountType } = req.body;

  try {
    const user = await UserModel.findById(userId);

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    user.accountType = accountType;
    await user.save();

    res.status(200).json({ success: true, accountType });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to update account type',
      error,
    });
  }
});

// Route for deleting a user account
router.delete('/delete-account', isUserAuthorized, async (req, res) => {
  try {
    const userId = req.user._id; // Get the authenticated user's ID

    // Find and delete the user from the database
    const user = await UserModel.findByIdAndDelete(userId);

    if (!user) {
      return res.status(404).json({
        success: false,
        error: 'User not found',
      });
    }

    console.log(`User ${userId} deleted from the database.`);

    res.status(200).json({
      success: true,
      message: 'User account deleted successfully',
    });
  } catch (error) {
    console.error('Error deleting user account:', error);
    res.status(500).json({
      success: false,
      error: 'Internal Server Error',
    });
  }
});

// PUT /update-profile
// Updates allowed profile fields with validation + uniqueness checks
router.put('/update-profile', isUserAuthorized, async (req, res) => {
  try {
    const userId = req.user._id;
    const updates = req.body;

    // Only allow these fields
    const allowedUpdates = [
      'name',
      'email',
      'bio',
      'artistType',
      'accountType',
      'artCategories',
      'profilePictureLink',
      'zipcode', // ✅ newly allowed
    ];

    // Validate allowed fields
    const isValidOperation = Object.keys(updates).every((k) =>
      allowedUpdates.includes(k)
    );
    if (!isValidOperation) {
      return res.status(400).json({
        success: false,
        error:
          'Invalid updates! Only name, email, bio, artistType, accountType, artCategories, profilePictureLink, and zipcode can be updated',
      });
    }

    // ---- Field-level validations ----
    // Email format + uniqueness
    if (updates.email) {
      const emailRegex = /^\w+(\.\w+)*@\w+([\-]?\w+)*(\.\w{2,3})+$/;
      if (!emailRegex.test(updates.email)) {
        return res
          .status(400)
          .json({ success: false, error: 'Invalid email address format' });
      }
      updates.email = normalizeEmail(updates.email);
      const existing = await findUserByEmail(updates.email);
      if (existing && existing._id.toString() !== userId.toString()) {
        return res
          .status(400)
          .json({ success: false, error: 'Email already in use by another account' });
      }
    }

    // Name length
    if (typeof updates.name === 'string') {
      if (updates.name.length < 4 || updates.name.length > 30) {
        return res.status(400).json({
          success: false,
          error: 'Name must be between 4 and 30 characters',
        });
      }
      // Names double as usernames: a new one must not belong to someone
      // else. (Existing duplicates are left alone unless the name changes.)
      const current = await UserModel.findById(userId).select('name').lean();
      const changed = (current?.name || '').toLowerCase() !== updates.name.trim().toLowerCase();
      if (changed && (await isUsernameTaken(updates.name.trim(), userId))) {
        return res.status(409).json({ success: false, error: 'That name is taken.' });
      }
    }

    // Bio length
    if (typeof updates.bio === 'string' && updates.bio.length > 500) {
      return res.status(400).json({
        success: false,
        error: 'Bio must be less than 500 characters',
      });
    }

    // Zip code (US 5-digit or ZIP+4). Store as string to keep leading zeros.
    if (typeof updates.zipcode === 'string') {
      const zipOk = /^\d{5}(-\d{4})?$/.test(updates.zipcode);
      if (!zipOk) {
        return res.status(400).json({
          success: false,
          error: 'Invalid ZIP. Use 5 digits or ZIP+4 (e.g., 94107 or 94107-1234).',
        });
      }
      // sanitize (trim spaces)
      updates.zipcode = updates.zipcode.trim();
    }

    // ---- Perform update ----
    const user = await UserModel.findByIdAndUpdate(userId, updates, {
      new: true,
      runValidators: true,
      // select is ignored in findByIdAndUpdate options; we sanitize below
    }).select('-password -resetPasswordToken -resetPasswordExpires');

    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    // Sanitize response again (defense in depth)
    const safeUser = user.toObject();
    delete safeUser.password;
    delete safeUser.resetPasswordToken;
    delete safeUser.resetPasswordExpires;

    return res.status(200).json({
      success: true,
      message: 'Profile updated successfully',
      user: safeUser,
    });
  } catch (error) {
    // Handle Mongoose validation errors cleanly
    if (error instanceof mongoose.Error.ValidationError) {
      const messages = Object.values(error.errors).map((e) => e.message);
      return res.status(400).json({
        success: false,
        error: messages.join(', '),
      });
    }
    console.error('Error updating profile:', error);
    return res.status(500).json({ success: false, error: 'Internal Server Error' });
  }
});

router.patch('/update-password', isUserAuthorized, async (req, res) => {
  try {
    const userId = req.user.id;

    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        error: 'Current password and new password are required',
      });
    }

    const user = await UserModel.findById(userId).select('+password');

    const isPasswordCorrect = await bcrypt.compare(
      currentPassword,
      user.password
    );

    if (!isPasswordCorrect) {
      return res.status(401).json({
        success: false,
        error: 'Incorrect current password.',
      });
    }

    const passwordValidation = validatePassword(newPassword);
    if (!passwordValidation.valid) {
      return res.status(400).json({
        success: false,
        error: passwordValidation.message,
      });
    }

    const salt = await bcrypt.genSalt(10);
    user.password = await bcrypt.hash(newPassword, salt);
    await user.save();

    res.clearCookie('auth-token', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: process.env.NODE_ENV === 'production' ? 'strict' : 'lax',
    });

    return res.status(200).json({
      success: true,
      message:
        'Password updated successfully. Please log in with your new password.',
    });
  } catch (error) {
    console.error('Error updating password:', error);
    return res
      .status(500)
      .json({ success: false, error: 'Internal Server Error' });
  }
});

router.post('/forgot-password', async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);

    if (!email) {
      return res.status(400).json({ success: false, error: 'Email is required' });
    }

    const user = await findUserByEmail(email);

    // Always respond success to avoid leaking which emails exist
    if (!user) {
      return res.status(200).json({
        success: true,
        message: 'If an account with that email exists, a reset code has been sent',
      });
    }

    // Generate 4-digit OTP and store in OTP collection
    const otp = Math.floor(1000 + Math.random() * 9000).toString();
    const saltRounds = 10;
    const hashedOtp = await bcrypt.hash(otp, saltRounds);

    await OTP.findOneAndUpdate(
      { email },
      { codeHash: hashedOtp, createdAt: new Date(), verified: false },
      { upsert: true }
    );

    const html = generatePasswordResetEmailTemplate(otp, user.name || email);
    await sendEmail(email, 'Password Reset Code', html);

    return res.status(200).json({
      success: true,
      message: 'If an account with that email exists, a reset code has been sent',
    });
  } catch (error) {
    console.error('forgot-password error:', error);
    res.status(500).json({ success: false, error: 'Internal Server Error' });
  }
});

router.post('/reset-password', async (req, res) => {
  try {
    const { otp, newPassword } = req.body;
    const email = normalizeEmail(req.body.email);

    if (!email || !otp || !newPassword) {
      return res.status(400).json({ success: false, error: 'Email, OTP, and new password are required' });
    }

    const otpRecord = await OTP.findOne({ email });
    if (!otpRecord) {
      return res.status(400).json({ success: false, error: 'Invalid or expired reset code' });
    }

    const isOtpCorrect = await bcrypt.compare(otp, otpRecord.codeHash);
    if (!isOtpCorrect) {
      return res.status(400).json({ success: false, error: 'Invalid reset code' });
    }

    const user = await findUserByEmail(email);
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const saltRounds = 10;
    user.password = await bcrypt.hash(newPassword, saltRounds);
    // The emailed code proves they own the address.
    user.isVerified = true;
    await user.save({ validateModifiedOnly: true });

    await OTP.deleteOne({ email });

    return res.status(200).json({ success: true, message: 'Password reset successfully' });
  } catch (error) {
    console.error('reset-password error:', error);
    res.status(500).json({ success: false, error: 'Internal Server Error' });
  }
});

// Same response shape as /login so the app stores it the same way.
function sendSocialLogin(response, user, isNewUser, suggestedUsername) {
  const authToken = generateAuthToken(user._id);
  setAuthCookies(response, authToken);
  response.status(200).json({
    success: true,
    message: 'Login successful',
    token: authToken,
    user: { user },
    isNewUser,
    suggestedUsername,
  });
}

function socialLoginError(response, provider, error) {
  console.error(`${provider} login error:`, error?.message || error);
  const status = error?.status || 401;
  response.status(status).json({
    success: false,
    error: status === 400 ? error.message : `Failed to sign in with ${provider}`,
  });
}

// Sign in / sign up with Google (mobile). Body: { token: <Google ID token> }
router.post('/google-login', async (request, response) => {
  const { token } = request.body || {};
  if (!token) return response.status(400).json({ success: false, error: 'Missing token' });
  try {
    const identity = await verifyGoogleIdToken(token);
    const { user, isNewUser, suggestedUsername } = await findOrCreateSocialUser({ provider: 'google', ...identity });
    sendSocialLogin(response, user, isNewUser, suggestedUsername);
  } catch (error) {
    socialLoginError(response, 'Google', error);
  }
});

// Sign in / sign up with Apple (iOS). Body: { identityToken, fullName? }
// Apple only shares the name on the very first sign-in, so the app sends it.
router.post('/apple-login', async (request, response) => {
  const { identityToken, fullName } = request.body || {};
  if (!identityToken) return response.status(400).json({ success: false, error: 'Missing token' });
  try {
    const identity = await verifyAppleIdToken(identityToken);
    const name = typeof fullName === 'string' ? fullName : '';
    const { user, isNewUser, suggestedUsername } = await findOrCreateSocialUser({ provider: 'apple', ...identity, name });
    sendSocialLogin(response, user, isNewUser, suggestedUsername);
  } catch (error) {
    socialLoginError(response, 'Apple', error);
  }
});

// ---- "Set Up Your Profile" (mobile onboarding) ----

// GET /username-available?username=foo -> { success, available, error? }
router.get('/username-available', isUserAuthorized, async (request, response) => {
  try {
    const username = String(request.query.username || '').trim();
    if (!USERNAME_RULE.test(username)) {
      return response.json({ success: true, available: false, error: USERNAME_HINT });
    }
    const taken = await isUsernameTaken(username, request.user._id);
    response.json({
      success: true,
      available: !taken,
      ...(taken ? { error: 'That username is taken.' } : {}),
    });
  } catch (error) {
    console.error('username-available error:', error);
    response.status(500).json({ success: false, error: 'Internal Server Error' });
  }
});

// POST /profile-setup { username } -> { success, user }
// Finishes sign-up for email, Google and Apple accounts alike.
router.post('/profile-setup', isUserAuthorized, async (request, response) => {
  try {
    const username = String(request.body?.username || '').trim();
    if (!USERNAME_RULE.test(username)) {
      return response.status(400).json({ success: false, error: USERNAME_HINT });
    }
    if (await isUsernameTaken(username, request.user._id)) {
      return response.status(409).json({ success: false, error: 'That username is taken.' });
    }

    const user = await UserModel.findById(request.user._id);
    if (!user) return response.status(404).json({ success: false, error: 'User not found' });

    const isFirstSetup = !user.name;
    user.name = username;
    await user.save({ validateModifiedOnly: true });

    if (isFirstSetup) {
      notifyAdmins('newSignup', { name: user.name, email: user.email });
    }

    response.json({ success: true, user });
  } catch (error) {
    console.error('profile-setup error:', error);
    response.status(500).json({ success: false, error: 'Internal Server Error' });
  }
});

// Get public profile for any user by ID
router.get('/profile/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const user = await UserModel.findById(id, [
      'name',
      'email',
      'views',
      'bio',
      'artistType',
      'profilePictureLink',
      'createdAt',
    ]);

    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    res.status(200).json({
      success: true,
      user,
    });
  } catch (error) {
    console.error('Error fetching user profile by ID:', error);
    res.status(500).json({ success: false, error: 'Internal Server Error' });
  }
});

// ✅ NEW: set/update zipcode
router.put('/set-zipcode', isUserAuthorized, async (request, response) => {
  try {
    const { zipcode } = request.body;
    const userId = request.user._id;

    if (!zipcode || !isValidUSZip(zipcode)) {
      return response.status(400).json({
        success: false,
        error: 'Invalid ZIP. Use 5 digits or ZIP+4 (e.g., 94107 or 94107-1234).',
      });
    }

    const user = await UserModel.findByIdAndUpdate(
      userId,
      { zipcode },
      { new: true, runValidators: true }
    );

    if (!user) {
      return response.status(404).json({ success: false, error: 'User not found' });
    }

    return response.status(200).json({
      success: true,
      message: 'Zip code updated successfully',
      zipcode: user.zipcode,
    });
  } catch (error) {
    console.error('Error updating zipcode:', error);
    response.status(500).json({ success: false, error: 'Internal Server Error' });
  }
});

// Export the router
export default router;
