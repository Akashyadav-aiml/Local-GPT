'use strict';
// Seals Google refresh tokens before they go into the database: AES-256-GCM with TOKEN_KEY from .env.
// A copy of the database alone (a backup, a copied folder) does not give access to the Google account;
// someone with both .env and the database still has it. The associated data ties a sealed token to its
// admin, so a token moved to another admin's row does not open.
const crypto = require('node:crypto');
const config = require('./config');

const key = () => (/^[0-9a-f]{64}$/i.test(config.tokenKey) ? Buffer.from(config.tokenKey, 'hex') : null);
const hasKey = () => Boolean(key());

function seal(plain, context) {
  const k = key();
  if (!k) throw new Error('TOKEN_KEY is not set in .env (64 hex characters).');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', k, iv);
  c.setAAD(Buffer.from(String(context)));
  const data = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return ['v1', iv, c.getAuthTag(), data].map(x => (typeof x === 'string' ? x : x.toString('base64url'))).join('.');
}

// null when there is no key, the key changed, or the value was altered or belongs to someone else.
function open(sealed, context) {
  const k = key();
  const [v, iv, tag, data] = String(sealed || '').split('.');
  if (!k || v !== 'v1' || !data) return null;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(iv, 'base64url'));
    d.setAAD(Buffer.from(String(context)));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(data, 'base64url')), d.final()]).toString('utf8');
  } catch { return null; }
}

module.exports = { seal, open, hasKey };
