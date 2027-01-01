import express, { Router } from 'express';
import crypto from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { MAIN, LOOK, ALIKE, ARRIVALS, CATALOG, SUBS, SEED_REVIEWS, getProduct, pub, stateOf, applyProductOverride, registerProduct } from './products.js';
import { add, update, remove, list, find } from './store.js';
import * as v from './validate.js';
import * as paystack from './paystack.js';
import { supabase, supabaseAuth, supabaseAuthFallback, createIsolatedAuthClient } from './supabase.js';
import { TRACKING_STATUSES, initialTracking, updateTracking, subscribe, publish } from './tracking.js';

const r = Router();
const shippingFee = () => Number(process.env.SHIPPING_FEE || 0);
const referralReward = () => Number(process.env.REFERRAL_REWARD || 1000);
const origin = () => (process.env.CLIENT_ORIGIN || 'http://localhost:5173').split(',')[0].trim().replace(/\/+$/, '');
const passwordResetRedirectUrl = () => process.env.PASSWORD_RESET_REDIRECT_URL?.trim() || `${origin()}/account/reset-password`;
const passwordResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many password reset attempts. Please wait a few minutes and try again.' }
});
const imageBucket = () => process.env.SUPABASE_STORAGE_BUCKET?.trim() || 'ranktel-images';
const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);
const archivedProductSlugs = new Set();
const activeCatalog = () => CATALOG.filter((product) => !archivedProductSlugs.has(product.slug));
const imageTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);

function multipartImage(body, contentType) {
  const boundary = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  const boundaryValue = boundary?.[1] || boundary?.[2]?.trim();
  if (!boundaryValue || boundaryValue.length > 70) return null;
  const delimiter = Buffer.from(`--${boundaryValue}`);
  const separator = Buffer.from('\r\n--' + boundaryValue);
  let cursor = body.indexOf(delimiter);
  while (cursor !== -1) {
    cursor += delimiter.length;
    if (body.subarray(cursor, cursor + 2).toString() === '--') break;
    if (body.subarray(cursor, cursor + 2).toString() === '\r\n') cursor += 2;
    const headerEnd = body.indexOf(Buffer.from('\r\n\r\n'), cursor);
    if (headerEnd === -1) return null;
    const headers = body.toString('latin1', cursor, headerEnd);
    const dataStart = headerEnd + 4;
    const nextPart = body.indexOf(separator, dataStart);
    if (nextPart === -1) return null;
    if (/content-disposition:\s*form-data;[^\r\n]*filename=/i.test(headers)) {
      const type = headers.match(/content-type:\s*([^\r\n]+)/i)?.[1]?.trim().toLowerCase();
      if (!imageTypes.has(type)) return null;
      return { image: body.subarray(dataStart, nextPart), contentType: type };
    }
    cursor = nextPart + 2;
  }
  return null;
}

const validImage = (image, type) => ({
  'image/jpeg': image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff,
  'image/png': image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  'image/webp': image.toString('ascii', 0, 4) === 'RIFF' && image.toString('ascii', 8, 12) === 'WEBP'
})[type];

r.get('/health', (_req, res) => res.json({ ok: true }));

