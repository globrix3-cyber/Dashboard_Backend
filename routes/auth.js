const express     = require('express');
const router      = express.Router();
const authService = require('../services/authService');
const { recordLogin, recordSignup } = require('../utils/userActivity');
const validate    = require('../middleware/validate');
const { authenticateToken } = require('../middleware/auth');
const { credentials: credentialLimiter, emails: emailLimiter } = require('../middleware/rateLimit');

router.post('/send-otp',
  emailLimiter,
  validate({
    email: { required: true, type: 'string', isEmail: true },
  }),
  async (req, res, next) => {
    try {
      await authService.sendVerificationOtp({ email: req.body.email });
      res.json({ message: 'Verification code sent to your email' });
    } catch (err) { next(err); }
  }
);

router.post('/register',
  credentialLimiter,
  validate({
    email:    { required: true, type: 'string', isEmail: true },
    password: { required: true, type: 'string', minLength: 8 },
    role:     { required: true, type: 'string' },
    otp:      { required: true, type: 'string', minLength: 6 },
  }),
  async (req, res, next) => {
    try {
      const result = await authService.register(req.body);
      if (result?.user?.id) recordSignup(req, result.user.id);
      res.status(201).json({ message: 'Registration successful', data: result });
    } catch (err) { next(err); }
  }
);

router.post('/login',
  credentialLimiter,
  validate({
    email:    { required: true, type: 'string', isEmail: true },
    password: { required: true, type: 'string' },
  }),
  async (req, res, next) => {
    try {
      const { email, password } = req.body;
      const result = await authService.login({
        email,
        password,
        device_info: req.headers['user-agent'],
        ip_address:  req.ip,
      });
      if (result?.user?.id) recordLogin(req, result.user.id);
      res.json({ message: 'Login successful', data: result });
    } catch (err) { next(err); }
  }
);

router.post('/refresh', async (req, res, next) => {
  try {
    const { refresh_token } = req.body;
    if (!refresh_token) {
      return res.status(400).json({ error: 'refresh_token is required', code: 'VALIDATION_ERROR' });
    }
    const result = await authService.refresh({
      refresh_token,
      device_info: req.headers['user-agent'],
      ip_address:  req.ip,
    });
    res.json({ data: result });
  } catch (err) { next(err); }
});

router.post('/logout', async (req, res, next) => {
  try {
    const { refresh_token } = req.body;
    await authService.logout({ refresh_token });
    res.json({ message: 'Logged out successfully' });
  } catch (err) { next(err); }
});

router.post('/forgot-password',
  emailLimiter,
  validate({
    email: { required: true, type: 'string', isEmail: true },
  }),
  async (req, res, next) => {
    try {
      await authService.forgotPassword({ email: req.body.email });
      res.json({ message: 'Reset PIN sent. Check your inbox.' });
    } catch (err) { next(err); }
  }
);

router.post('/reset-password',
  credentialLimiter,
  validate({
    email:        { required: true, type: 'string', isEmail: true },
    pin:          { required: true, type: 'string', minLength: 6 },
    new_password: { required: true, type: 'string', minLength: 8 },
  }),
  async (req, res, next) => {
    try {
      const { email, pin, new_password } = req.body;
      await authService.resetPassword({ email, pin, new_password });
      res.json({ message: 'Password reset successful. You can now log in with your new password.' });
    } catch (err) { next(err); }
  }
);

module.exports = router;