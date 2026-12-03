const crypto = require('crypto');
const bcrypt = require('bcrypt');
const speakeasy = require('speakeasy');
const User = require('../models/User');
const Session = require('../models/Session');
const { signToken, getJwtSecret } = require('../middleware/auth');
const { recordAuditEvent } = require('./auditService');
const { getMfaEncryptionKey, encryptSecretText, decryptSecretText } = require('./cryptoUtils');
const { getTrustedClientIp } = require('../middleware/rateLimiter');

const DUMMY_BCRYPT_HASH = '$2b$10$CwTycUXWue0Thq9StjUM0uJ8d7E2r8Y9fQ4hU7P4w6hM5cK2sZ1K2';

/**
 * Auth Service - Centralized authentication and session management
 * Provides login, logout, session rotation, MFA, and security features
 */

// Token configuration
const ACCESS_TOKEN_EXPIRY = '15m';
const REFRESH_TOKEN_EXPIRY_DAYS = 30;
const MFA_TOKEN_EXPIRY = '5m';

/**
 * Generate access token (short-lived)
 * @param {Object} user - User object
 * @param {Object} session - Session object
 * @returns {string} JWT access token
 */
function generateAccessToken(user, session) {
  return require('jsonwebtoken').sign(
    { 
      sub: String(user._id),
      email: user.email,
      role: user.role,
      sid: String(session._id), // Session ID
      mfa: session.mfaVerified
    },
    getJwtSecret(),
    { expiresIn: ACCESS_TOKEN_EXPIRY }
  );
}

/**
 * Parse device info from user agent
 * @param {string} userAgent - User agent string
 * @returns {Object} Parsed device info
 */
function parseDeviceInfo(userAgent) {
  const ua = userAgent || '';
  let deviceType = 'unknown';
  let platform = 'unknown';
  let browser = 'unknown';

  if (/mobile|android|iphone|ipad/i.test(ua)) {
    deviceType = 'mobile';
  } else if (/windows|macintosh|linux/i.test(ua)) {
    deviceType = 'desktop';
  }

  if (/windows/i.test(ua)) platform = 'Windows';
  else if (/mac os|macos/i.test(ua)) platform = 'macOS';
  else if (/linux/i.test(ua)) platform = 'Linux';
  else if (/android/i.test(ua)) platform = 'Android';
  else if (/iphone|ipad/i.test(ua)) platform = 'iOS';

  if (/chrome|crios/i.test(ua)) browser = 'Chrome';
  else if (/firefox|fxios/i.test(ua)) browser = 'Firefox';
  else if (/safari/i.test(ua) && !/chrome/i.test(ua)) browser = 'Safari';
  else if (/edge/i.test(ua)) browser = 'Edge';
  else if (/opera|opr/i.test(ua)) browser = 'Opera';

  return { deviceType, platform, browser };
}

/**
 * Extract client IP from request
 * @param {Object} req - Express request
 * @returns {string} Client IP
 */
function getClientIp(req) {
  if (!req) return 'unknown';
  return getTrustedClientIp(req) || 'unknown';
}

/**
 * Authenticate user with email/password and create session
 * @param {Object} params - Authentication parameters
 * @returns {Promise<Object>} Auth result with tokens and user
 */