const pickup = 'Kurudu, Abuja FCT';
const cfg = () => ({
  shippingFee: shippingFee(),
  freeDeliveryThreshold: v.FREE_DELIVERY_THRESHOLD,
  paystack: paystack.paystackEnabled(),
  internationalShippingEnabled: false,
  pickup,
  stores: [
    { id: 'kurudu', name: 'Kurudu Flagship Store', address: 'Shop 12, Muneerat Plaza, Nyanya-Karshi Road, Kurudu Phase 5, Abuja', phone: '0810 439 6039' },
    { id: 'orozo', name: 'Orozo Store', address: 'Shop B15, Peace Plaza, Loko, Orozo, Karishi, Abuja', phone: '0903 583 1193' },
  ],
  pickupMapUrl: process.env.PICKUP_MAP_URL || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(pickup)}`
});
const getPublicUpdates = async () => (await list('updates'))
  .sort((a, b) => Date.parse(b.updatedAt || b.createdAt || 0) - Date.parse(a.updatedAt || a.createdAt || 0));
r.get('/config', (_req, res) => res.json(cfg()));
r.get('/updates', wrap(async (_req, res) => {
  res.json({ updates: await getPublicUpdates() });
}));
r.get('/home', wrap(async (_req, res) => {
  await productOverridesReady;
  res.json({
    arrivals: ARRIVALS.filter((product) => !archivedProductSlugs.has(product.slug)),
    updates: await getPublicUpdates(),
    pickupMapUrl: cfg().pickupMapUrl
  });
}));

const authUnavailable = (res) => res.status(503).json({ error: 'Accounts are not available right now. Please try again later.' });
class AuthServiceError extends Error {
  constructor(cause) {
    super('Authentication service request failed.', { cause });
    this.statusCode = 503;
  }
}
const authCall = async (operation, request) => {
  try {
    return await request();
  } catch (error) {
    console.error(`Supabase ${operation} request failed:`, error);
    throw new AuthServiceError(error);
  }
};
const signInWithPassword = async (credentials) => {
  let result;
  try {
    result = await supabaseAuth.auth.signInWithPassword(credentials);
  } catch (error) {
    if (!supabaseAuthFallback) throw new AuthServiceError(error);
    console.error('Supabase public-key sign-in request failed; retrying with the isolated server auth client:', error);
    return authCall('fallback sign-in', () => supabaseAuthFallback.auth.signInWithPassword(credentials));
  }
  if (result.error && supabaseAuthFallback) {
    console.error('Supabase public-key sign-in rejected; retrying with the isolated server auth client:', {
      code: result.error.code,
      status: result.error.status,
      message: result.error.message
    });
    return authCall('fallback sign-in', () => supabaseAuthFallback.auth.signInWithPassword(credentials));
  }
  return result;
};
const userRole = (user) => user.user_metadata?.role || (process.env.ADMIN_EMAIL && user.email?.toLowerCase() === process.env.ADMIN_EMAIL.toLowerCase() ? 'admin' : 'customer');
const authResult = (session, user) => ({
  token: session.access_token,
  ...(session.refresh_token ? { refreshToken: session.refresh_token } : {}),
  user: {
    id: user.id,
    email: user.email,
    name: user.user_metadata?.name || user.user_metadata?.full_name || '',
    full_name: user.user_metadata?.full_name || user.user_metadata?.name || '',
    phone: user.user_metadata?.phone || '',
    role: userRole(user),
    branch_id: user.user_metadata?.branch_id || null,
    branch_name: user.user_metadata?.branch_name || null
  }
});
const getUser = async (req) => {
  if (!supabase) return null;
  const token = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  try {
    const result = await supabase.auth.getUser(token);
    return result.error ? null : result.data.user;
  } catch (error) {
    console.error('Supabase session verification failed:', error);
    throw new AuthServiceError(error);
  }
};
const adminOnly = wrap(async (req, res, next) => {
  if (process.env.ADMIN_KEY && req.get('x-admin-key') === process.env.ADMIN_KEY) return next();
  const user = await getUser(req);
  if (!user) return res.status(401).json({ error: 'Sign in required.' });
  if (userRole(user) !== 'admin') return res.status(403).json({ error: 'Admin access required.' });
  req.user = user;
  next();
});
const requireUser = wrap(async (req, res, next) => {
  const user = await getUser(req);
  if (!user) return res.status(401).json({ error: 'Sign in required.' });
  req.user = user;
  next();
});
const requireStaff = wrap(async (req, res, next) => {
  const user = await getUser(req);
  if (!user || !['admin', 'staff'].includes(userRole(user))) return res.status(401).json({ error: 'Staff sign in required.' });
  req.user = user;
  req.role = userRole(user);
  next();
});
const requireAdmin = wrap(async (req, res, next) => {
  const user = await getUser(req);
  if (!user || userRole(user) !== 'admin') return res.status(403).json({ error: 'Admin access required.' });
  req.user = user;
  req.role = 'admin';
  next();
});
const ownsOrder = (order, user) => order && (order.userId === user.id || order.customer?.email?.toLowerCase() === user.email?.toLowerCase());
const publicTracking = (order) => ({
  orderNo: order.orderNo,
  trackingId: order.trackingId,
  status: order.status,
  total: order.total,
  delivery: order.delivery,
  tracking: order.tracking || initialTracking(order.status, order.createdAt)
});
const productOverridesReady = list('products')
  .then((rows) => [...rows]
    .sort((a, b) => Date.parse(a.createdAt || 0) - Date.parse(b.createdAt || 0))
    .forEach((row) => {
      if (row.archived) {
        archivedProductSlugs.add(row.slug);
        return;
      }
      archivedProductSlugs.delete(row.slug);
      applyProductOverride(row);
      if (!getProduct(row.slug)) registerProduct(row);
    }))
  .catch((error) => console.error('Could not load product overrides:', error.message));

r.post('/auth/register', wrap(async (req, res) => {
  if (!supabase || !supabaseAuth) return authUnavailable(res);
  const { data, error } = v.authCredentials(req.body);
  if (error) return res.status(400).json({ error });
  const created = await authCall('account creation', () => supabase.auth.admin.createUser({
    email: data.email,
    password: data.password,
    email_confirm: true,
    user_metadata: { name: data.name, phone: data.phone || null }
  }));
  if (created.error) {
    if (['email_exists', 'user_already_exists'].includes(created.error.code)) return res.status(409).json({ error: 'An account with this email already exists. Please sign in instead.' });
    if (created.error.code === 'weak_password' || created.error.status === 400) return res.status(400).json({ error: created.error.message });
    if (created.error.status === 429) return res.status(429).json({ error: 'Too many account requests. Please wait and try again.' });
    console.error('Supabase account creation failed:', created.error.message);
    return res.status(502).json({ error: 'Could not create your account right now. Please try again.' });
  }
  const signedIn = await signInWithPassword({ email: data.email, password: data.password });
  if (signedIn.error) {
    console.error('Supabase sign-in after account creation failed:', {
      code: signedIn.error.code,
      status: signedIn.error.status,
      message: signedIn.error.message
    });
    const configHint = signedIn.error.code === 'invalid_credentials'
      ? ' Check that SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY are from the same project.'
      : '';
    return res.status(502).json({
      error: `Your account was created, but automatic sign-in failed. Please sign in with your new account.${configHint}`,
      accountCreated: true
    });
  }
  if (!signedIn.data.session) return res.status(502).json({ error: 'Account created, but sign-in did not return a session. Please sign in again.' });
  res.status(201).json(authResult(signedIn.data.session, signedIn.data.user));
}));

r.post('/auth/login', wrap(async (req, res) => {
  if (!supabaseAuth) return authUnavailable(res);
  const { data, error } = v.authCredentials({ ...req.body, name: 'Account' });
  if (error) return res.status(400).json({ error });
  const signedIn = await signInWithPassword({ email: data.email, password: data.password });
  if (signedIn.error) {
    if (signedIn.error.code === 'invalid_credentials' || /invalid login credentials/i.test(signedIn.error.message)) {
      return res.status(401).json({ error: 'Email or password is incorrect.' });
    }
    if (signedIn.error.code === 'email_not_confirmed') return res.status(403).json({ error: 'Please confirm your email before signing in.' });
    if (signedIn.error.status === 429) return res.status(429).json({ error: 'Too many sign-in attempts. Please wait and try again.' });
    console.error('Supabase sign-in failed:', signedIn.error.message);
    return res.status(502).json({ error: 'Sign-in is temporarily unavailable. Please try again.' });
  }
  if (!signedIn.data.session) return res.status(502).json({ error: 'Sign-in did not return a session. Please try again.' });
  res.json(authResult(signedIn.data.session, signedIn.data.user));
}));

const EMAIL_OTP_TTL_MS = 60 * 1000;
const emailOtpChallenges = new Map();

async function saveOtpChallenge(emailKey, challenge) {
  emailOtpChallenges.set(emailKey, challenge);
  if (!supabase) return;
  try {
    const { error } = await supabase.from('email_otp_challenges').upsert({
      email: emailKey,
      provider: challenge.provider,
      code_hash: challenge.codeHash || null,
      mode: challenge.mode,
      name: challenge.name || null,
      phone: challenge.phone || null,
      issued_at: new Date(challenge.issuedAt).toISOString(),
      expires_at: new Date(challenge.expiresAt).toISOString()
    });
    if (error) {
      console.error('Could not persist email OTP challenge:', error.message);
    }
  } catch (error) {
    console.error('Could not persist email OTP challenge:', error.message);
  }
}

async function getOtpChallenge(emailKey) {
  const mem = emailOtpChallenges.get(emailKey);
  if (mem) return mem;
  if (!supabase) return null;
  try {
    const { data, error } = await supabase
      .from('email_otp_challenges')
      .select('provider, code_hash, mode, name, phone, issued_at, expires_at')
      .eq('email', emailKey)
      .maybeSingle();
    if (error) {
      console.error('Could not load email OTP challenge:', error.message);
      return null;
    }
    if (!data) return null;
    return {
      provider: data.provider,
      codeHash: data.code_hash,
      mode: data.mode,
      name: data.name,
      phone: data.phone,
      issuedAt: Date.parse(data.issued_at),
      expiresAt: Date.parse(data.expires_at)
    };
  } catch (error) {
    console.error('Could not load email OTP challenge:', error.message);
    return null;
  }
}

async function deleteOtpChallenge(emailKey) {
  emailOtpChallenges.delete(emailKey);
  if (!supabase) return;
  try {
    const { error } = await supabase.from('email_otp_challenges').delete().eq('email', emailKey);
    if (error) {
      console.error('Could not delete email OTP challenge:', error.message);
    }
  } catch (error) {
    console.error('Could not delete email OTP challenge:', error.message);
  }
}

const emailOtpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many verification code requests. Please wait a few minutes and try again.' }
});

async function sendResendOtpEmail({ to, code }) {
  const apiKey = String(process.env.RESEND_API_KEY || '').trim();
  const from = String(process.env.RESEND_FROM_EMAIL || 'Ranktel Collection <onboarding@resend.dev>').trim();
  if (!apiKey) return false;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from,
      to: [to],
      subject: `Your Ranktel verification code: ${code}`,
      html: `<div style="font-family:Arial,sans-serif;padding:24px;background:#08090d;color:#f5f5f4;">
        <h2 style="margin:0 0 12px;letter-spacing:2px;">RANKTEL COLLECTION</h2>
        <p style="color:#a1a1aa;">Use this verification code to continue:</p>
        <p style="font-size:32px;font-weight:bold;letter-spacing:6px;color:#ff7a1a;margin:20px 0;">${code}</p>
        <p style="color:#a1a1aa;font-size:13px;">This code is random and expires in <b>1 minute</b>. If you did not request it, ignore this email.</p>
      </div>`
    })
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Resend email failed (${res.status}): ${errText}`);
  }
  return true;
}

