import crypto from 'node:crypto';
import { blindIndex, blindIndexMatches } from '@youpi/common';

const PASSWORD_N = 16384;
const PASSWORD_R = 8;
const PASSWORD_P = 1;
const PASSWORD_KEY_LENGTH = 64;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const digest = crypto.scryptSync(String(password), salt, PASSWORD_KEY_LENGTH, {
    N: PASSWORD_N,
    r: PASSWORD_R,
    p: PASSWORD_P
  }).toString('hex');
  return `scrypt:${PASSWORD_N}:${PASSWORD_R}:${PASSWORD_P}:${salt}:${digest}`;
}

export function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split(':');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, salt, expected] = parts;
  try {
    const actual = crypto.scryptSync(String(password), salt, PASSWORD_KEY_LENGTH, {
      N: Number(n),
      r: Number(r),
      p: Number(p)
    }).toString('hex');
    const a = Buffer.from(actual, 'hex');
    const b = Buffer.from(expected, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export class PlatformAuthRepository {
  constructor(db) {
    this.db = db;
  }

  async createUser({ name, email, password, googleSubject = null, termsAccepted = false }) {
    const normalizedEmail = String(email || '').trim().toLowerCase();
    if (!normalizedEmail || !String(name || '').trim()) {
      throw new Error('Name and email are required.');
    }
    const existing = await this.findByEmail(normalizedEmail);
    if (existing) throw new Error('An account already exists for this email.');
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await this.db.executeAsync(`
      INSERT INTO platform_users (
        id, name, email, password_hash, google_subject, status,
        terms_accepted_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)
    `, [
      id,
      String(name).trim(),
      normalizedEmail,
      password ? hashPassword(password) : null,
      googleSubject,
      termsAccepted ? now : null,
      now,
      now
    ]);
    return await this.findById(id);
  }

  async findById(id) {
    const row = await this.db.queryOneAsync('SELECT * FROM platform_users WHERE id = ?', [id]);
    return row ? this.mapUser(row) : null;
  }

  async findByEmail(email) {
    const row = await this.db.queryOneAsync(
      'SELECT * FROM platform_users WHERE LOWER(email) = ?',
      [String(email || '').trim().toLowerCase()]
    );
    return row ? this.mapUser(row) : null;
  }

  async findByGoogleSubject(subject) {
    const row = await this.db.queryOneAsync(
      'SELECT * FROM platform_users WHERE google_subject = ?',
      [String(subject || '')]
    );
    return row ? this.mapUser(row) : null;
  }

  async verifyPasswordLogin(email, password) {
    const row = await this.db.queryOneAsync(
      'SELECT * FROM platform_users WHERE LOWER(email) = ?',
      [String(email || '').trim().toLowerCase()]
    );
    if (!row || row.status !== 'ACTIVE') return null;
    if (!verifyPassword(password, row.password_hash)) return null;
    await this.db.executeAsync(
      'UPDATE platform_users SET last_login_at = ?, updated_at = ? WHERE id = ?',
      [new Date().toISOString(), new Date().toISOString(), row.id]
    );
    return this.mapUser(row);
  }

  async createSession(userId, options = {}) {
    const token = crypto.randomBytes(32).toString('base64url');
    const id = crypto.randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + (Number(options.ttlMs) || 24 * 60 * 60 * 1000));
    await this.db.executeAsync(`
      INSERT INTO platform_sessions (
        id, user_id, token_hash, expires_at, ip_address, user_agent, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [
      id,
      userId,
      blindIndex(token, 'platform_session'),
      expiresAt.toISOString(),
      options.ipAddress || null,
      options.userAgent || null,
      now.toISOString()
    ]);
    return { token, expiresAt };
  }

  async findSession(token) {
    if (!token) return null;
    const row = await this.db.queryOneAsync(`
      SELECT ps.*, pu.name, pu.email, pu.status AS user_status, pu.google_subject
      FROM platform_sessions ps
      JOIN platform_users pu ON pu.id = ps.user_id
      WHERE ps.token_hash = ? AND ps.revoked_at IS NULL AND ps.expires_at > ?
    `, [blindIndex(token, 'platform_session'), new Date().toISOString()]);
    if (!row || row.user_status !== 'ACTIVE') return null;
    return {
      id: row.id,
      user: {
        id: row.user_id,
        name: row.name,
        email: row.email,
        googleSubject: row.google_subject
      },
      expiresAt: new Date(row.expires_at)
    };
  }

  async revokeSession(token) {
    if (!token) return false;
    const result = await this.db.executeAsync(
      'UPDATE platform_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL',
      [new Date().toISOString(), blindIndex(token, 'platform_session')]
    );
    return (result.changes || 0) > 0;
  }

  async createPasswordReset(userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    const id = crypto.randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
    await this.db.executeAsync(`
      INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?)
    `, [id, userId, blindIndex(token, 'password_reset'), expiresAt.toISOString(), now.toISOString()]);
    return { token, expiresAt };
  }

  async consumePasswordReset(token, newPassword) {
    if (!token || !newPassword) return null;
    return await this.db.transactionAsync(async () => {
      const row = await this.db.queryOneAsync(`
        SELECT * FROM password_reset_tokens
        WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
      `, [blindIndex(token, 'password_reset'), new Date().toISOString()]);
      if (!row) return null;
      const now = new Date().toISOString();
      await this.db.executeAsync(
        'UPDATE password_reset_tokens SET used_at = ? WHERE id = ?',
        [now, row.id]
      );
      await this.db.executeAsync(
        'UPDATE platform_users SET password_hash = ?, updated_at = ? WHERE id = ?',
        [hashPassword(newPassword), now, row.user_id]
      );
      return await this.findById(row.user_id);
    });
  }

  async createOAuthState() {
    const state = crypto.randomBytes(32).toString('base64url');
    const id = crypto.randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 10 * 60 * 1000);
    await this.db.executeAsync(`
      INSERT INTO oauth_states (id, state_hash, expires_at, created_at)
      VALUES (?, ?, ?, ?)
    `, [id, blindIndex(state, 'oauth_state'), expiresAt.toISOString(), now.toISOString()]);
    return { state, expiresAt };
  }

  async consumeOAuthState(state) {
    if (!state) return false;
    const result = await this.db.executeAsync(`
      UPDATE oauth_states SET consumed_at = ?
      WHERE state_hash = ? AND consumed_at IS NULL AND expires_at > ?
    `, [new Date().toISOString(), blindIndex(state, 'oauth_state'), new Date().toISOString()]);
    return (result.changes || 0) > 0;
  }

  mapUser(row) {
    return {
      id: row.id,
      name: row.name,
      email: row.email,
      googleSubject: row.google_subject,
      status: row.status,
      termsAcceptedAt: row.terms_accepted_at ? new Date(row.terms_accepted_at) : null,
      lastLoginAt: row.last_login_at ? new Date(row.last_login_at) : null,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at)
    };
  }
}
