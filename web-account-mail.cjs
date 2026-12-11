'use strict';
// E-mails envoyés aux inscrits du site (annonces de l'admin), via l'API transactionnelle de Brevo.
// Variables Render : BREVO_API_KEY (clé API v3), BREVO_SENDER_EMAIL (expéditeur validé dans Brevo),
// BREVO_SENDER_NAME (facultatif), SITE_URL (facultatif), MAIL_SECRET (facultatif, signe les liens de désinscription).
const crypto = require('node:crypto');

const SITE_URL = (process.env.SITE_URL || 'https://english-mateai.vercel.app').replace(/\/+$/, '');
const secret = () => process.env.MAIL_SECRET || process.env.SUPABASE_SECRET_KEY || process.env.WEB_DATABASE_URL || process.env.ADMIN_DATABASE_URL || 'englishmate';

const escapeHtml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function unsubscribeToken(accountId) {
  const signature = crypto.createHmac('sha256', secret()).update(`unsubscribe:${accountId}`).digest('base64url').slice(0, 32);
  return `${accountId}.${signature}`;
}

function readUnsubscribeToken(token) {
  const [accountId, signature] = String(token || '').split('.');
  if (!accountId || !signature) return null;
  const expected = unsubscribeToken(accountId).split('.')[1];
  if (signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  return accountId;
}

function mailConfigured() {
  return Boolean(process.env.BREVO_API_KEY && process.env.BREVO_SENDER_EMAIL);
}

// {prénom} : les comptes Web n'ont pas de prénom, on le retire proprement (« Salut {prénom} ! » → « Salut ! »)
const withoutName = text => String(text).replace(/\s*\{pr[ée]nom\}/gi, '');

function renderMail(subject, text, accountId) {
  const body = withoutName(text).trim();
  const unsubscribe = `${SITE_URL}/api/account/unsubscribe?t=${encodeURIComponent(unsubscribeToken(accountId))}`;
  const practice = `${SITE_URL}/app/tutor`;
  const paragraphs = body.split(/\n{2,}/).map(part => `<p style="margin:0 0 16px;font-size:16px;line-height:1.55;color:#131b35">${escapeHtml(part).replace(/\n/g, '<br>')}</p>`).join('');
  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#fbf9f3;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fbf9f3;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #e4e3df;border-radius:20px">
<tr><td style="padding:28px 32px 8px"><img src="${SITE_URL}/email-logo.png" width="48" height="48" alt="EnglishMate AI" style="display:block;border-radius:12px">
<p style="margin:12px 0 0;font-size:20px;font-weight:bold;color:#131b35">EnglishMate <span style="color:#274cee">AI</span></p></td></tr>
<tr><td style="padding:16px 32px 8px">${paragraphs}</td></tr>
<tr><td style="padding:0 32px 12px"><a href="${practice}" style="display:inline-block;padding:14px 26px;border-radius:30px;background:#274cee;color:#ffffff;font-size:16px;font-weight:bold;text-decoration:none">💬 Parler avec Nova</a></td></tr>
<tr><td style="padding:0 32px 24px"><p style="margin:0;font-size:13px;color:#667781">Ou copie ce lien : <a href="${practice}" style="color:#274cee">${practice}</a></p></td></tr>
<tr><td style="padding:18px 32px 26px;border-top:1px solid #eeede8"><p style="margin:0;font-size:12px;line-height:1.5;color:#8a93a6">Tu reçois cet e-mail parce que tu as un compte EnglishMate AI.<br><a href="${unsubscribe}" style="color:#8a93a6">Ne plus recevoir ces e-mails</a></p></td></tr>
</table></td></tr></table></body></html>`;
  const textContent = `${body}\n\n💬 Parler avec Nova : ${practice}\n\n—\nTu reçois cet e-mail parce que tu as un compte EnglishMate AI.\nNe plus recevoir ces e-mails : ${unsubscribe}`;
  return { html, textContent, unsubscribe };
}

async function sendMail(to, subject, text, accountId) {
  const { html, textContent, unsubscribe } = renderMail(subject, text, accountId);
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: { email: process.env.BREVO_SENDER_EMAIL, name: process.env.BREVO_SENDER_NAME || 'EnglishMate AI' },
      to: [{ email: to }],
      subject,
      htmlContent: html,
      textContent,
      headers: { 'List-Unsubscribe': `<${unsubscribe}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
      tags: ['annonce'],
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    throw Object.assign(new Error(detail.message || `Brevo ${response.status}`), { status: response.status });
  }
}