r.post('/auth/email-code/send', emailOtpLimiter, wrap(async (req, res) => {
  if (!supabase || !supabaseAuth) return authUnavailable(res);
  const { data, error } = v.emailCodeRequest(req.body);
  if (error) return res.status(400).json({ error });

  const now = Date.now();
  const resendEnabled = Boolean(String(process.env.RESEND_API_KEY || '').trim());

  if (resendEnabled) {
    if (data.mode === 'signin') {
      const { data: usersData, error: listErr } = await authCall('user lookup', () => supabase.auth.admin.listUsers({ perPage: 1000 }));
      if (listErr) return res.status(502).json({ error: 'Could not verify account right now.' });
      const exists = usersData.users.some((u) => u.email?.toLowerCase() === data.email);
      if (!exists) return res.status(404).json({ error: 'No account found with this email. Please sign up first.' });
    }
    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = crypto.createHash('sha256').update(`${data.email}:${code}`).digest('hex');
    try {
      await sendResendOtpEmail({ to: data.email, code });
      await saveOtpChallenge(data.email, {
        provider: 'resend',
        codeHash,
        mode: data.mode,
        name: data.name,
        phone: data.phone,
        issuedAt: now,
        expiresAt: now + EMAIL_OTP_TTL_MS
      });
      return res.json({ ok: true, expiresInSeconds: 60, message: `A 6-digit verification code has been sent to ${data.email}. It expires in 1 minute.` });
    } catch (resendError) {
      console.error('Resend OTP email failed; falling back to Supabase OTP:', resendError.message);
    }
  }

  const client = createIsolatedAuthClient() || supabaseAuth;
  const otpResult = await authCall('email verification code', () => client.auth.signInWithOtp({
    email: data.email,
    options: {
      shouldCreateUser: data.mode === 'signup',
      ...(data.mode === 'signup' ? { data: { name: data.name, full_name: data.name, phone: data.phone || null } } : {})
    }
  }));

  if (otpResult.error) {
    const msg = otpResult.error.message || '';
    if (otpResult.error.code === 'otp_disabled' || /signups not allowed|user not found/i.test(msg)) {
      return res.status(404).json({ error: 'No account found with this email. Please sign up first.' });
    }
    if (otpResult.error.status === 429 || /rate limit/i.test(msg)) {
      return res.status(429).json({ error: 'Please wait a moment before requesting another code.' });
    }
    console.error('Supabase email OTP send failed:', otpResult.error);
    return res.status(502).json({ error: 'Could not send verification code right now. Please try again.' });
  }

  await saveOtpChallenge(data.email, {
    provider: 'supabase',
    mode: data.mode,
    name: data.name,
    phone: data.phone,
    issuedAt: now,
    expiresAt: now + EMAIL_OTP_TTL_MS
  });

  res.json({
    ok: true,
    expiresInSeconds: 60,
    message: `A verification code has been sent to ${data.email}. It expires in 1 minute.`
  });
}));

