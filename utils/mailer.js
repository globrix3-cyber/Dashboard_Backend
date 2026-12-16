const { Resend } = require('resend');
const logger     = require('./logger');

// Resend sends over HTTPS — works on Railway (and any host) unlike SMTP.
const resend = new Resend(process.env.RESEND_API_KEY);
const FROM   = 'Globrixa <noreply@globrixa.com>';
// Replies to customer emails reach the team's inbox instead of the unmonitored noreply address.
const SUPPORT = process.env.SUPPORT_EMAIL || 'support@globrixa.com';

async function sendPasswordResetPin(to, pin) {
  const { error } = await resend.emails.send({
    from:    FROM,
    replyTo: SUPPORT,
    to:      [to],
    subject: 'Your Globrixa password reset PIN',
    text:    `Your password reset PIN is ${pin}. It expires in 15 minutes. If you didn't request this, you can safely ignore this email.`,
    html: `
      <div style="font-family: 'DM Sans', Arial, sans-serif; max-width: 480px; margin: 0 auto; color: #1C1815;">
        <h2 style="font-family: Georgia, serif; color: #1C1815;">Reset your Globrixa password</h2>
        <p>Use the PIN below to set a new password. It expires in <strong>15 minutes</strong>.</p>
        <div style="font-size: 32px; font-weight: 700; letter-spacing: 8px; background: #FDF8F2; border: 1.5px solid #E8E2D8; border-radius: 10px; padding: 16px 24px; text-align: center; margin: 20px 0;">
          ${pin}
        </div>
        <p style="font-size: 13px; color: #7A7068;">If you didn't request a password reset, you can safely ignore this email — your password won't be changed.</p>
      </div>
    `,
  });

  if (error) {
    logger.error('Resend email failed', { to, error: error.message, code: error.name });
    const err = new Error('Email delivery failed');
    err.code  = error.name;
    throw err;
  }

  logger.info('Password reset PIN email sent', { to });
}

async function sendEmailVerificationOtp(to, otp) {
  const { error } = await resend.emails.send({
    from:    FROM,
    replyTo: SUPPORT,
    to:      [to],
    subject: `${otp} is your Globrixa verification code`,
    text:    `Your Globrixa email verification code is ${otp}. It expires in 10 minutes. If you didn't create an account, ignore this email.`,
    html: `
      <div style="font-family: 'DM Sans', Arial, sans-serif; max-width: 480px; margin: 0 auto; color: #1C1815;">
        <h2 style="font-family: Georgia, serif; color: #1C1815;">Verify your Globrixa account</h2>
        <p>Use the code below to complete your registration. It expires in <strong>10 minutes</strong>.</p>
        <div style="font-size: 36px; font-weight: 700; letter-spacing: 10px; background: #FDF8F2; border: 1.5px solid #E8E2D8; border-radius: 10px; padding: 16px 24px; text-align: center; margin: 20px 0; color: #C4773A;">
          ${otp}
        </div>
        <p style="font-size: 13px; color: #7A7068;">If you didn't create a Globrixa account, you can safely ignore this email — no account will be created.</p>
      </div>
    `,
  });

  if (error) {
    logger.error('Resend verification OTP failed', { to, error: error.message, code: error.name });
    const err = new Error('Email delivery failed');
    err.code  = error.name;
    throw err;
  }

  logger.info('Email verification OTP sent', { to });
}

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// New Contact us enquiry -> the team's inbox. Reply-To is the visitor, so "Reply" answers them directly.
async function sendContactEnquiryAlert({ id, firstName, company, email, phone, consent, message }) {
  const to = (process.env.CONTACT_ALERT_EMAIL || 'support@globrixa.com').split(',').map((s) => s.trim()).filter(Boolean);
  const name = company ? `${firstName} (${company})` : firstName;
  const callLine = consent ? `Yes - call ${phone}` : 'No - reply by email';
  const { error } = await resend.emails.send({
    from:    FROM,
    to,
    replyTo: email,
    subject: `New enquiry from ${name} (#${id})`,
    text:    `New Contact us enquiry #${id}\n\nName: ${firstName}\nCompany: ${company || '-'}\nEmail: ${email}\nPhone: ${phone || '-'}\nPermission to call: ${callLine}\n\n${message}\n\nReply to this email to answer ${firstName} directly. All enquiries: Admin dashboard > Enquiries.`,
    html: `
      <div style="font-family: 'DM Sans', Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #2B2016;">
        <h2 style="font-family: Georgia, serif; font-weight: 400; color: #5B4632;">New enquiry from ${escapeHtml(name)}</h2>
        <table style="font-size: 14px; border-collapse: collapse; margin: 12px 0 18px;">
          <tr><td style="padding: 4px 16px 4px 0; color: #79634E;">Company</td><td>${escapeHtml(company || '-')}</td></tr>
          <tr><td style="padding: 4px 16px 4px 0; color: #79634E;">Email</td><td><a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a></td></tr>
          <tr><td style="padding: 4px 16px 4px 0; color: #79634E;">Phone</td><td>${escapeHtml(phone || '-')}</td></tr>
          <tr><td style="padding: 4px 16px 4px 0; color: #79634E;">May we call?</td><td>${escapeHtml(callLine)}</td></tr>
        </table>
        <div style="white-space: pre-wrap; background: #FDF9F1; border: 1px solid #E3D5C1; border-radius: 6px; padding: 16px; font-size: 15px; line-height: 1.5;">${escapeHtml(message)}</div>
        <p style="font-size: 13px; color: #79634E; margin-top: 18px;">Reply to this email to answer ${escapeHtml(firstName)} directly. Every enquiry is also listed under Admin dashboard &rsaquo; Enquiries (#${id}).</p>
      </div>
    `,
  });
  if (error) {
    const err = new Error(error.message || 'Email delivery failed');
    err.code = error.name;
    throw err;
  }
  logger.info('Contact enquiry alert sent', { id });
}

module.exports = { sendPasswordResetPin, sendEmailVerificationOtp, sendContactEnquiryAlert };
