import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, lstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Keep raw samples out of accounts.enc, which is rewritten on routine meal
// and profile edits. A backup of this database and the planner key is sufficient.
export class WatchDayStore {
  constructor(directory, key) {
    this.path = join(directory, 'watch-days.sqlite');
    this.key = createHmac('sha256', key).update('health-planner/watch-days/v1').digest();
    this.db = null;
  }

  open() {
    if (this.db) return this.db;
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      if (lstatSync(this.path + suffix, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error('手表数据库不能是符号链接');
      }
    }
    closeSync(openSync(this.path, 'a', 0o600));
    chmodSync(this.path, 0o600);
    const db = new DatabaseSync(this.path);
    try {
      db.exec(`PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS watch_days (
          owner TEXT NOT NULL, day TEXT NOT NULL, packet BLOB NOT NULL,
          PRIMARY KEY (owner, day)
        ) WITHOUT ROWID`);
    } catch (error) {
      db.close();
      throw error;
    }
    this.db = db;
    return db;
  }

  owner(userId) {
    return createHmac('sha256', this.key).update(String(userId)).digest('hex');
  }

  decrypt(owner, row) {
    if (!row) return null;
    const bytes = row.packet;
    const cipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(owner + '/' + row.day));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]));
  }

  getLatest(userId) {
    const db = this.open();
    const owner = this.owner(userId);
    return this.decrypt(owner, db.prepare(
      'SELECT day, packet FROM watch_days WHERE owner = ? ORDER BY day DESC LIMIT 1'
    ).get(owner));
  }

  listDays(userId, limit = 60) {
    const db = this.open();
    const owner = this.owner(userId);
    const safeLimit = Math.max(1, Math.min(366, Number.isInteger(limit) ? limit : 60));
    return db.prepare(
      'SELECT day FROM watch_days WHERE owner = ? ORDER BY day DESC LIMIT ?'
    ).all(owner, safeLimit).map(row => row.day);
  }

  get(userId, day, now) {
    const db = this.open();
    const owner = this.owner(userId);
    if (day === null || day === 'today' || day === 'yesterday' || day === 'latest') {
      const latest = this.decrypt(owner, db.prepare(
        'SELECT day, packet FROM watch_days WHERE owner = ? ORDER BY day DESC LIMIT 1'
      ).get(owner));
      if (!latest) return null;
      if (day === 'latest') return latest;
      const todayInTz = new Intl.DateTimeFormat('en-CA', {
        timeZone: latest.timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
      }).format(now);
      if (day === 'yesterday') {
        const [year, month, date] = todayInTz.split('-').map(Number);
        day = new Date(Date.UTC(year, month - 1, date - 1)).toISOString().slice(0, 10);
      } else {
        day = todayInTz;
      }
      if (day === latest.date) return latest;
    }
    return this.decrypt(owner, db.prepare('SELECT day, packet FROM watch_days WHERE owner = ? AND day = ?').get(owner, day));
  }

  put(userId, incoming) {
    const db = this.open();
    const owner = this.owner(userId);
    const day = incoming.date;
    db.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.get(userId, day);
      if (prior && (prior.timeZone !== incoming.timeZone || Date.parse(prior.collectedAt) > Date.parse(incoming.collectedAt))) {
        throw Object.assign(new Error('该日已有不同时区或更新的采集记录，请按原时区重新采集'), { status: 409 });
      }
      const data = {
        ...incoming,
        metrics: { ...prior?.metrics, ...incoming.metrics },
        sleep: incoming.sleep?.length ? incoming.sleep : prior?.sleep || [],
        workouts: incoming.workouts?.length ? incoming.workouts : prior?.workouts || []
      };
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', this.key, iv);
      cipher.setAAD(Buffer.from(owner + '/' + day));
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
      db.prepare(`INSERT INTO watch_days (owner, day, packet) VALUES (?, ?, ?)
        ON CONFLICT (owner, day) DO UPDATE SET packet = excluded.packet`)
        .run(owner, day, Buffer.concat([iv, cipher.getAuthTag(), ciphertext]));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  deleteUser(userId) {
    if (this.db || lstatSync(this.path, { throwIfNoEntry: false })) {
      this.open().prepare('DELETE FROM watch_days WHERE owner = ?').run(this.owner(userId));
    }
  }

  close() {
    this.db?.close();
    this.db = null;
  }
}