r.post('/auth/email-code/verify', emailOtpLimiter, wrap(async (req, res) => {
  if (!supabase || !supabaseAuth) return authUnavailable(res);
  const { data, error } = v.emailCodeVerify(req.body);
  if (error) return res.status(400).json({ error });

  const challenge = await getOtpChallenge(data.email);
  if (!challenge) {
    return res.status(400).json({ error: 'Please request a verification code first.' });
  }
  if (Date.now() > challenge.expiresAt) {
    await deleteOtpChallenge(data.email);
    return res.status(400).json({ error: 'Verification code has expired (1 minute limit). Please request a new code.' });
  }

  if (challenge.provider === 'resend') {
    const attemptHash = crypto.createHash('sha256').update(`${data.email}:${data.code}`).digest('hex');
    if (attemptHash !== challenge.codeHash) {
      return res.status(401).json({ error: 'Incorrect verification code. Please check your email and try again.' });
    }
    await deleteOtpChallenge(data.email);

    if (challenge.mode === 'signup') {
      const created = await supabase.auth.admin.createUser({
        email: data.email,
        email_confirm: true,
        user_metadata: { name: challenge.name, full_name: challenge.name, phone: challenge.phone || null }
      });
      if (created.error && !['email_exists', 'user_already_exists'].includes(created.error.code)) {
        return res.status(502).json({ error: 'Could not complete account creation.' });
      }
    }

    const linkRes = await authCall('session link generation', () => supabase.auth.admin.generateLink({
      type: 'magiclink',
      email: data.email
    }));
    const tokenHash = linkRes.data?.properties?.hashed_token;
    if (linkRes.error || !tokenHash) {
      return res.status(502).json({ error: 'Could not start your session. Please try again.' });
    }
    const client = createIsolatedAuthClient() || supabaseAuth;
    const verified = await authCall('session exchange', () => client.auth.verifyOtp({
      token_hash: tokenHash,
      type: 'magiclink'
    }));
    if (verified.error || !verified.data?.session || !verified.data?.user) {
      return res.status(502).json({ error: 'Could not complete sign-in. Please try again.' });
    }
    return res.json(authResult(verified.data.session, verified.data.user));
  }

  const client = createIsolatedAuthClient() || supabaseAuth;
  const verified = await authCall('email code verification', () => client.auth.verifyOtp({
    email: data.email,
    token: data.code,
    type: 'email'
  }));
  if (verified.error || !verified.data?.session || !verified.data?.user) {
    return res.status(401).json({ error: 'Incorrect or expired verification code. Please try again.' });
  }
  await deleteOtpChallenge(data.email);

  if (challenge.mode === 'signup' && challenge.name) {
    await supabase.auth.admin.updateUserById(verified.data.user.id, {
      user_metadata: {
        ...verified.data.user.user_metadata,
        name: challenge.name,
        full_name: challenge.name,
        ...(challenge.phone ? { phone: challenge.phone } : {})
      }
    }).catch(() => null);
  }

  res.json(authResult(verified.data.session, verified.data.user));
}));

r.post('/auth/forgot-password', passwordResetLimiter, wrap(async (req, res) => {
  if (!supabaseAuth) return authUnavailable(res);
  const { data: email, error } = v.forgotPassword(req.body);
  if (error) return res.status(400).json({ error });
  const genericMessage = 'If an account exists for that email, a password reset link has been sent.';
  const client = createIsolatedAuthClient() || supabaseAuth;
  const result = await authCall('password reset request', () => client.auth.resetPasswordForEmail(email, {
    redirectTo: passwordResetRedirectUrl()
  }));
  if (result.error) {
    if (result.error.code === 'user_not_found' || /user not found/i.test(result.error.message)) {
      return res.json({ message: genericMessage });
    }
    if (result.error.status === 429 || result.error.code === 'over_email_send_rate_limit' || /rate limit/i.test(result.error.message)) {
      return res.status(429).json({ error: 'Too many password reset requests. Please wait a few minutes and try again.' });
    }
    console.error('Supabase password reset email failed:', {
      code: result.error.code,
      status: result.error.status,
      message: result.error.message
    });
    return res.status(502).json({ error: 'Could not send the password reset email right now. Please try again later.' });
  }
  res.json({ message: genericMessage });
}));

r.post('/auth/reset-password', passwordResetLimiter, wrap(async (req, res) => {
  if (!supabase || !supabaseAuth) return authUnavailable(res);
  const { data, error } = v.resetPassword(req.body);
  if (error) return res.status(400).json({ error });
  const invalidTokenError = 'This password reset link is invalid or has expired. Please request a new one.';

  let userId;
  let sessionToken = null;
  if (v.isJwt(data.token)) {
    const verified = await authCall('recovery session verification', () => supabase.auth.getUser(data.token));
    if (verified.error || !verified.data?.user || !v.hasRecoveryMethod(data.token)) {
      return res.status(400).json({ error: invalidTokenError });
    }
    userId = verified.data.user.id;
    sessionToken = data.token;
  } else {
    const client = createIsolatedAuthClient() || supabaseAuth;
    const verified = await authCall('recovery token verification', () => client.auth.verifyOtp({
      token_hash: data.token,
      type: 'recovery'
    }));
    if (verified.error || !verified.data?.user) {
      return res.status(400).json({ error: invalidTokenError });
    }
    userId = verified.data.user.id;
    sessionToken = verified.data.session?.access_token || null;
  }

  const updated = await authCall('password update', () => supabase.auth.admin.updateUserById(userId, {
    password: data.password
  }));
  if (updated.error) {
    if (updated.error.code === 'weak_password' || updated.error.status === 400) {
      return res.status(400).json({ error: updated.error.message });
    }
    console.error('Supabase password update failed:', {
      code: updated.error.code,
      status: updated.error.status,
      message: updated.error.message
    });
    return res.status(502).json({ error: 'Could not update your password right now. Please try again.' });
  }

  if (sessionToken) {
    try {
      const signedOut = await supabase.auth.admin.signOut(sessionToken, 'global');
      if (signedOut.error) console.error('Supabase recovery session sign-out failed:', signedOut.error.message);
    } catch (signOutError) {
      console.error('Supabase recovery session sign-out request failed:', signOutError);
    }
  }

  res.json({ message: 'Your password has been updated. You can now sign in with your new password.' });
}));

r.post('/auth/refresh', wrap(async (req, res) => {
  if (!supabaseAuth) return authUnavailable(res);
  const refreshToken = String(req.body?.refreshToken || req.body?.refresh_token || '').trim();
  if (!refreshToken) return res.status(401).json({ error: 'Refresh token is required.' });
  const client = createIsolatedAuthClient() || supabaseAuth;
  const refreshed = await authCall('session refresh', () => client.auth.refreshSession({ refresh_token: refreshToken }));
  if (refreshed.error || !refreshed.data?.session || !refreshed.data?.user) {
    return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
  }
  res.json(authResult(refreshed.data.session, refreshed.data.user));
}));

r.get('/auth/me', wrap(async (req, res) => {
  if (!supabase) return authUnavailable(res);
  const token = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ error: 'Sign in required.' });
  const result = await authCall('session verification', () => supabase.auth.getUser(token));
  if (result.error) return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
  res.json({ user: authResult({ access_token: '' }, result.data.user).user });
}));

r.get('/branches', requireStaff, (_req, res) => res.json([{ id: 1, name: 'Kurudu, Abuja' }]));
r.get('/branches/summary', requireAdmin, wrap(async (_req, res) => {
  const [users, products, orders] = await Promise.all([
    supabase.auth.admin.listUsers({ perPage: 1000 }),
    list('products'),
    list('orders')
  ]);
  if (users.error) throw new Error(`Could not load staff: ${users.error.message}`);
  res.json([{ id: 1, name: 'Kurudu, Abuja', staff: users.data.users.filter((user) => user.user_metadata?.role === 'staff').length, products: products.filter((product) => !product.archived).length, revenue_today: orders.filter((order) => order.status === 'completed').reduce((sum, order) => sum + Number(order.total || 0), 0) }]);
}));

