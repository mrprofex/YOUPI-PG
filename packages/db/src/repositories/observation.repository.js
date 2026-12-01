import crypto from 'node:crypto';
import { ObservationAttributionStatus } from '@youpi/common';

export class ObservationRepository {
  /**
   * @param {import('../database.js').Database} db
   */
  constructor(db) {
    this.db = db;
  }

  create(...args) {
    return this.db.isPostgres
      ? this._createPostgres(...args)
      : this._createSqlite(...args);
  }

  async _createPostgres(data) {
    const id = data.id || crypto.randomUUID();
    const now = new Date().toISOString();
    const rawPayload = typeof data.rawPayload === 'object' ? JSON.stringify(data.rawPayload) : (data.rawPayload || '{}');

    const sql = `
      INSERT INTO payment_observations (
        id, receiving_account_id, source, amount_paise, observed_at,
        ingested_at, sender_vpa, bank_reference_number, fingerprint_hash,
        raw_payload, attribution_status, attributed_payment_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    await this.db.executeAsync(sql, [
      id,
      data.receivingAccountId,
      data.source,
      Number(data.amountPaise),
      data.observedAt.toISOString(),
      now,
      data.senderVpa || null,
      data.bankReferenceNumber || null,
      data.fingerprintHash,
      rawPayload,
      data.attributionStatus || ObservationAttributionStatus.UNATTRIBUTED,
      data.attributedPaymentId || null,
      now
    ]);

    return await this.findById(id);
  }

  _createSqlite(data) {
    const id = data.id || crypto.randomUUID();
    const now = new Date().toISOString();
    const rawPayload = typeof data.rawPayload === 'object' ? JSON.stringify(data.rawPayload) : (data.rawPayload || '{}');

    const sql = `
      INSERT INTO payment_observations (
        id, receiving_account_id, source, amount_paise, observed_at,
        ingested_at, sender_vpa, bank_reference_number, fingerprint_hash,
        raw_payload, attribution_status, attributed_payment_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    this.db.execute(sql, [
      id,
      data.receivingAccountId,
      data.source,
      Number(data.amountPaise),
      data.observedAt.toISOString(),
      now,
      data.senderVpa || null,
      data.bankReferenceNumber || null,
      data.fingerprintHash,
      rawPayload,
      data.attributionStatus || ObservationAttributionStatus.UNATTRIBUTED,
      data.attributedPaymentId || null,
      now
    ]);

    return this.findById(id);
  }

  findById(...args) {
    return this.db.isPostgres
      ? this._findByIdPostgres(...args)
      : this._findByIdSqlite(...args);
  }

  async _findByIdPostgres(id) {
    const row = await this.db.queryOneAsync('SELECT * FROM payment_observations WHERE id = ?', [id]);
    if (!row) return null;
    return this.mapRow(row);
  }

  _findByIdSqlite(id) {
    const row = this.db.queryOne('SELECT * FROM payment_observations WHERE id = ?', [id]);
    if (!row) return null;
    return this.mapRow(row);
  }

  /**
   * @param {string} fingerprintHash
   * @param {string} [source] Restrict to one channel. A UTR fingerprint is shared by every
   *   channel, so after a cross-channel upgrade the unfiltered lookup may return another
   *   channel's row and hide a same-channel replay.
   */
  findByFingerprint(...args) {
    return this.db.isPostgres
      ? this._findByFingerprintPostgres(...args)
      : this._findByFingerprintSqlite(...args);
  }

  async _findByFingerprintPostgres(fingerprintHash, source) {
    const row = source
      ? await this.db.queryOneAsync('SELECT * FROM payment_observations WHERE fingerprint_hash = ? AND source = ? LIMIT 1', [fingerprintHash, source])
      : await this.db.queryOneAsync('SELECT * FROM payment_observations WHERE fingerprint_hash = ?', [fingerprintHash]);
    if (!row) return null;
    return this.mapRow(row);
  }

  _findByFingerprintSqlite(fingerprintHash, source) {
    const row = source
      ? this.db.queryOne('SELECT * FROM payment_observations WHERE fingerprint_hash = ? AND source = ? LIMIT 1', [fingerprintHash, source])
      : this.db.queryOne('SELECT * FROM payment_observations WHERE fingerprint_hash = ?', [fingerprintHash]);
    if (!row) return null;
    return this.mapRow(row);
  }

  /**
   * Finds an existing observation with the same fingerprint within the same independent
   * channel family ('GMAIL' vs SMS/device channels 'SMS', 'SMS_GATEWAY', 'GOOGLE_MESSAGES', 'ANDROID_OBSERVER').
   * @param {string} fingerprintHash
   * @param {string} source
   */
  findByFingerprintOrFamily(...args) {
    return this.db.isPostgres
      ? this._findByFingerprintOrFamilyPostgres(...args)
      : this._findByFingerprintOrFamilySqlite(...args);
  }

  async _findByFingerprintOrFamilyPostgres(fingerprintHash, source) {
    const normalized = String(source || '').trim().toUpperCase();
    if (!normalized) return await this.findByFingerprint(fingerprintHash);
    if (normalized === 'GMAIL') {
      return await this.findByFingerprint(fingerprintHash, 'GMAIL');
    }
    const row = await this.db.queryOneAsync(
      `SELECT * FROM payment_observations
       WHERE fingerprint_hash = ?
         AND UPPER(source) IN ('SMS', 'SMS_GATEWAY', 'GOOGLE_MESSAGES', 'ANDROID_OBSERVER')
       LIMIT 1`,
      [fingerprintHash]
    );
    if (!row) return null;
    return this.mapRow(row);
  }

  _findByFingerprintOrFamilySqlite(fingerprintHash, source) {
    const normalized = String(source || '').trim().toUpperCase();
    if (!normalized) return this.findByFingerprint(fingerprintHash);
    if (normalized === 'GMAIL') {
      return this.findByFingerprint(fingerprintHash, 'GMAIL');
    }
    const row = this.db.queryOne(
      `SELECT * FROM payment_observations
       WHERE fingerprint_hash = ?
         AND UPPER(source) IN ('SMS', 'SMS_GATEWAY', 'GOOGLE_MESSAGES', 'ANDROID_OBSERVER')
       LIMIT 1`,
      [fingerprintHash]
    );
    if (!row) return null;
    return this.mapRow(row);
  }

  findUnattributed(...args) {
    return this.db.isPostgres
      ? this._findUnattributedPostgres(...args)
      : this._findUnattributedSqlite(...args);
  }

  async _findUnattributedPostgres(receivingAccountId) {
    const rows = await this.db.queryAsync(`
      SELECT * FROM payment_observations
      WHERE receiving_account_id = ? AND attribution_status = ?
      ORDER BY observed_at ASC
    `, [receivingAccountId, ObservationAttributionStatus.UNATTRIBUTED]);

    return rows.map(r => this.mapRow(r));
  }

  _findUnattributedSqlite(receivingAccountId) {
    const rows = this.db.query(`
      SELECT * FROM payment_observations
      WHERE receiving_account_id = ? AND attribution_status = ?
      ORDER BY observed_at ASC
    `, [receivingAccountId, ObservationAttributionStatus.UNATTRIBUTED]);

    return rows.map(r => this.mapRow(r));
  }

  findUnmatchedForReconciliation(...args) {
    return this.db.isPostgres
      ? this._findUnmatchedForReconciliationPostgres(...args)
      : this._findUnmatchedForReconciliationSqlite(...args);
  }

  async _findUnmatchedForReconciliationPostgres(receivingAccountId) {
    const rows = await this.db.queryAsync(`
      SELECT * FROM payment_observations
      WHERE receiving_account_id = ?
        AND attribution_status IN (?, ?, ?)
      ORDER BY observed_at ASC
    `, [
      receivingAccountId,
      ObservationAttributionStatus.UNATTRIBUTED,
      ObservationAttributionStatus.LATE_UNMATCHED,
      ObservationAttributionStatus.AMBIGUOUS
    ]);

    return rows.map(r => this.mapRow(r));
  }

  _findUnmatchedForReconciliationSqlite(receivingAccountId) {
    const rows = this.db.query(`
      SELECT * FROM payment_observations
      WHERE receiving_account_id = ?
        AND attribution_status IN (?, ?, ?)
      ORDER BY observed_at ASC
    `, [
      receivingAccountId,
      ObservationAttributionStatus.UNATTRIBUTED,
      ObservationAttributionStatus.LATE_UNMATCHED,
      ObservationAttributionStatus.AMBIGUOUS
    ]);

    return rows.map(r => this.mapRow(r));
  }

  findByReceivingAccount(...args) {
    return this.db.isPostgres
      ? this._findByReceivingAccountPostgres(...args)
      : this._findByReceivingAccountSqlite(...args);
  }

  async _findByReceivingAccountPostgres(receivingAccountId, limit = 50) {
    const rows = await this.db.queryAsync(`
      SELECT * FROM payment_observations
      WHERE receiving_account_id = ?
      ORDER BY observed_at DESC
      LIMIT ?
    `, [receivingAccountId, limit]);

    return rows.map(r => this.mapRow(r));
  }

  _findByReceivingAccountSqlite(receivingAccountId, limit = 50) {
    const rows = this.db.query(`
      SELECT * FROM payment_observations
      WHERE receiving_account_id = ?
      ORDER BY observed_at DESC
      LIMIT ?
    `, [receivingAccountId, limit]);

    return rows.map(r => this.mapRow(r));
  }

  markAttributed(...args) {
    return this.db.isPostgres
      ? this._markAttributedPostgres(...args)
      : this._markAttributedSqlite(...args);
  }

  async _markAttributedPostgres(id, paymentId) {
    const current = await this.findById(id);
    if (current?.bankReferenceNumber) {
      const existingSameSession = await this.db.queryOneAsync(
        `SELECT id FROM payment_observations
         WHERE bank_reference_number = ?
           AND attributed_payment_id = ?
           AND id != ?
         LIMIT 1`,
        [current.bankReferenceNumber, paymentId, id]
      );
      if (existingSameSession) {
        const updatedPayload = {
          ...(current.rawPayload || {}),
          corroboratedPaymentId: paymentId
        };
        await this.db.executeAsync(`
          UPDATE payment_observations
          SET attribution_status = ?, raw_payload = ?
          WHERE id = ?
        `, [ObservationAttributionStatus.ATTRIBUTED, JSON.stringify(updatedPayload), id]);
        return await this.findById(id);
      }
    }

    await this.db.executeAsync(`
      UPDATE payment_observations
      SET attribution_status = ?, attributed_payment_id = ?
      WHERE id = ?
    `, [ObservationAttributionStatus.ATTRIBUTED, paymentId, id]);

    return await this.findById(id);
  }

  _markAttributedSqlite(id, paymentId) {
    const current = this.findById(id);
    if (current?.bankReferenceNumber) {
      const existingSameSession = this.db.queryOne(
        `SELECT id FROM payment_observations
         WHERE bank_reference_number = ?
           AND attributed_payment_id = ?
           AND id != ?
         LIMIT 1`,
        [current.bankReferenceNumber, paymentId, id]
      );
      if (existingSameSession) {
        const updatedPayload = {
          ...(current.rawPayload || {}),
          corroboratedPaymentId: paymentId
        };
        this.db.execute(`
          UPDATE payment_observations
          SET attribution_status = ?, raw_payload = ?
          WHERE id = ?
        `, [ObservationAttributionStatus.ATTRIBUTED, JSON.stringify(updatedPayload), id]);
        return this.findById(id);
      }
    }

    this.db.execute(`
      UPDATE payment_observations
      SET attribution_status = ?, attributed_payment_id = ?
      WHERE id = ?
    `, [ObservationAttributionStatus.ATTRIBUTED, paymentId, id]);

    return this.findById(id);
  }

  markDuplicate(...args) {
    return this.db.isPostgres
      ? this._markDuplicatePostgres(...args)
      : this._markDuplicateSqlite(...args);
  }

  async _markDuplicatePostgres(id) {
    await this.db.executeAsync(`
      UPDATE payment_observations
      SET attribution_status = ?
      WHERE id = ?
    `, [ObservationAttributionStatus.DUPLICATE_IGNORED, id]);

    return await this.findById(id);
  }

  _markDuplicateSqlite(id) {
    this.db.execute(`
      UPDATE payment_observations
      SET attribution_status = ?
      WHERE id = ?
    `, [ObservationAttributionStatus.DUPLICATE_IGNORED, id]);

    return this.findById(id);
  }

  markAmbiguous(...args) {
    return this.db.isPostgres
      ? this._markAmbiguousPostgres(...args)
      : this._markAmbiguousSqlite(...args);
  }

  async _markAmbiguousPostgres(id) {
    await this.db.executeAsync(`
      UPDATE payment_observations
      SET attribution_status = ?
      WHERE id = ?
    `, [ObservationAttributionStatus.AMBIGUOUS, id]);

    return await this.findById(id);
  }

  _markAmbiguousSqlite(id) {
    this.db.execute(`
      UPDATE payment_observations
      SET attribution_status = ?
      WHERE id = ?
    `, [ObservationAttributionStatus.AMBIGUOUS, id]);

    return this.findById(id);
  }

  markLateUnmatched(...args) {
    return this.db.isPostgres
      ? this._markLateUnmatchedPostgres(...args)
      : this._markLateUnmatchedSqlite(...args);
  }

  async _markLateUnmatchedPostgres(id, candidatePaymentId = null) {
    if (candidatePaymentId) {
      const current = await this.findById(id);
      const updatedPayload = {
        ...(current?.rawPayload || {}),
        lateMatchedSessionId: candidatePaymentId
      };
      await this.db.executeAsync(`
        UPDATE payment_observations
        SET attribution_status = ?, raw_payload = ?
        WHERE id = ?
      `, [ObservationAttributionStatus.LATE_UNMATCHED, JSON.stringify(updatedPayload), id]);
      return await this.findById(id);
    }

    await this.db.executeAsync(`
      UPDATE payment_observations
      SET attribution_status = ?
      WHERE id = ?
    `, [ObservationAttributionStatus.LATE_UNMATCHED, id]);

    return await this.findById(id);
  }

  _markLateUnmatchedSqlite(id, candidatePaymentId = null) {
    if (candidatePaymentId) {
      const current = this.findById(id);
      const updatedPayload = {
        ...(current?.rawPayload || {}),
        lateMatchedSessionId: candidatePaymentId
      };
      this.db.execute(`
        UPDATE payment_observations
        SET attribution_status = ?, raw_payload = ?
        WHERE id = ?
      `, [ObservationAttributionStatus.LATE_UNMATCHED, JSON.stringify(updatedPayload), id]);
      return this.findById(id);
    }

    this.db.execute(`
      UPDATE payment_observations
      SET attribution_status = ?
      WHERE id = ?
    `, [ObservationAttributionStatus.LATE_UNMATCHED, id]);

    return this.findById(id);
  }

  mapRow(row) {
    return {
      id: row.id,
      receivingAccountId: row.receiving_account_id,
      source: row.source,
      amountPaise: BigInt(row.amount_paise),
      observedAt: new Date(row.observed_at),
      ingestedAt: new Date(row.ingested_at),
      senderVpa: row.sender_vpa,
      bankReferenceNumber: row.bank_reference_number,
      fingerprintHash: row.fingerprint_hash,
      rawPayload: JSON.parse(row.raw_payload || '{}'),
      attributionStatus: row.attribution_status,
      attributedPaymentId: row.attributed_payment_id,
      createdAt: new Date(row.created_at)
    };
  }
}