async function authenticate(params) {
  const { email, password, companyId, deviceId, userAgent, ipAddress, rememberMe = false } = params;

  const user = await User.findOne({ email: email.toLowerCase() }).select('+passwordHash');
  if (!user) {
    await bcrypt.compare(String(password || ''), DUMMY_BCRYPT_HASH);
    return { success: false, code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' };
  }

  const ok = await user.verifyPassword(password);
  if (!ok) {
    // Log failed attempt
    await recordAuditEvent({
      action: 'LOGIN_FAILED',
      entityType: 'User',
      entityId: user._id,
      summary: `Failed login attempt for ${email}`,
      severity: 'warning',
      metadata: { email, ipAddress, userAgent }
    });
    return { success: false, code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' };
  }

  // Demo accounts disabled in production (checked only after valid credentials)
  if (user.isDemoData && String(process.env.NODE_ENV || '').toLowerCase() === 'production') {
    return { success: false, code: 'DEMO_ACCOUNT_DISABLED', message: 'Demo accounts are disabled in this environment' };
  }

  // Check account status only after valid password verification
  if (user.status !== 'active') {
    return { success: false, code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' };
  }

  // Verify company membership if companyId provided, otherwise resolve optional active company
  let membership = null;
  let activeCompany = null;
  if (companyId) {
    const Membership = require('../models/Membership');
    membership = await Membership.findOne({ user: user._id, company: companyId, isActive: true });
    if (!membership) {
      return { success: false, code: 'NO_COMPANY_ACCESS', message: 'No active membership in this company' };
    }
    const Company = require('../models/Company');
    activeCompany = await Company.findById(companyId);
    if (!activeCompany || activeCompany.status === 'suspended') {
      return { success: false, code: 'COMPANY_SUSPENDED', message: 'Company is suspended' };
    }
  } else {
    const Membership = require('../models/Membership');
    membership = await Membership.findOne({ user: user._id, isActive: true }).populate('company');
    activeCompany = membership?.company || null;
  }

  const activeCompanyId = activeCompany?._id || membership?.company?._id || membership?.company || null;
  const deviceInfo = parseDeviceInfo(userAgent);
  const clientIp = ipAddress || getClientIp(params.req || {});
  deviceInfo.deviceId = deviceId || deviceInfo.deviceId;

  // Check for suspicious login when user has a company workspace
  const isSuspicious = activeCompanyId
    ? await checkSuspiciousLogin(user, clientIp, deviceInfo, { _id: activeCompanyId })
    : false;

  // Create session
  const sessionResult = await Session.createSession({
    user: user._id,
    company: activeCompanyId,
    deviceId: deviceId || crypto.randomBytes(16).toString('hex'),
    deviceName: deviceInfo.browser + ' on ' + deviceInfo.platform,
    deviceType: deviceInfo.deviceType,
    platform: deviceInfo.platform,
    browser: deviceInfo.browser,
    userAgent,
    ipAddress: clientIp,
    mfaVerified: false, // Will be set to true after MFA
    mfaMethod: 'none',
    expiresInDays: rememberMe ? REFRESH_TOKEN_EXPIRY_DAYS : 7
  });

  const { session, refreshToken } = sessionResult;
  const accessToken = generateAccessToken(user, session);

  // Record login
  user.recordLogin(clientIp);
  await user.save();

  // Audit log
  await recordAuditEvent({
    action: 'LOGIN_SUCCESS',
    entityType: 'User',
    entityId: user._id,
    ...(activeCompanyId ? { companyId: activeCompanyId } : {}),
    actor: user,
    summary: `User ${user.email} logged in`,
    severity: 'info',
    metadata: { 
      sessionId: session._id,
      deviceId: session.deviceId,
      deviceType: session.deviceType,
      ipAddress: clientIp,
      suspicious: isSuspicious,
      mfaRequired: user.mfaEnabled
    }
  });

  const companyRequiresMfa = Boolean(activeCompany?.securitySettings?.requireMfa);

  // If MFA is enabled (or required by company policy when enrolled), require MFA challenge
  if (user.mfaEnabled) {
    return {
      success: true,
      requiresMfa: true,
      companyRequiresMfa,
      sessionId: session._id,
      user: user.toSafeJSON(),
      message: companyRequiresMfa ? 'Company security policy requires MFA verification' : 'MFA verification required'
    };
  }

  // Mark session as MFA verified (since user MFA is not enabled)
  session.mfaVerified = !companyRequiresMfa;
  session.mfaMethod = 'none';
  await session.save();

  return {
    success: true,
    requiresMfaSetup: companyRequiresMfa && !user.mfaEnabled,
    accessToken,
    refreshToken,
    user: user.toSafeJSON(),
    session: session.toSafeJSON ? session.toSafeJSON() : session
  };
}

/**
 * Check for suspicious login activity
 * @returns {Promise<boolean>}
 */
async function checkSuspiciousLogin(user, ipAddress, deviceInfo, company) {
  // Check if login from new country/region
  // Check if login from new device
  // Check for impossible travel (not implemented - would need geoip)
  // For now, just log new device
  
  const recentSessions = await Session.getActiveSessions(user._id, company._id);
  const knownDevices = new Set(recentSessions.map(s => s.deviceId));
  const knownIps = new Set(recentSessions.map(s => s.ipAddress).filter(Boolean));
  
  const isNewDevice = !knownDevices.has(deviceInfo.deviceId);
  const isNewIp = !knownIps.has(ipAddress);
  
  if (isNewDevice || isNewIp) {
    await recordAuditEvent({
      action: 'SUSPICIOUS_LOGIN',
      entityType: 'User',
      entityId: user._id,
      companyId: company._id,
      actor: user,
      summary: `Suspicious login detected for ${user.email}`,
      severity: 'warning',
      metadata: { 
        ipAddress, 
        deviceInfo, 
        isNewDevice, 
        isNewIp,
        knownDevices: Array.from(knownDevices),
        knownIps: Array.from(knownIps)
      }
    });
    return true;
  }
  
  return false;
}

/**
 * Verify MFA and complete login
 * @param {Object} params - MFA verification parameters
 * @returns {Promise<Object>} Auth result with tokens
 */
async function verifyMfa(params) {
  const { sessionId, code, method = 'totp', userId } = params;

  const session = await Session.findById(sessionId);
  if (!session || session.revokedAt) {
    return { success: false, code: 'SESSION_NOT_FOUND', message: 'Session not found or revoked' };
  }

  const user = await User.findById(session.user).select('+mfaSecret +mfaBackupCodes +mfaLastUsedStep');
  if (!user || !user.mfaEnabled) {
    return { success: false, code: 'MFA_NOT_ENABLED', message: 'MFA is not enabled for this user' };
  }

  let verified = false;

  if (method === 'totp') {
    const plainSecret = decryptSecretText(user.mfaSecret, getMfaEncryptionKey());
    const delta = speakeasy.totp.verifyDelta({
      secret: plainSecret,
      encoding: 'base32',
      token: code,
      window: 1
    });
    if (delta !== null && delta !== undefined) {
      const currentStep = Math.floor(Date.now() / 30000);
      const matchedStep = currentStep + (delta.delta || 0);
      if (user.mfaLastUsedStep !== null && user.mfaLastUsedStep !== undefined && matchedStep <= user.mfaLastUsedStep) {
        return { success: false, code: 'MFA_CODE_REPLAYED', message: 'TOTP code has already been used' };
      }
      user.mfaLastUsedStep = matchedStep;
      await user.save();
      verified = true;
    }
  } else if (method === 'backup_code') {
    // Verify backup code
    verified = user.verifyMfaBackupCode(code);
    if (verified) {
      await user.save();
    }
  } else if (method === 'passkey') {
    // Passkey verification would be handled separately via WebAuthn
    return { success: false, code: 'METHOD_NOT_IMPLEMENTED', message: 'Passkey verification via this endpoint not implemented' };
  }

  if (!verified) {
    await recordAuditEvent({
      action: 'MFA_FAILED',
      entityType: 'User',
      entityId: user._id,
      companyId: session.company,
      actor: user,
      summary: `MFA verification failed for ${user.email}`,
      severity: 'warning',
      metadata: { method, sessionId: session._id }
    });
    return { success: false, code: 'INVALID_MFA_CODE', message: 'Invalid MFA code' };
  }

  // Update session as MFA verified and rotate a fresh refresh token for the caller
  const rotatedRefreshToken = Session.generateToken();
  session.previousRefreshTokenHash = session.refreshTokenHash;
  session.refreshTokenHash = Session.hashToken(rotatedRefreshToken);
  session.mfaVerified = true;
  session.mfaMethod = method;
  await session.save();

  const accessToken = generateAccessToken(user, session);

  await recordAuditEvent({
    action: 'MFA_VERIFIED',
    entityType: 'User',
    entityId: user._id,
    companyId: session.company,
    actor: user,
    summary: `MFA verified for ${user.email}`,
    severity: 'info',
    metadata: { method, sessionId: session._id }
  });

  return {
    success: true,
    accessToken,
    refreshToken: rotatedRefreshToken,
    user: user.toSafeJSON(),
    session: session.toSafeJSON ? session.toSafeJSON() : session
  };
}

/**
 * Refresh access token using refresh token
 * @param {Object} params - Refresh parameters
 * @returns {Promise<Object>} New tokens
 */
async function refreshAccessToken(params) {
  const { refreshToken, deviceId, userAgent, ipAddress } = params;

  const result = await Session.verifyAndRotate({
    refreshToken,
    deviceId,
    userAgent,
    ipAddress
  });

  if (!result.success) {
    return result;
  }

  const { session } = result;
  const user = await User.findById(session.user).select('+mfaSecret +mfaBackupCodes');
  if (!user || user.status !== 'active') {
    // Revoke session if user is inactive
    await Session.revokeSession({ sessionId: session._id, revokedReason: 'account_suspended' });
    return { success: false, code: 'USER_INACTIVE', message: 'User account is not active' };
  }

  // Check if password was changed after session creation
  if (user.passwordChangedAfter(session.createdAt)) {
    await Session.revokeAllUserSessions({ userId: user._id, revokedReason: 'password_change' });
    return { success: false, code: 'PASSWORD_CHANGED', message: 'Password was changed, please log in again' };
  }

  const accessToken = generateAccessToken(user, session);

  return {
    success: true,
    accessToken,
    refreshToken: result.refreshToken, // New rotated refresh token
    user: user.toSafeJSON()
  };
}

/**
 * Logout / revoke session
 * @param {Object} params - Logout parameters
 * @returns {Promise<Object>}
 */
async function logout(params) {
  const { sessionId, refreshToken, userId, allSessions = false } = params;

  if (allSessions && userId) {
    const count = await Session.revokeAllUserSessions({ userId, revokedReason: 'user_logout' });
    return { success: true, message: `Revoked ${count} sessions` };
  }

  if (sessionId) {
    await Session.revokeSession({ sessionId, revokedReason: 'user_logout' });
    return { success: true, message: 'Logged out successfully' };
  }

  if (refreshToken) {
    const session = await Session.findOne({ refreshTokenHash: Session.hashToken(refreshToken) });
    if (session) {
      await Session.revokeSession({ sessionId: session._id, revokedReason: 'user_logout' });
    }
    return { success: true, message: 'Logged out successfully' };
  }

  return { success: false, code: 'NO_SESSION_SPECIFIED', message: 'No session specified for logout' };
}

/**
 * Get active sessions for current user
 * @param {ObjectId} userId - User ID
 * @param {ObjectId} companyId - Company ID
 * @returns {Promise<Array>}
 */
async function getActiveSessions(userId, companyId) {
  return Session.getActiveSessions(userId, companyId);
}

/**
 * Revoke a specific session
 * @param {Object} params - Revocation parameters
 * @returns {Promise<Object>}
 */
async function revokeSession(params) {
  const { sessionId, userId, revokedBy, reason = 'admin_revoke' } = params;

  const session = await Session.findById(sessionId);
  if (!session) {
    return { success: false, code: 'SESSION_NOT_FOUND', message: 'Session not found' };
  }

  // Verify ownership or admin
  if (String(session.user) !== String(userId)) {
    // Check if revoker is admin of the company
    const Membership = require('../models/Membership');
    const membership = await Membership.findOne({ user: revokedBy, company: session.company, isActive: true });
    if (!membership || !['broker_owner', 'broker_admin', 'platform_admin'].includes(membership.role)) {
      return { success: false, code: 'FORBIDDEN', message: 'Not authorized to revoke this session' };
    }
  }

  await Session.revokeSession({ sessionId, revokedBy, revokedReason: reason });
  return { success: true, message: 'Session revoked' };
}

/**
 * Enable MFA (TOTP) for user
 * @param {Object} params - MFA setup parameters
 * @returns {Promise<Object>} Setup data with secret and QR code
 */
async function setupMfa(params) {
  const { userId } = params;

  const user = await User.findById(userId).select('+mfaSecret');
  if (!user) {
    return { success: false, code: 'USER_NOT_FOUND', message: 'User not found' };
  }

  if (user.mfaEnabled) {
    return { success: false, code: 'MFA_ALREADY_ENABLED', message: 'MFA is already enabled' };
  }

  // Generate secret
  const secret = speakeasy.generateSecret({
    name: `FreightBrokerCMR (${user.email})`,
    length: 32
  });

  // Store secret encrypted at rest (not enabled until verified)
  user.mfaSecret = encryptSecretText(secret.base32, getMfaEncryptionKey());
  await user.save();

  // Generate backup codes
  const backupCodes = user.generateMfaBackupCodes(10);
  await user.save();

  return {
    success: true,
    secret: secret.base32,
    qrCode: secret.otpauth_url,
    backupCodes
  };
}

/**
 * Confirm MFA setup
 * @param {Object} params - MFA confirmation parameters
 * @returns {Promise<Object>}
 */
async function confirmMfaSetup(params) {
  const { userId, code } = params;

  const user = await User.findById(userId).select('+mfaSecret +mfaLastUsedStep');
  if (!user || !user.mfaSecret) {
    return { success: false, code: 'MFA_SETUP_NOT_STARTED', message: 'MFA setup not initiated' };
  }

  const plainSecret = decryptSecretText(user.mfaSecret, getMfaEncryptionKey());
  const delta = speakeasy.totp.verifyDelta({
    secret: plainSecret,
    encoding: 'base32',
    token: code,
    window: 1
  });

  if (delta === null || delta === undefined) {
    return { success: false, code: 'INVALID_MFA_CODE', message: 'Invalid MFA code' };
  }

  const matchedStep = Math.floor(Date.now() / 30000) + (delta.delta || 0);
  if (user.mfaLastUsedStep !== null && user.mfaLastUsedStep !== undefined && matchedStep <= user.mfaLastUsedStep) {
    return { success: false, code: 'MFA_CODE_REPLAYED', message: 'TOTP code has already been used' };
  }

  user.mfaLastUsedStep = matchedStep;
  user.mfaEnabled = true;
  user.mfaVerifiedAt = new Date();
  await user.save();

  await recordAuditEvent({
    action: 'MFA_ENABLED',
    entityType: 'User',
    entityId: user._id,
    actor: user,
    summary: `MFA enabled for ${user.email}`,
    severity: 'info'
  });

  return { success: true, message: 'MFA enabled successfully' };
}

/**
 * Disable MFA
 * @param {Object} params - Disable MFA parameters
 * @returns {Promise<Object>}
 */
async function disableMfa(params) {
  const { userId, password } = params;

  const user = await User.findById(userId).select('+passwordHash');
  if (!user) {
    return { success: false, code: 'USER_NOT_FOUND', message: 'User not found' };
  }

  if (!user.mfaEnabled) {
    return { success: false, code: 'MFA_NOT_ENABLED', message: 'MFA is not enabled' };
  }

  // Verify password
  const ok = await user.verifyPassword(password);
  if (!ok) {
    return { success: false, code: 'INVALID_PASSWORD', message: 'Invalid password' };
  }

  user.mfaEnabled = false;
  user.mfaSecret = undefined;
  user.mfaBackupCodes = [];
  user.mfaVerifiedAt = undefined;
  await user.save();

  // Revoke all sessions (require re-login with MFA)
  await Session.revokeAllUserSessions({ userId, revokedReason: 'mfa_change' });

  await recordAuditEvent({
    action: 'MFA_DISABLED',
    entityType: 'User',
    entityId: user._id,
    actor: user,
    summary: `MFA disabled for ${user.email}`,
    severity: 'info'
  });

  return { success: true, message: 'MFA disabled successfully' };
}

/**
 * Regenerate MFA backup codes
 * @param {Object} params - Regeneration parameters
 * @returns {Promise<Object>}
 */
async function regenerateBackupCodes(params) {
  const { userId, password } = params;

  const user = await User.findById(userId).select('+passwordHash');
  if (!user) {
    return { success: false, code: 'USER_NOT_FOUND', message: 'User not found' };
  }

  if (!user.mfaEnabled) {
    return { success: false, code: 'MFA_NOT_ENABLED', message: 'MFA is not enabled' };
  }

  // Verify password
  const ok = await user.verifyPassword(password);
  if (!ok) {
    return { success: false, code: 'INVALID_PASSWORD', message: 'Invalid password' };
  }

  const backupCodes = user.generateMfaBackupCodes(10);
  await user.save();

  await recordAuditEvent({
    action: 'MFA_BACKUP_CODES_REGENERATED',
    entityType: 'User',
    entityId: user._id,
    actor: user,
    summary: `MFA backup codes regenerated for ${user.email}`,
    severity: 'info'
  });

  return { success: true, backupCodes };
}

/**
 * Change password (requires current password)
 * @param {Object} params - Password change parameters
 * @returns {Promise<Object>}
 */
async function changePassword(params) {
  const { userId, currentPassword, newPassword } = params;

  const user = await User.findById(userId).select('+passwordHash');
  if (!user) {
    return { success: false, code: 'USER_NOT_FOUND', message: 'User not found' };
  }

  const ok = await user.verifyPassword(currentPassword);
  if (!ok) {
    return { success: false, status: 401, code: 'INVALID_PASSWORD', message: 'Current password is incorrect' };
  }

  if (typeof newPassword !== 'string' || newPassword.length < 8) {
    return { success: false, status: 400, code: 'PASSWORD_TOO_SHORT', message: 'New password must be at least 8 characters' };
  }

  if (newPassword === currentPassword) {
    return { success: false, status: 400, code: 'PASSWORD_UNCHANGED', message: 'New password must differ from current password' };
  }

  user.passwordHash = await User.hashPassword(newPassword);
  user.passwordChangedAt = new Date();
  await user.save();

  // Revoke all sessions except current (handled by caller)
  await Session.revokeAllUserSessions({ userId, revokedReason: 'password_change' });

  await recordAuditEvent({
    action: 'PASSWORD_CHANGED',
    entityType: 'User',
    entityId: user._id,
    actor: user,
    summary: `Password changed for ${user.email}`,
    severity: 'info'
  });

  return { success: true, message: 'Password changed successfully' };
}

/**
 * Request password reset
 * @param {Object} params - Reset request parameters
 * @returns {Promise<Object>}
 */
async function requestPasswordReset(params) {
  const { email } = params;

  const user = await User.findOne({ email: email.toLowerCase() });
  if (!user || user.status !== 'active') {
    // Never reveal whether email exists or account status
    return { success: true, message: 'If an account exists, a reset token has been issued via email.' };
  }

  const token = crypto.randomBytes(32).toString('hex');
  user.passwordResetToken = crypto.createHash('sha256').update(token).digest('hex');
  user.passwordResetExpires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
  await user.save();

  // SECURITY: Never return reset token in API response.
  // Token must be delivered via verified email channel only.
  const emailService = require('./emailService');
  await emailService.sendPasswordResetEmail({
    to: user.email,
    name: user.name,
    resetToken: token,
    expiresMinutes: 60,
  });

  await recordAuditEvent({
    action: 'PASSWORD_RESET_REQUESTED',
    entityType: 'User',
    entityId: user._id,
    actor: user,
    summary: `Password reset requested for ${user.email}`,
    severity: 'info',
    metadata: { email }
  });

  return { success: true, message: 'If an account exists, a reset token has been issued via email.' };
}

/**
 * Confirm password reset
 * @param {Object} params - Reset confirmation parameters
 * @returns {Promise<Object>}
 */
async function confirmPasswordReset(params) {
  const { token, newPassword } = params;

  if (!token || !newPassword) {
    return { success: false, code: 'RESET_REQUIRED', message: 'Reset token and new password are required' };
  }

  if (typeof newPassword !== 'string' || newPassword.length < 8) {
    return { success: false, code: 'PASSWORD_TOO_SHORT', message: 'New password must be at least 8 characters' };
  }

  const resetTokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const user = await User.findOne({
    passwordResetToken: resetTokenHash,
    passwordResetExpires: { $gt: new Date() }
  }).select('+passwordHash');

  if (!user) {
    return { success: false, code: 'INVALID_RESET_TOKEN', message: 'Invalid or expired reset token' };
  }

  user.passwordHash = await User.hashPassword(newPassword);
  user.passwordResetToken = undefined;
  user.passwordResetExpires = undefined;
  user.passwordChangedAt = new Date();
  await user.save();

  // Revoke all sessions
  await Session.revokeAllUserSessions({ userId: user._id, revokedReason: 'password_reset' });

  await recordAuditEvent({
    action: 'PASSWORD_RESET_CONFIRMED',
    entityType: 'User',
    entityId: user._id,
    actor: user,
    summary: `Password reset confirmed for ${user.email}`,
    severity: 'info'
  });

  return { success: true, message: 'Password reset successfully' };
}

/**
 * Add passkey credential
 * @param {Object} params - Passkey parameters
 * @returns {Promise<Object>}
 */
async function addPasskey(params) {
  const { userId, credentialId, publicKey, counter, name } = params;

  const user = await User.findById(userId).select('+mfaSecret');
  if (!user) {
    return { success: false, code: 'USER_NOT_FOUND', message: 'User not found' };
  }

  user.addPasskey({ credentialId, publicKey, counter, name });
  await user.save();

  await recordAuditEvent({
    action: 'PASSKEY_ADDED',
    entityType: 'User',
    entityId: user._id,
    actor: user,
    summary: `Passkey added for ${user.email}`,
    severity: 'info',
    metadata: { name }
  });

  return { success: true, message: 'Passkey added successfully' };
}

/**
 * Remove passkey
 * @param {Object} params - Passkey removal parameters
 * @returns {Promise<Object>}
 */
async function removePasskey(params) {
  const { userId, credentialId } = params;

  const user = await User.findById(userId).select('+mfaSecret');
  if (!user) {
    return { success: false, code: 'USER_NOT_FOUND', message: 'User not found' };
  }

  user.removePasskey(credentialId);
  await user.save();

  await recordAuditEvent({
    action: 'PASSKEY_REMOVED',
    entityType: 'User',
    entityId: user._id,
    actor: user,
    summary: `Passkey removed for ${user.email}`,
    severity: 'info',
    metadata: { credentialId }
  });

  return { success: true, message: 'Passkey removed successfully' };
}

/**
 * Mark device as trusted
 * @param {Object} params - Trust device parameters
 * @returns {Promise<Object>}
 */
async function trustDevice(params) {
  const { sessionId, userId } = params;

  const session = await Session.trustDevice({ sessionId, trustedBy: userId });
  
  await recordAuditEvent({
    action: 'DEVICE_TRUSTED',
    entityType: 'Session',
    entityId: session._id,
    companyId: session.company,
    actor: { id: userId },
    summary: `Device marked as trusted`,
    severity: 'info',
    metadata: { deviceId: session.deviceId, deviceName: session.deviceName }
  });

  return { success: true, session };
}

/**
 * Remove trusted status from device
 * @param {Object} params - Untrust device parameters
 * @returns {Promise<Object>}
 */
async function untrustDevice(params) {
  const { sessionId, userId } = params;

  const session = await Session.untrustDevice({ sessionId, userId });
  
  await recordAuditEvent({
    action: 'DEVICE_UNTRUSTED',
    entityType: 'Session',
    entityId: session._id,
    companyId: session.company,
    summary: `Device trust removed`,
    severity: 'info',
    metadata: { deviceId: session.deviceId, deviceName: session.deviceName }
  });

  return { success: true, session };
}

/**
 * Get login history
 * @param {Object} params - History parameters
 * @returns {Promise<Array>}
 */
async function getLoginHistory(params) {
  const { userId, companyId, limit = 50 } = params;
  return Session.getLoginHistory(userId, { limit, companyId });
}

/**
 * Cleanup expired sessions (scheduled job)
 * @returns {Promise<number>}
 */
async function cleanupExpiredSessions() {
  return Session.cleanupExpired();
}

/**
 * Export user account data (GDPR/account portability, excluding secrets/hashes)
 */
async function exportAccountData({ userId }) {
  const user = await User.findById(userId).select('+mfaSecret');
  if (!user) {
    return { success: false, status: 404, code: 'USER_NOT_FOUND', message: 'User not found' };
  }
  const Membership = require('../models/Membership');
  const AuditEvent = require('../models/AuditEvent');
  const memberships = await Membership.find({ user: userId }).populate('company', 'name slug type status');
  const sessions = await Session.find({ user: userId })
    .select('company deviceId deviceName deviceType platform browser ipAddress isTrusted mfaVerified mfaMethod createdAt lastUsedAt expiresAt revokedAt revokedReason')
    .sort({ createdAt: -1 })
    .limit(100);
  const auditEvents = await AuditEvent.find({ actor: userId })
    .select('action entityType entityId company summary severity occurredAt createdAt')
    .sort({ occurredAt: -1 })
    .limit(200);

  await recordAuditEvent({
    action: 'ACCOUNT_DATA_EXPORTED',
    entityType: 'User',
    entityId: user._id,
    actor: user,
    summary: `Account data exported by ${user.email}`,
    severity: 'info',
  });

  return {
    success: true,
    exportedAt: new Date().toISOString(),
    account: user.toSafeJSON(),
    memberships: memberships.map((m) => ({
      id: String(m._id),
      role: m.role,
      isActive: m.isActive,
      joinedAt: m.joinedAt,
      company: m.company ? { id: String(m.company._id), name: m.company.name, slug: m.company.slug, type: m.company.type, status: m.company.status } : null,
    })),
    sessions,
    auditEvents,
  };
}

/**
 * Delete/anonymize user account (requires password; prevents orphaning companies with sole owner)
 */
async function deleteAccount({ userId, password, confirm = false }) {
  if (!confirm) {
    return { success: false, status: 400, code: 'CONFIRMATION_REQUIRED', message: 'Account deletion confirmation is required' };
  }
  const user = await User.findById(userId).select('+passwordHash');
  if (!user || user.status === 'deleted') {
    return { success: false, status: 404, code: 'USER_NOT_FOUND', message: 'User not found' };
  }
  const ok = await user.verifyPassword(password || '');
  if (!ok) {
    return { success: false, status: 401, code: 'INVALID_PASSWORD', message: 'Current password is incorrect' };
  }

  const Membership = require('../models/Membership');
  const Company = require('../models/Company');
  const ownedCompanies = await Company.find({ owner: user._id, status: { $ne: 'suspended' } });
  for (const company of ownedCompanies) {
    const otherActiveMembers = await Membership.countDocuments({
      company: company._id,
      user: { $ne: user._id },
      isActive: true,
    });
    if (otherActiveMembers > 0) {
      return {
        success: false,
        status: 409,
        code: 'SOLE_OWNER_CANNOT_DELETE',
        message: `Transfer ownership of company "${company.name}" before deleting your account`,
      };
    }
  }

  const previousEmail = user.email;
  await Membership.updateMany({ user: user._id }, { $set: { isActive: false } });
  await Session.revokeAllUserSessions({ userId: user._id, revokedReason: 'account_suspended' });

  user.status = 'deleted';
  user.name = 'Deleted User';
  user.email = `deleted_${String(user._id)}@deleted.local`;
  user.mfaEnabled = false;
  user.mfaSecret = undefined;
  user.mfaBackupCodes = [];
  user.passkeys = [];
  user.passwordResetToken = undefined;
  user.passwordResetExpires = undefined;
  user.passwordChangedAt = new Date();
  await user.save();

  await recordAuditEvent({
    action: 'ACCOUNT_DELETED',
    entityType: 'User',
    entityId: user._id,
    summary: 'User account deleted and PII anonymized',
    severity: 'warning',
    metadata: { anonymizedEmail: user.email, formerDomain: previousEmail.split('@')[1] || null },
  });

  return { success: true, message: 'Account deleted successfully' };
}

async function requestEmailVerification(params) {
  const { userId } = params;
  const user = await User.findById(userId);
  if (!user) {
    return { success: false, code: 'USER_NOT_FOUND', message: 'User not found' };
  }
  if (user.emailVerified) {
    return { success: true, alreadyVerified: true, message: 'Email is already verified.' };
  }

  const token = crypto.randomBytes(32).toString('hex');
  user.emailVerificationToken = crypto.createHash('sha256').update(token).digest('hex');
  user.emailVerificationExpires = new Date(Date.now() + 60 * 60 * 1000);
  await user.save();

  const emailService = require('./emailService');
  await emailService.sendVerificationEmail({
    to: user.email,
    name: user.name,
    verificationToken: token,
    expiresMinutes: 60,
  });

  await recordAuditEvent({
    action: 'EMAIL_VERIFICATION_REQUESTED',
    entityType: 'User',
    entityId: user._id,
    actor: user,
    summary: `Email verification requested for ${user.email}`,
    severity: 'info',
  });

  return { success: true, message: 'Verification email sent.' };
}

async function confirmEmailVerification(params) {
  const { token } = params;
  if (!token || typeof token !== 'string') {
    return { success: false, code: 'TOKEN_REQUIRED', message: 'Verification token is required' };
  }

  const tokenHash = crypto.createHash('sha256').update(token.trim()).digest('hex');
  const user = await User.findOne({
    emailVerificationToken: tokenHash,
    emailVerificationExpires: { $gt: new Date() },
  }).select('+emailVerificationToken +emailVerificationExpires');

  if (!user) {
    return { success: false, code: 'INVALID_VERIFICATION_TOKEN', message: 'Invalid or expired verification token' };
  }

  user.emailVerified = true;
  user.emailVerifiedAt = new Date();
  user.emailVerificationToken = undefined;
  user.emailVerificationExpires = undefined;
  await user.save();

  await recordAuditEvent({
    action: 'EMAIL_VERIFIED',
    entityType: 'User',
    entityId: user._id,
    actor: user,
    summary: `Email verified for ${user.email}`,
    severity: 'info',
  });

  return { success: true, user: user.toSafeJSON(), message: 'Email verified successfully.' };
}

module.exports = {
  authenticate,
  verifyMfa,
  refreshAccessToken,
  logout,
  getActiveSessions,
  revokeSession,
  setupMfa,
  confirmMfaSetup,
  disableMfa,
  regenerateBackupCodes,
  changePassword,
  requestPasswordReset,
  confirmPasswordReset,
  requestEmailVerification,
  confirmEmailVerification,
  addPasskey,
  removePasskey,
  trustDevice,
  untrustDevice,
  getLoginHistory,
  cleanupExpiredSessions,
  exportAccountData,
  deleteAccount,
  generateAccessToken,
  ACCESS_TOKEN_EXPIRY,
  REFRESH_TOKEN_EXPIRY_DAYS
};