r.get('/staff', requireAdmin, wrap(async (_req, res) => {
  const result = await supabase.auth.admin.listUsers({ perPage: 1000 });
  if (result.error) throw new Error(`Could not load staff: ${result.error.message}`);
  res.json(result.data.users.filter((user) => user.user_metadata?.role === 'staff').map((user) => ({
    id: user.id,
    full_name: user.user_metadata?.full_name || user.user_metadata?.name || '',
    email: user.email,
    active: !user.banned_until,
    last_login: user.last_sign_in_at,
    branch_id: user.user_metadata?.branch_id || 1
  })));
}));

r.get('/staff/all', requireAdmin, wrap(async (req, res) => {
  const result = await supabase.auth.admin.listUsers({ perPage: 1000 });
  if (result.error) throw new Error(`Could not load staff: ${result.error.message}`);
  res.json(result.data.users.filter((user) => user.user_metadata?.role === 'staff').map((user) => ({
    id: user.id,
    full_name: user.user_metadata?.full_name || user.user_metadata?.name || '',
    email: user.email,
    branch_id: user.user_metadata?.branch_id || 1
  })));
}));

r.post('/staff', requireAdmin, wrap(async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const fullName = String(req.body?.full_name || '').trim().slice(0, 100);
  const password = String(req.body?.password || '');
  if (!/^\S+@\S+\.\S+$/.test(email) || fullName.length < 2 || password.length < 8) return res.status(400).json({ error: 'Name, valid email, and password of at least 8 characters are required.' });
  const created = await supabase.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { role: 'staff', full_name: fullName, name: fullName, branch_id: 1, branch_name: 'Kurudu, Abuja' } });
  if (created.error) return res.status(400).json({ error: created.error.message });
  res.status(201).json({ id: created.data.user.id, email, full_name: fullName, active: true, email_sent: false, email_message: 'Share the staff login credentials securely.' });
}));

r.patch('/staff/:id', requireAdmin, wrap(async (req, res) => {
  const current = await supabase.auth.admin.getUserById(req.params.id);
  if (current.error || current.data.user?.user_metadata?.role !== 'staff') return res.status(404).json({ error: 'Staff member not found.' });
  const metadata = { ...current.data.user.user_metadata };
  if (req.body?.branch_id !== undefined) metadata.branch_id = req.body.branch_id ? Number(req.body.branch_id) : null;
  if (req.body?.active !== undefined) {
    const updated = await supabase.auth.admin.updateUserById(req.params.id, { ban_duration: req.body.active ? 'none' : '876000h', user_metadata: metadata });
    if (updated.error) throw new Error(`Could not update staff: ${updated.error.message}`);
  } else if (req.body?.password) {
    if (String(req.body.password).length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    const updated = await supabase.auth.admin.updateUserById(req.params.id, { password: String(req.body.password), user_metadata: metadata });
    if (updated.error) throw new Error(`Could not update staff: ${updated.error.message}`);
  } else {
    const updated = await supabase.auth.admin.updateUserById(req.params.id, { user_metadata: metadata });
    if (updated.error) throw new Error(`Could not update staff: ${updated.error.message}`);
  }
  res.json({ ok: true });
}));

r.get('/catalog', wrap(async (req, res) => {
  await productOverridesReady;
  const cat = String(req.query.category || 'clothing');
  if (!['clothing', 'shoes', 'bags', 'accessories', 'sale'].includes(cat)) return res.status(400).json({ error: 'Unknown category' });
  const catalogue = activeCatalog();
  const all = (cat === 'sale' ? catalogue.filter((i) => i.compareAt) : catalogue.filter((i) => i.category === cat));
  const sub = String(req.query.sub || '');
  let rows = all.filter((i) => (!sub || i.sub === sub) && (req.query.inStock !== '1' || stateOf(i) !== 'out'));
  const sort = String(req.query.sort || 'newest');
  rows = [...rows].sort(sort === 'price-asc' ? (a, b) => a.price - b.price : sort === 'price-desc' ? (a, b) => b.price - a.price : (a, b) => b.drop - a.drop);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 8, 1), 24);
  const pages = Math.max(Math.ceil(rows.length / limit), 1);
  const page = Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), pages);
  const subs = (SUBS[cat] || []).map(([id, label]) => ({ id, label, count: all.filter((i) => i.sub === id).length })).filter((s) => s.count > 0);
  res.json({ items: rows.slice((page - 1) * limit, page * limit).map(pub), total: rows.length, categoryTotal: all.length, page, pages, subs });
}));

r.get('/products/:slug', wrap(async (req, res) => {
  await productOverridesReady;
  if (archivedProductSlugs.has(req.params.slug)) return res.status(404).json({ error: 'Product not found' });
  const product = getProduct(req.params.slug);
  if (!product) return res.status(404).json({ error: 'Product not found' });
  if (product.slug !== MAIN.slug) {
    const catalogue = activeCatalog();
    const same = catalogue.filter((i) => i.category === catalogue.find((x) => x.slug === product.slug)?.category && i.slug !== product.slug).slice(0, 4);
    return res.json({ product, reviews: [], related: { alike: same.map((i) => ({ slug: i.slug, tag: i.kicker, series: i.spec || '', name: i.name, price: i.price, img: i.img })) }, config: cfg() });
  }
  const stored = (await list('reviews')).filter((x) => x.approved);
  const reviews = [...stored, ...SEED_REVIEWS].sort((a, b) => b.createdAt - a.createdAt || 0).slice(0, 9);
  res.json({ product, reviews, related: { look: LOOK, alike: ALIKE }, config: cfg() });
}));

const inventoryProduct = (item) => ({
  id: item.id || item.slug,
  slug: item.slug,
  name: item.name,
  category: item.category || 'clothing',
  price: Number(item.price) || 0,
  stock: Number(item.inventoryStock ?? (stateOf(item) === 'out' ? 0 : 1)),
  image_url: item.image_url || item.img || null
});

