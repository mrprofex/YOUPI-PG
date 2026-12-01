import crypto from 'node:crypto';
import { blindIndex, blindIndexMatches, safeEqual, issueDeviceCredential, verifyDeviceCredential } from '@youpi/common';

/** Namespace so device-token digests never collide with other blind indexes. */
const INDEX_NS = 'devtok';

export class DeviceRepository {
  /**
   * @param {import('../database.js').Database} db
   */
  constructor(db) {
    this.db = db;
  }

  /**
   * Creates or registers a new device record.
   * @param {{
   *   id?: string,
   *   customerId?: string|null,
   *   publicKey: string,
   *   fingerprintHash: string,
   *   userAgent?: string,
   *   platform?: string,
   *   browser?: string,
   *   timezone?: string,
   *   language?: string,
   *   screenSignature?: string,
   *   deviceToken?: string,
   *   status?: string
   * }} data
   */
  create(...args) {
    return this.db.isPostgres
      ? this._createPostgres(...args)
      : this._createSqlite(...args);
  }

  async _createPostgres(data) {
    const id = data.id || `dev_${crypto.randomUUID()}`;
    const deviceToken = data.deviceToken || issueDeviceCredential(id);
    const now = new Date().toISOString();
    const status = data.status || 'ACTIVE';

    const sql = `
      INSERT INTO devices (
        id, customer_id, public_key, fingerprint_hash, user_agent,
        platform, browser, timezone, language, screen_signature,
        device_token, status, created_at, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    await this.db.executeAsync(sql, [
      id,
      data.customerId || null,
      data.publicKey,
      data.fingerprintHash,
      data.userAgent || null,
      data.platform || null,
      data.browser || null,
      data.timezone || null,
      data.language || null,
      data.screenSignature || null,
      // Only a keyed blind index is persisted: the raw token is never needed again and a
      // database dump must not yield usable device credentials.
      blindIndex(deviceToken, INDEX_NS),
      status,
      now,
      now
    ]);

    // The plaintext token is returned here and only here: it is issued to the registering
    // client once. Persisted storage keeps only the keyed blind index.
    const created = await this.findById(id);
    return created ? { ...created, deviceToken } : null;
  }

  _createSqlite(data) {
    const id = data.id || `dev_${crypto.randomUUID()}`;
    const deviceToken = data.deviceToken || issueDeviceCredential(id);
    const now = new Date().toISOString();
    const status = data.status || 'ACTIVE';

    const sql = `
      INSERT INTO devices (
        id, customer_id, public_key, fingerprint_hash, user_agent,
        platform, browser, timezone, language, screen_signature,
        device_token, status, created_at, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    this.db.execute(sql, [
      id,
      data.customerId || null,
      data.publicKey,
      data.fingerprintHash,
      data.userAgent || null,
      data.platform || null,
      data.browser || null,
      data.timezone || null,
      data.language || null,
      data.screenSignature || null,
      // Only a keyed blind index is persisted: the raw token is never needed again and a
      // database dump must not yield usable device credentials.
      blindIndex(deviceToken, INDEX_NS),
      status,
      now,
      now
    ]);

    // The plaintext token is returned here and only here: it is issued to the registering
    // client once. Persisted storage keeps only the keyed blind index.
    const created = this.findById(id);
    return created ? { ...created, deviceToken } : null;
  }

  /**
   * Finds a device by its unique ID.
   * @param {string} id
   */
  findById(...args) {
    return this.db.isPostgres
      ? this._findByIdPostgres(...args)
      : this._findByIdSqlite(...args);
  }

  async _findByIdPostgres(id) {
    if (!id) return null;
    const row = await this.db.queryOneAsync('SELECT * FROM devices WHERE id = ?', [id]);
    return row ? this.mapRow(row) : null;
  }

  _findByIdSqlite(id) {
    if (!id) return null;
    const row = this.db.queryOne('SELECT * FROM devices WHERE id = ?', [id]);
    return row ? this.mapRow(row) : null;
  }

  /**
   * Verifies a presented device token for a specific device ID in constant time.
   * @param {string} deviceId
   * @param {string} presentedToken
   * @returns {boolean}
   */
  verifyToken(...args) {
    return this.db.isPostgres
      ? this._verifyTokenPostgres(...args)
      : this._verifyTokenSqlite(...args);
  }

  async _verifyTokenPostgres(deviceId, presentedToken) {
    if (!deviceId || typeof deviceId !== 'string' || !presentedToken || typeof presentedToken !== 'string') {
      return false;
    }
    const row = await this.db.queryOneAsync(
      'SELECT id, device_token, status FROM devices WHERE id = ?',
      [deviceId]
    );
    if (!row || row.status !== 'ACTIVE' || !row.device_token) {
      return false;
    }

    // If token uses the server-signed envelope (`devtok_<deviceId>...`), verify its HMAC signature too.
    if (presentedToken.startsWith(`devtok_${deviceId}.`) && !verifyDeviceCredential(deviceId, presentedToken)) {
      return false;
    }

    if (blindIndexMatches(presentedToken, row.device_token, INDEX_NS)) {
      return true;
    }

    // Support legacy rows that stored the raw token prior to blind indexing, and upgrade them.
    if (safeEqual(presentedToken, row.device_token)) {
      try {
        await this.db.executeAsync('UPDATE devices SET device_token = ? WHERE id = ?', [blindIndex(presentedToken, INDEX_NS), row.id]);
      } catch {}
      return true;
    }

    return false;
  }

  _verifyTokenSqlite(deviceId, presentedToken) {
    if (!deviceId || typeof deviceId !== 'string' || !presentedToken || typeof presentedToken !== 'string') {
      return false;
    }
    const row = this.db.queryOne(
      'SELECT id, device_token, status FROM devices WHERE id = ?',
      [deviceId]
    );
    if (!row || row.status !== 'ACTIVE' || !row.device_token) {
      return false;
    }

    // If token uses the server-signed envelope (`devtok_<deviceId>...`), verify its HMAC signature too.
    if (presentedToken.startsWith(`devtok_${deviceId}.`) && !verifyDeviceCredential(deviceId, presentedToken)) {
      return false;
    }

    if (blindIndexMatches(presentedToken, row.device_token, INDEX_NS)) {
      return true;
    }

    // Support legacy rows that stored the raw token prior to blind indexing, and upgrade them.
    if (safeEqual(presentedToken, row.device_token)) {
      try {
        this.db.execute('UPDATE devices SET device_token = ? WHERE id = ?', [blindIndex(presentedToken, INDEX_NS), row.id]);
      } catch {}
      return true;
    }

    return false;
  }

  /**
   * Rotates and issues a fresh server-signed device credential for an existing device.
   * @param {string} deviceId
   * @returns {string|null}
   */
  rotateToken(...args) {
    return this.db.isPostgres
      ? this._rotateTokenPostgres(...args)
      : this._rotateTokenSqlite(...args);
  }

  async _rotateTokenPostgres(deviceId) {
    if (!deviceId) return null;
    const row = await this.db.queryOneAsync('SELECT id, status FROM devices WHERE id = ?', [deviceId]);
    if (!row || row.status !== 'ACTIVE') return null;
    const freshToken = issueDeviceCredential(deviceId);
    const now = new Date().toISOString();
    await this.db.executeAsync(
      'UPDATE devices SET device_token = ?, last_seen_at = ? WHERE id = ?',
      [blindIndex(freshToken, INDEX_NS), now, deviceId]
    );
    return freshToken;
  }

  _rotateTokenSqlite(deviceId) {
    if (!deviceId) return null;
    const row = this.db.queryOne('SELECT id, status FROM devices WHERE id = ?', [deviceId]);
    if (!row || row.status !== 'ACTIVE') return null;
    const freshToken = issueDeviceCredential(deviceId);
    const now = new Date().toISOString();
    this.db.execute(
      'UPDATE devices SET device_token = ?, last_seen_at = ? WHERE id = ?',
      [blindIndex(freshToken, INDEX_NS), now, deviceId]
    );
    return freshToken;
  }

  /**
   * Finds a device by its active device token.
   * @param {string} token
   */
  findByToken(...args) {
    return this.db.isPostgres
      ? this._findByTokenPostgres(...args)
      : this._findByTokenSqlite(...args);
  }

  async _findByTokenPostgres(token) {
    if (!token) return null;
    let row = await this.db.queryOneAsync(
      'SELECT * FROM devices WHERE device_token = ? AND status = ?',
      [blindIndex(token, INDEX_NS), 'ACTIVE']
    );
    // Rows written before index-only storage held the raw token; re-index on first use.
    if (!row && typeof token === 'string' && token.startsWith('devtok_')) {
      const legacy = await this.db.queryOneAsync(
        'SELECT * FROM devices WHERE device_token = ? AND status = ?',
        [token, 'ACTIVE']
      );
      if (legacy) {
        try {
          await this.db.executeAsync('UPDATE devices SET device_token = ? WHERE id = ?', [blindIndex(token, INDEX_NS), legacy.id]);
        } catch {}
        row = legacy;
      }
    }
    return row ? this.mapRow(row) : null;
  }

  _findByTokenSqlite(token) {
    if (!token) return null;
    let row = this.db.queryOne(
      'SELECT * FROM devices WHERE device_token = ? AND status = ?',
      [blindIndex(token, INDEX_NS), 'ACTIVE']
    );
    // Rows written before index-only storage held the raw token; re-index on first use.
    if (!row && typeof token === 'string' && token.startsWith('devtok_')) {
      const legacy = this.db.queryOne(
        'SELECT * FROM devices WHERE device_token = ? AND status = ?',
        [token, 'ACTIVE']
      );
      if (legacy) {
        try {
          this.db.execute('UPDATE devices SET device_token = ? WHERE id = ?', [blindIndex(token, INDEX_NS), legacy.id]);
        } catch {}
        row = legacy;
      }
    }
    return row ? this.mapRow(row) : null;
  }

  /**
   * Finds existing device by matching public key.
   * @param {string} publicKey
   */
  findByPublicKey(...args) {
    return this.db.isPostgres
      ? this._findByPublicKeyPostgres(...args)
      : this._findByPublicKeySqlite(...args);
  }

  async _findByPublicKeyPostgres(publicKey) {
    if (!publicKey) return null;
    const row = await this.db.queryOneAsync('SELECT * FROM devices WHERE public_key = ? LIMIT 1', [publicKey]);
    return row ? this.mapRow(row) : null;
  }

  _findByPublicKeySqlite(publicKey) {
    if (!publicKey) return null;
    const row = this.db.queryOne('SELECT * FROM devices WHERE public_key = ? LIMIT 1', [publicKey]);
    return row ? this.mapRow(row) : null;
  }

  /**
   * Finds existing device by customerId and fingerprint.
   * @param {string} customerId
   * @param {string} fingerprintHash
   */
  findByCustomerAndFingerprint(...args) {
    return this.db.isPostgres
      ? this._findByCustomerAndFingerprintPostgres(...args)
      : this._findByCustomerAndFingerprintSqlite(...args);
  }

  async _findByCustomerAndFingerprintPostgres(customerId, fingerprintHash) {
    if (!customerId || !fingerprintHash) return null;
    const row = await this.db.queryOneAsync(
      'SELECT * FROM devices WHERE customer_id = ? AND fingerprint_hash = ? AND status = ? LIMIT 1',
      [customerId, fingerprintHash, 'ACTIVE']
    );
    return row ? this.mapRow(row) : null;
  }

  _findByCustomerAndFingerprintSqlite(customerId, fingerprintHash) {
    if (!customerId || !fingerprintHash) return null;
    const row = this.db.queryOne(
      'SELECT * FROM devices WHERE customer_id = ? AND fingerprint_hash = ? AND status = ? LIMIT 1',
      [customerId, fingerprintHash, 'ACTIVE']
    );
    return row ? this.mapRow(row) : null;
  }

  /**
   * Finds all devices registered for a customer.
   * @param {string} customerId
   */
  findByCustomerId(...args) {
    return this.db.isPostgres
      ? this._findByCustomerIdPostgres(...args)
      : this._findByCustomerIdSqlite(...args);
  }

  async _findByCustomerIdPostgres(customerId) {
    if (!customerId) return [];
    const rows = await this.db.queryAsync(
      'SELECT * FROM devices WHERE customer_id = ? ORDER BY last_seen_at DESC',
      [customerId]
    );
    return rows.map(r => this.mapRow(r));
  }

  _findByCustomerIdSqlite(customerId) {
    if (!customerId) return [];
    const rows = this.db.query(
      'SELECT * FROM devices WHERE customer_id = ? ORDER BY last_seen_at DESC',
      [customerId]
    );
    return rows.map(r => this.mapRow(r));
  }

  /**
   * Associates an existing device with a customer.
   * @param {string} deviceId
   * @param {string} customerId
   */
  associateCustomer(...args) {
    return this.db.isPostgres
      ? this._associateCustomerPostgres(...args)
      : this._associateCustomerSqlite(...args);
  }

  async _associateCustomerPostgres(deviceId, customerId) {
    const now = new Date().toISOString();
    await this.db.executeAsync(
      'UPDATE devices SET customer_id = ?, last_seen_at = ? WHERE id = ?',
      [customerId, now, deviceId]
    );
    return await this.findById(deviceId);
  }

  _associateCustomerSqlite(deviceId, customerId) {
    const now = new Date().toISOString();
    this.db.execute(
      'UPDATE devices SET customer_id = ?, last_seen_at = ? WHERE id = ?',
      [customerId, now, deviceId]
    );
    return this.findById(deviceId);
  }

  /**
   * Updates last seen timestamp for a device.
   * @param {string} deviceId
   */
  touch(...args) {
    return this.db.isPostgres
      ? this._touchPostgres(...args)
      : this._touchSqlite(...args);
  }

  async _touchPostgres(deviceId) {
    if (!deviceId) return;
    try {
      await this.db.executeAsync(
        'UPDATE devices SET last_seen_at = ? WHERE id = ?',
        [new Date().toISOString(), deviceId]
      );
    } catch {}
  }

  _touchSqlite(deviceId) {
    if (!deviceId) return;
    try {
      this.db.execute(
        'UPDATE devices SET last_seen_at = ? WHERE id = ?',
        [new Date().toISOString(), deviceId]
      );
    } catch {}
  }

  /**
   * Updates device record.
   * @param {string} id
   * @param {Partial<any>} data
   */
  update(...args) {
    return this.db.isPostgres
      ? this._updatePostgres(...args)
      : this._updateSqlite(...args);
  }

  async _updatePostgres(id, data) {
    const fields = [];
    const values = [];

    if (data.customerId !== undefined) {
      fields.push('customer_id = ?');
      values.push(data.customerId);
    }
    if (data.fingerprintHash !== undefined) {
      fields.push('fingerprint_hash = ?');
      values.push(data.fingerprintHash);
    }
    if (data.status !== undefined) {
      fields.push('status = ?');
      values.push(data.status);
    }
    if (data.deviceToken !== undefined) {
      fields.push('device_token = ?');
      values.push(blindIndex(data.deviceToken, INDEX_NS));
    }

    fields.push('last_seen_at = ?');
    values.push(new Date().toISOString());

    values.push(id);
    await this.db.executeAsync(`UPDATE devices SET ${fields.join(', ')} WHERE id = ?`, values);
    return await this.findById(id);
  }

  _updateSqlite(id, data) {
    const fields = [];
    const values = [];

    if (data.customerId !== undefined) {
      fields.push('customer_id = ?');
      values.push(data.customerId);
    }
    if (data.fingerprintHash !== undefined) {
      fields.push('fingerprint_hash = ?');
      values.push(data.fingerprintHash);
    }
    if (data.status !== undefined) {
      fields.push('status = ?');
      values.push(data.status);
    }
    if (data.deviceToken !== undefined) {
      fields.push('device_token = ?');
      values.push(blindIndex(data.deviceToken, INDEX_NS));
    }

    fields.push('last_seen_at = ?');
    values.push(new Date().toISOString());

    values.push(id);
    this.db.execute(`UPDATE devices SET ${fields.join(', ')} WHERE id = ?`, values);
    return this.findById(id);
  }

  /**
   * Maps a database row to a clean camelCase object.
   * @param {any} row
   */
  mapRow(row) {
    return {
      id: row.id,
      customerId: row.customer_id,
      publicKey: row.public_key,
      fingerprintHash: row.fingerprint_hash,
      userAgent: row.user_agent,
      platform: row.platform,
      browser: row.browser,
      timezone: row.timezone,
      language: row.language,
      screenSignature: row.screen_signature,
      // Omitted: this column now holds a keyed blind index, not a usable credential.
      deviceToken: null,
      status: row.status,
      createdAt: new Date(row.created_at),
      lastSeenAt: new Date(row.last_seen_at)
    };
  }
}