let mailing = null;
let lastMailing = { key: '', at: 0 };

// Envoie l'annonce à chaque inscrit ; s'arrête net si Brevo refuse la clé ou si le quota du jour est atteint
async function broadcastMail(subject, text, recipients) {
  if (!mailConfigured()) throw Object.assign(new Error('Ajoute BREVO_API_KEY et BREVO_SENDER_EMAIL dans les variables Render pour envoyer des e-mails.'), { status: 503 });
  if (mailing) throw Object.assign(new Error('Un envoi est déjà en cours.'), { status: 409 });
  const key = `${subject}\n${text}`;
  if (lastMailing.key === key && Date.now() - lastMailing.at < 3600000) throw Object.assign(new Error('Cet e-mail a déjà été envoyé il y a moins d’une heure.'), { status: 409 });
  const result = { total: recipients.length, sent: 0, failed: 0, stopped: '' };
  mailing = result;
  try {
    for (const recipient of recipients) {
      try { await sendMail(recipient.email, subject, text, recipient.id); result.sent++; }
      catch (error) {
        if (error.status === 401 || error.status === 402 || error.status === 403 || error.status === 429) {
          result.stopped = error.status === 401 ? 'Clé Brevo refusée.' : 'Brevo a refusé la suite de l’envoi (quota ou compte) : ' + error.message;
          break;
        }
        result.failed++;
        console.warn('E-mail non envoyé :', error.message);
      }
      await new Promise(done => setTimeout(done, 120));
    }
    if (result.sent) lastMailing = { key, at: Date.now() };
    console.log(`📧 Annonce : ${result.sent} e-mails envoyés, ${result.failed} échecs sur ${result.total}${result.stopped ? ` (arrêt : ${result.stopped})` : ''}`);
    return result;
  } finally { mailing = null; }
}

function unsubscribePage(ok) {
  const message = ok ? 'C’est noté : tu ne recevras plus nos e-mails d’annonce. Les e-mails de connexion à ton compte restent envoyés.' : 'Ce lien n’est pas valide.';
  return `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Désinscription · EnglishMate AI</title></head>
<body style="margin:0;font-family:Arial,Helvetica,sans-serif;background:#fbf9f3;color:#131b35;display:grid;place-items:center;min-height:100vh">
<main style="max-width:440px;margin:24px;padding:32px;background:#fff;border:1px solid #e4e3df;border-radius:20px">
<img src="${SITE_URL}/email-logo.png" width="48" height="48" alt="" style="border-radius:12px">
<h1 style="font-size:24px;margin:16px 0 8px">${ok ? 'Désinscription confirmée' : 'Lien invalide'}</h1>
<p style="line-height:1.55;color:#424c65">${message}</p>
<p><a href="${SITE_URL}" style="color:#274cee;font-weight:bold">Retour à EnglishMate AI</a></p></main></body></html>`;
}

// E-mail à un seul inscrit (message personnel de l'admin, ex. anniversaire)
async function sendOneMail(recipient, subject, text) {
  if (!mailConfigured()) throw Object.assign(new Error('Ajoute BREVO_API_KEY et BREVO_SENDER_EMAIL dans les variables Render pour envoyer des e-mails.'), { status: 503 });
  try { await sendMail(recipient.email, subject, text, recipient.id); }
  catch (error) { throw Object.assign(new Error(error.status === 401 ? 'Clé Brevo refusée.' : `Brevo a refusé l’envoi : ${error.message}`), { status: error.status === 401 ? 503 : 502 }); }
  console.log('📧 E-mail personnel envoyé à un inscrit');
  return { sent: 1, email: recipient.email };
}

module.exports = { broadcastMail, sendOneMail, mailConfigured, readUnsubscribeToken, renderMail, unsubscribePage };