const adminProductView = (product) => ({
  id: product.id || product.slug,
  slug: product.slug,
  name: product.name,
  category: product.category || 'clothing',
  price: Number(product.price) || 0,
  compareAt: product.compareAt ?? null,
  stock: product.stock || 'in',
  kicker: product.kicker || product.eyebrow || 'Ranktel collection',
  spec: product.spec || '',
  blurb: product.blurb || product.description || '',
  image_url: product.image_url || product.img || product.images?.[0] || '',
  colors: (product.colors || ['black']).map((color) => typeof color === 'string' ? color : color.name).filter(Boolean),
  sizeType: product.sizeType || (product.sizeChart ? 'waist' : null) || { clothing: 'alpha', shoes: 'shoe', bags: 'one', accessories: 'belt' }[product.category] || 'alpha',
  rangeStart: product.range?.[0] || 36,
  rangeEnd: product.range?.[1] || 46,
  ...(Array.isArray(product.sizes) ? { sizes: product.sizes } : {}),
  ...(Array.isArray(product.colorVariants) ? { colorVariants: product.colorVariants } : {})
});

r.get('/products', requireStaff, wrap(async (_req, res) => {
  await productOverridesReady;
  const stored = (await list('products')).filter((item) => !item.archived);
  const storedSlugs = new Set(stored.map((item) => item.slug));
  const catalogue = activeCatalog().filter((item) => !storedSlugs.has(item.slug)).map(inventoryProduct);
  res.json([...stored.map(inventoryProduct), ...catalogue]);
}));

r.post('/products', requireAdmin, wrap(async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 120);
  const category = String(req.body?.category || 'clothing').trim().slice(0, 60);
  const price = Number(req.body?.price);
  const inventoryStock = Number(req.body?.stock);
  const imageUrl = req.body?.image_url == null ? null : String(req.body.image_url).slice(0, 2_800_000);
  if (name.length < 2 || !Number.isFinite(price) || price < 0 || !Number.isInteger(inventoryStock) || inventoryStock < 0) {
    return res.status(400).json({ error: 'Name, non-negative price, and whole-number stock are required.' });
  }
  const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
  const row = await add('products', { slug, name, category, price, inventoryStock, image_url: imageUrl, colors: ['black'] });
  registerProduct(row);
  res.status(201).json(inventoryProduct(row));
}));

r.put('/products/:id', requireAdmin, wrap(async (req, res) => {
  const price = Number(req.body?.price);
  const inventoryStock = Number(req.body?.stock);
  if (!Number.isFinite(price) || price < 0 || !Number.isInteger(inventoryStock) || inventoryStock < 0) return res.status(400).json({ error: 'Price and stock are invalid.' });
  const current = await find('products', (item) => item.id === req.params.id || item.slug === req.params.id);
  if (!current) return res.status(404).json({ error: 'Product not found.' });
  const row = await update('products', (item) => item.id === current.id, { price, inventoryStock, image_url: req.body?.image_url == null ? current.image_url || null : String(req.body.image_url).slice(0, 2_800_000) });
  applyProductOverride(row);
  res.json(inventoryProduct(row));
}));

r.delete('/products/:id', requireAdmin, wrap(async (req, res) => {
  const current = await find('products', (item) => item.id === req.params.id || item.slug === req.params.id);
  if (!current) return res.status(404).json({ error: 'Product not found.' });
  const removed = await update('products', (item) => item.id === current.id, { archived: true });
  res.json({ ok: true, product: inventoryProduct(removed) });
}));

r.post('/newsletter', wrap(async (req, res) => {
  const { data, error } = v.email(req.body?.email);
  if (error) return res.status(400).json({ error });
  if (!(await find('subscribers', (x) => x.email === data))) await add('subscribers', { email: data });
  res.status(201).json({ ok: true, message: 'You are on the list. Watch your inbox for private drops.' });
}));

r.post('/reviews', wrap(async (req, res) => {
  const { data, error } = v.review(req.body);
  if (error) return res.status(400).json({ error });
  await add('reviews', { ...data, verified: false, approved: false });
  res.status(201).json({ ok: true, message: 'Thank you. Your appraisal will appear once approved.' });
}));

r.post('/promo/validate', wrap(async (req, res) => {
  await productOverridesReady;
  const code = String(req.body?.code || '').trim();
  if (!code) return res.status(400).json({ error: 'Enter a promo code.' });
  const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!rawItems.length || rawItems.length > 20) return res.status(400).json({ error: 'Your bag is empty.' });
  let subtotal = 0;
  for (const item of rawItems) {
    if (archivedProductSlugs.has(item?.slug)) return res.status(400).json({ error: 'An item in your bag is no longer available.' });
    const product = getProduct(item?.slug);
    if (!product) return res.status(400).json({ error: 'An item in your bag is no longer available.' });
    const qty = Math.min(Math.max(parseInt(item?.qty, 10) || 1, 1), 5);
    subtotal += (Number(product.price) || 0) * qty;
  }
  const result = v.promoDiscount(code, subtotal);
  if (result.error) return res.status(400).json({ error: result.error });
  res.json({
    code: result.data.code,
    percent: result.data.percent,
    label: result.data.label,
    subtotal,
    discount: result.data.discount,
    total: Math.max(subtotal - result.data.discount, 0)
  });
}));

r.post('/orders', wrap(async (req, res) => {
  await productOverridesReady;
  const user = await getUser(req);
  if (!user) return res.status(401).json({ error: 'Please sign in first before checkout.' });
  if (Array.isArray(req.body?.items) && req.body.items.some((item) => archivedProductSlugs.has(item.slug))) return res.status(400).json({ error: 'An item in your bag is no longer available.' });
  const { data, error } = v.order(req.body, shippingFee(), v.FREE_DELIVERY_THRESHOLD);
  if (error) return res.status(400).json({ error });
  if (data.payment === 'paystack' && !paystack.paystackEnabled()) return res.status(503).json({ error: 'Online payment is not available right now. Choose Pay at Store or try again later.' });
  const orderNo = 'RK-' + crypto.randomBytes(4).toString('hex').toUpperCase();
  const trackingId = 'RT-' + crypto.randomBytes(5).toString('hex').toUpperCase();
  const referralCode = String(req.body.referralCode || '').trim().toUpperCase();
  const status = data.payment === 'store' ? 'awaiting_store_payment' : 'pending_payment';
  const row = await add('orders', { userId: user.id, orderNo, trackingId, ...data, ...(referralCode.match(/^RK-[A-Z0-9]{8}$/) ? { referralCode } : {}), status, tracking: initialTracking(status), ...(data.payment === 'store' ? { holdUntil: new Date(Date.now() + 48 * 36e5).toISOString() } : {}) });
  if (data.payment === 'store') return res.status(201).json({ orderNo, trackingId, subtotal: data.subtotal, discount: data.discount, ...(data.promoCode ? { promoCode: data.promoCode } : {}), total: data.total, pickup: true, pickupStore: data.pickupStore, holdUntil: row.holdUntil });
  try {
    const requestedCallback = typeof req.body?.callbackUrl === 'string'
      && /^https?:\/\/((www\.)?ranktel\.store|localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(req.body.callbackUrl)
      ? req.body.callbackUrl
      : `${origin()}/order-confirmed`;
    const t = await paystack.initialize({ email: data.customer.email, amountNaira: data.total, reference: orderNo, callbackUrl: requestedCallback, metadata: { orderId: row.id } });
    res.status(201).json({ orderNo, trackingId, subtotal: data.subtotal, discount: data.discount, ...(data.promoCode ? { promoCode: data.promoCode } : {}), total: data.total, authorizationUrl: t.authorization_url });
  } catch (e) {
    console.error(e);
    res.status(502).json({ error: 'Could not start payment. Please try again.' });
  }
}));

r.get('/orders/mine', requireUser, wrap(async (req, res) => {
  const orders = (await list('orders')).filter((order) => order.userId === req.user.id || order.customer?.email?.toLowerCase() === req.user.email?.toLowerCase());
  res.json({ orders });
}));

r.get('/orders/incoming', requireStaff, wrap(async (_req, res) => {
  const orders = (await list('orders'))
    .filter((order) => !['pending_payment', 'cancelled', 'completed'].includes(order.status))
    .map((order) => ({ ...order, tracking: order.tracking || initialTracking(order.status, order.createdAt) }));
  res.json({ orders });
}));

r.patch('/orders/:orderNo/status', requireStaff, wrap(async (req, res) => {
  const { status, location, eta, note } = req.body || {};
  if (!TRACKING_STATUSES.includes(status)) return res.status(400).json({ error: `status must be one of ${TRACKING_STATUSES.join(', ')}` });
  const changes = v.trackingChanges({ location, eta, note });
  if (changes.error) return res.status(400).json({ error: changes.error });
  const current = await find('orders', (order) => order.orderNo === req.params.orderNo);
  if (!current) return res.status(404).json({ error: 'Order not found.' });
  const paymentError = v.orderPaymentStatusError(current, status);
  if (paymentError) return res.status(409).json({ error: paymentError });
  const row = await update('orders', (order) => order.orderNo === req.params.orderNo, {
    status,
    processedBy: req.user.id,
    tracking: updateTracking(current.tracking, status, changes.data)
  });
  publish(row.trackingId, publicTracking(row));
  res.json(row);
}));

r.get('/orders/track/:trackingId', requireUser, wrap(async (req, res) => {
  const order = await find('orders', (item) => item.trackingId === req.params.trackingId);
  if (!ownsOrder(order, req.user)) return res.status(404).json({ error: 'Tracking record not found.' });
  res.json(publicTracking(order));
}));

r.get('/orders/track/:trackingId/stream', requireUser, async (req, res, next) => {
  try {
    const order = await find('orders', (item) => item.trackingId === req.params.trackingId);
    if (!ownsOrder(order, req.user)) return res.status(404).json({ error: 'Tracking record not found.' });
    res.status(200).set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.flushHeaders();
    res.write(`event: tracking.updated\ndata: ${JSON.stringify(publicTracking(order))}\n\n`);
    const unsubscribe = subscribe(order.trackingId, res);
    const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 25000);
    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  } catch (error) {
    next(error);
  }
});

r.get('/referrals', requireUser, wrap(async (req, res) => {
  const code = `RK-${req.user.id.replace(/-/g, '').slice(0, 8).toUpperCase()}`;
  const referred = (await list('orders')).filter((order) => order.referralCode === code && order.status === 'paid');
  res.json({ code, completed: referred.length, earned: referred.length * referralReward() });
}));

async function markPaidIfValid(tx) {
  const order = await find('orders', (o) => o.orderNo === tx.reference);
  if (!order) return null;
  if (order.payment === 'paystack' && tx.status === 'success' && tx.amount === order.total * 100 && tx.currency === 'NGN') {
    if (order.status === 'paid') return order;
    const next = await update('orders', (o) => o.orderNo === tx.reference, { status: 'paid', paidAt: new Date().toISOString(), tracking: updateTracking(order.tracking, 'paid') });
    publish(next.trackingId, publicTracking(next));
    return next;
  }
  return order;
}

r.get('/orders/verify/:reference', wrap(async (req, res) => {
  if (!paystack.paystackEnabled()) return res.status(503).json({ error: 'Payments unavailable' });
  const tx = await paystack.verify(req.params.reference);
  const order = await markPaidIfValid(tx);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  res.json({
    orderNo: order.orderNo,
    trackingId: order.trackingId,
    status: order.status,
    total: order.total,
    subtotal: order.subtotal,
    discount: order.discount,
    shipping: order.shipping,
    payment: order.payment,
    delivery: order.delivery,
    pickup: order.delivery === 'pickup',
    pickupStore: order.pickupStore || null,
    items: order.items || [],
    customer: order.customer || null,
  });
}));

r.post('/webhooks/paystack', wrap(async (req, res) => {
  if (!paystack.validSignature(req.rawBody, req.get('x-paystack-signature'))) return res.sendStatus(401);
  if (req.body?.event === 'charge.success') await markPaidIfValid(req.body.data);
  res.sendStatus(200);
}));

r.post('/admin/orders/:orderNo/confirm', adminOnly, wrap(async (req, res) => {
  const current = await find('orders', (order) => order.orderNo === req.params.orderNo);
  if (!current) return res.status(404).json({ error: 'Order not found.' });
  if (current.payment !== 'store' || current.status !== 'awaiting_store_payment') {
    return res.status(409).json({ error: 'Only store-payment orders awaiting payment can be confirmed here.' });
  }
  const paidAt = new Date().toISOString();
  const row = await update('orders', (order) => order.orderNo === current.orderNo, {
    status: 'paid',
    paidAt,
    paymentConfirmedBy: 'admin',
    tracking: updateTracking(current.tracking, 'paid', { note: 'Payment confirmed at store.' })
  });
  publish(row.trackingId, publicTracking(row));
  res.json(row);
}));

r.get('/admin/orders', adminOnly, wrap(async (_req, res) => res.json(await list('orders'))));
r.get('/admin/updates', adminOnly, wrap(async (_req, res) => {
  res.json({ updates: await getPublicUpdates() });
}));
r.post('/admin/updates', adminOnly, wrap(async (req, res) => {
  const { data, error } = v.latestUpdate(req.body);
  if (error) return res.status(400).json({ error });
  const updateRow = await add('updates', data);
  res.status(201).json({ update: updateRow });
}));
r.patch('/admin/updates/:id', adminOnly, wrap(async (req, res) => {
  const { data, error } = v.latestUpdatePatch(req.body);
  if (error) return res.status(400).json({ error });
  const updateRow = await update('updates', (item) => item.id === req.params.id, { ...data, updatedAt: new Date().toISOString() });
  if (!updateRow) return res.status(404).json({ error: 'Update not found.' });
  res.json({ update: updateRow });
}));
r.delete('/admin/updates/:id', adminOnly, wrap(async (req, res) => {
  const updateRow = await remove('updates', (item) => item.id === req.params.id);
  if (!updateRow) return res.status(404).json({ error: 'Update not found.' });
  res.json({ ok: true, id: updateRow.id });
}));
r.post('/admin/uploads', adminOnly, (req, res, next) => {
  express.raw({ type: (request) => /^image\/|^multipart\/form-data/i.test(request.get('content-type') || ''), limit: '5mb' })(req, res, next);
}, wrap(async (req, res) => {
  const requestType = req.get('content-type') || '';
  const upload = requestType.toLowerCase().startsWith('multipart/form-data')
    ? multipartImage(req.body, requestType)
    : { image: req.body, contentType: requestType.split(';')[0].trim().toLowerCase() };
  if (!upload || !Buffer.isBuffer(upload.image) || !upload.image.length) return res.status(400).json({ error: 'Choose a JPEG, PNG, or WebP image file.' });
  const { image, contentType } = upload;
  if (!validImage(image, contentType)) return res.status(415).json({ error: 'Image content does not match JPEG, PNG, or WebP format.' });
  const extension = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[contentType];
  const filename = `${crypto.randomUUID()}.${extension}`;
  if (!supabase) return res.status(503).json({ error: 'Image storage is not configured. Configure Supabase Storage on the backend and try again.' });
  const bucket = supabase.storage.from(imageBucket());
  const { error } = await bucket.upload(filename, image, { contentType, cacheControl: '86400', upsert: false });
  if (error) {
    console.error('Supabase image upload failed:', error.message);
    return res.status(502).json({ error: 'Could not save the image to Supabase Storage. Check the configured public bucket and try again.' });
  }
  const { data } = bucket.getPublicUrl(filename);
  res.status(201).json({ image_url: data.publicUrl });
}));
r.get('/admin/products', adminOnly, wrap(async (_req, res) => {
  await productOverridesReady;
  const products = [
    ...(!archivedProductSlugs.has(MAIN.slug) ? [MAIN] : []),
    ...activeCatalog().filter((product) => product.slug !== MAIN.slug)
  ];
  res.json(products.map(adminProductView));
}));
r.post('/admin/products', adminOnly, wrap(async (req, res) => {
  const { data, error } = v.adminProduct(req.body);
  if (error) return res.status(400).json({ error });
  const slugBase = data.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'product';
  const slug = `${slugBase}-${crypto.randomBytes(4).toString('hex')}`;
  const row = await add('products', { slug, ...data });
  archivedProductSlugs.delete(slug);
  registerProduct(row);
  res.status(201).json({ product: adminProductView(CATALOG.find((item) => item.slug === slug)) });
}));
r.patch('/admin/products/:slug', adminOnly, wrap(async (req, res) => {
  await productOverridesReady;
  const product = archivedProductSlugs.has(req.params.slug) ? null : [MAIN, ...CATALOG].find((item) => item.slug === req.params.slug);
  if (!product) return res.status(404).json({ error: 'Product not found.' });
  const { data: patch, error } = v.adminProductPatch(req.body);
  if (error) return res.status(400).json({ error });
  applyProductOverride({ slug: product.slug, ...patch });
  await update('products', (item) => item.slug === product.slug, patch) || await add('products', { slug: product.slug, ...patch });
  res.json({ product: adminProductView(product) });
}));
r.delete('/admin/products/:slug', adminOnly, wrap(async (req, res) => {
  await productOverridesReady;
  const product = archivedProductSlugs.has(req.params.slug) ? null : [MAIN, ...CATALOG].find((item) => item.slug === req.params.slug);
  if (!product) return res.status(404).json({ error: 'Product not found.' });
  const existing = await find('products', (item) => item.slug === product.slug);
  if (existing) await update('products', (item) => item.id === existing.id, { archived: true });
  else await add('products', { slug: product.slug, archived: true });
  archivedProductSlugs.add(product.slug);
  res.json({ ok: true, slug: product.slug });
}));
r.get('/admin/subscribers', adminOnly, wrap(async (_req, res) => res.json(await list('subscribers'))));
r.post('/admin/outreach', adminOnly, wrap(async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const subject = String(req.body?.subject || '').trim().slice(0, 160);
  const message = String(req.body?.message || '').trim().slice(0, 2000);
  if (!/^\S+@\S+\.\S+$/.test(email) || !subject || !message) return res.status(400).json({ error: 'Customer email, subject and message are required.' });
  const row = await add('outreach', { email, subject, message, status: 'queued' });
  res.status(201).json({ outreach: row, mailto: `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(message)}` });
}));
r.get('/admin/reviews', adminOnly, wrap(async (_req, res) => res.json(await list('reviews'))));
r.post('/admin/reviews/:id/approve', adminOnly, wrap(async (req, res) => {
  const row = await update('reviews', (x) => x.id === req.params.id, { approved: true });
  row ? res.json(row) : res.status(404).json({ error: 'Not found' });
}));
r.post('/admin/orders/:orderNo/status', adminOnly, wrap(async (req, res) => {
  const { status, location, eta, note } = req.body || {};
  if (!TRACKING_STATUSES.includes(status)) return res.status(400).json({ error: `status must be one of ${TRACKING_STATUSES.join(', ')}` });
  const changes = v.trackingChanges({ location, eta, note });
  if (changes.error) return res.status(400).json({ error: changes.error });
  const current = await find('orders', (order) => order.orderNo === req.params.orderNo);
  if (!current) return res.status(404).json({ error: 'Not found' });
  const paymentError = v.orderPaymentStatusError(current, status);
  if (paymentError) return res.status(409).json({ error: paymentError });
  const row = await update('orders', (o) => o.orderNo === req.params.orderNo, {
    status,
    tracking: updateTracking(current.tracking, status, changes.data)
  });
  publish(row.trackingId, publicTracking(row));
  res.json(row);
}));

export default r;
