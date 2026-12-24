import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { ResumeData, createDefaultResumeData, migrateResume } from '@cvb/shared';
import { neon, NeonQueryFunction } from '@neondatabase/serverless';

export interface DbSession {
  id: string;
  userId: string | null;
  tokenHash: string;
  createdAt: string;
  expiresAt: string;
}

export interface DbResume {
  id: string;
  ownerUserId: string | null;
  ownerSession: string;
  title: string;
  data: ResumeData;
  version: number;
  publicSlug?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DbExport {
  id: string;
  resumeId: string;
  format: 'pdf-desktop' | 'pdf-mobile' | 'png-mobile';
  status: 'queued' | 'processing' | 'done' | 'failed';
  fileKey?: string | null;
  url?: string;
  fileName?: string;
  sizeBytes?: number;
  durationMs?: number;
  error?: string | null;
  createdAt: string;
}

export interface DbAiGeneration {
  id: string;
  resumeId: string;
  block: string;
  model: string;
  status: string;
  createdAt: string;
}

const DATA_DIR = process.env.DATA_DIR || (process.env.VERCEL ? '/tmp/data' : path.resolve(process.cwd(), 'data'));
const EXPORTS_DIR = path.join(DATA_DIR, 'exports');

try {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(EXPORTS_DIR)) fs.mkdirSync(EXPORTS_DIR, { recursive: true });
} catch {
  // Ignored in read-only filesystems
}

/** База не приняла или не отдала данные: посетителю нельзя отвечать «сохранено». */
export class StorageError extends Error {
  statusCode = 503;
  code = 'STORAGE_UNAVAILABLE';
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * С DATABASE_URL всё читается из Neon и пишется в Neon при каждом запросе: у серверов Vercel нет общей памяти.
 * Без DATABASE_URL (разработка) данные лежат в памяти и файле.
 */
class DatabaseStore {
  private sessions: Map<string, DbSession> = new Map(); // tokenHash -> DbSession
  private resumes: Map<string, DbResume> = new Map(); // id -> DbResume
  private exports: Map<string, DbExport> = new Map(); // id -> DbExport
  private aiGenerations: DbAiGeneration[] = [];
  private dbFilePath = path.join(DATA_DIR, 'store.json');
  private neonSql: NeonQueryFunction<false, false> | null = null;

  constructor() {
    const dbUrl = process.env.DATABASE_URL;
    if (dbUrl) {
      this.neonSql = neon(dbUrl);
    } else {
      this.loadFromFile();
    }
  }

  private async query(run: (sql: NeonQueryFunction<false, false>) => Promise<unknown>): Promise<any[]> {
    if (!this.neonSql) {
      // На сервере без базы запись осталась бы во временной папке и пропала.
      throw new StorageError('DATABASE_URL is not set');
    }
    try {
      return (await run(this.neonSql)) as any[];
    } catch (err) {
      console.error('Neon error:', err);
      throw new StorageError('Neon query failed');
    }
  }

  private get usesNeon() {
    return Boolean(this.neonSql) || process.env.NODE_ENV === 'production';
  }

  private toResume(r: any): DbResume {
    return {
      id: r.id,
      ownerUserId: r.owner_user_id,
      ownerSession: r.owner_session,
      title: r.title,
      data: typeof r.data === 'string' ? JSON.parse(r.data) : r.data,
      version: r.version,
      publicSlug: r.public_slug,
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    };
  }

  private async findResume(id: string): Promise<DbResume | null> {
    if (!this.usesNeon) return this.resumes.get(id) || null;
    if (!UUID.test(id)) return null;
    const [row] = await this.query(sql => sql`SELECT * FROM resumes WHERE id = ${id}`);
    return row ? this.toResume(row) : null;
  }

  private async insertResume(resume: DbResume) {
    if (this.usesNeon) {
      await this.query(sql => sql`
        INSERT INTO resumes (id, owner_user_id, owner_session, title, data, version, public_slug, created_at, updated_at)
        VALUES (${resume.id}, ${resume.ownerUserId}, ${resume.ownerSession}, ${resume.title}, ${JSON.stringify(resume.data)}, ${resume.version}, ${resume.publicSlug || null}, ${resume.createdAt}, ${resume.updatedAt})
      `);
      return;
    }
    this.resumes.set(resume.id, resume);
    this.persist();
  }

  private isOwner(resume: DbResume, session: DbSession) {
    return Boolean(session.userId && resume.ownerUserId === session.userId) || resume.ownerSession === session.id;
  }

  private loadFromFile() {
    if (fs.existsSync(this.dbFilePath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.dbFilePath, 'utf-8'));
        if (raw.sessions) raw.sessions.forEach((s: DbSession) => this.sessions.set(s.tokenHash, s));
        if (raw.resumes) raw.resumes.forEach((r: DbResume) => this.resumes.set(r.id, r));
        if (raw.exports) raw.exports.forEach((e: DbExport) => this.exports.set(e.id, e));
        if (raw.aiGenerations) this.aiGenerations = raw.aiGenerations;
      } catch (err) {
        console.error('Failed to load store from file:', err);
      }
    }
  }

  private persist() {
    try {
      const data = {
        sessions: Array.from(this.sessions.values()),
        resumes: Array.from(this.resumes.values()),
        exports: Array.from(this.exports.values()),
        aiGenerations: this.aiGenerations,
      };
      fs.writeFileSync(this.dbFilePath, JSON.stringify(data, null, 2), 'utf-8');
    } catch (err) {
      console.error('Failed to persist store:', err);
    }
  }

  // --- SESSIONS ---
  private async findSession(tokenHash: string): Promise<DbSession | undefined> {
    if (!this.usesNeon) return this.sessions.get(tokenHash);
    const [s] = await this.query(sql => sql`SELECT * FROM sessions WHERE token_hash = ${tokenHash}`);
    return s && { id: s.id, userId: s.user_id, tokenHash: s.token_hash, createdAt: s.created_at, expiresAt: s.expires_at };
  }

  public async getOrCreateSession(token: string | undefined): Promise<{ session: DbSession; token: string; isNew: boolean }> {
    if (token) {
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      const existing = await this.findSession(tokenHash);
      if (existing && new Date(existing.expiresAt) > new Date()) {
        return { session: existing, token, isNew: false };
      }
    }

    // Create new anonymous session
    const newToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(newToken).digest('hex');
    const expiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();

    const session: DbSession = {
      id: crypto.randomUUID(),
      userId: null,
      tokenHash,
      createdAt: new Date().toISOString(),
      expiresAt,
    };

    if (this.usesNeon) {
      await this.query(sql => sql`
        INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at)
        VALUES (${session.id}, ${session.userId}, ${session.tokenHash}, ${session.createdAt}, ${session.expiresAt})
      `);
    } else {
      this.sessions.set(tokenHash, session);
      this.persist();
    }
    return { session, token: newToken, isNew: true };
  }

  // --- RESUMES ---
  public async listResumes(session: DbSession): Promise<Array<{ id: string; title: string; updatedAt: string; templateId: string }>> {
    const own = this.usesNeon
      ? (await this.query(sql => sql`
          SELECT * FROM resumes WHERE owner_session = ${session.id} OR owner_user_id = ${session.userId}
        `)).map(r => this.toResume(r))
      : Array.from(this.resumes.values());
    return own
      .filter(r => this.isOwner(r, session))
      .map(r => ({ id: r.id, title: r.title, updatedAt: r.updatedAt, templateId: r.data.design.templateId }))
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  }

  public async getResume(id: string, session: DbSession): Promise<DbResume | null> {
    const resume = await this.findResume(id);
    return resume && this.isOwner(resume, session) ? resume : null;
  }

  public async createResume(session: DbSession, language: any = 'ru'): Promise<DbResume> {
    // Номер выбирает только сервер: с чужим номером можно было перезаписать чужое резюме.
    const resumeId = crypto.randomUUID();
    const data = createDefaultResumeData(resumeId, language);
    const now = new Date().toISOString();

    const resume: DbResume = {
      id: resumeId,
      ownerUserId: session.userId,
      ownerSession: session.id,
      title: 'Моё резюме',
      data,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };

    await this.insertResume(resume);
    return resume;
  }

  /** Возвращает «ok» только после того, как база подтвердила запись. */
  public async updateResume(
    id: string,
    expectedVersion: number,
    patch: any,
    session: DbSession
  ): Promise<{ status: 'ok'; version: number } | { status: 'conflict'; version: number; data: ResumeData }> {
    const resume = await this.findResume(id);
    if (!resume) {
      throw new Error('NOT_FOUND');
    }

    if (!this.isOwner(resume, session)) {
      throw new Error('FORBIDDEN');
    }

    if (resume.version !== expectedVersion) {
      return { status: 'conflict', version: resume.version, data: resume.data };
    }

    // Merge logic according to SPEC §3.3:
    // - objects merged deeply
    // - arrays replaced completely
    const current = resume.data;
    const merged: ResumeData = {
      ...current,
      personal: { ...current.personal, ...(patch.personal || {}) },
      contacts: { ...current.contacts, ...(patch.contacts || {}) },
      experience: patch.experience !== undefined ? patch.experience : current.experience,
      projects: patch.projects !== undefined ? patch.projects : current.projects,
      education: patch.education !== undefined ? patch.education : current.education,
      skills: {
        hard: patch.skills?.hard !== undefined ? patch.skills.hard : current.skills.hard,
        soft: patch.skills?.soft !== undefined ? patch.skills.soft : current.skills.soft,
        languages: patch.skills?.languages !== undefined ? patch.skills.languages : current.skills.languages,
      },
      ai: { ...current.ai, ...(patch.ai || {}) },
      design: {
        ...current.design,
        ...(patch.design || {}),
        sectionOrder: patch.design?.sectionOrder !== undefined ? patch.design.sectionOrder : current.design.sectionOrder,
        hiddenSections: patch.design?.hiddenSections !== undefined ? patch.design.hiddenSections : current.design.hiddenSections,
      },
      noExperience: patch.noExperience !== undefined ? patch.noExperience : current.noExperience,
      language: patch.language || current.language,
      updatedAt: new Date().toISOString(),
    };

    const next: DbResume = { ...resume, data: merged, version: resume.version + 1, updatedAt: merged.updatedAt };
    if (merged.personal.fullName) {
      next.title = `${merged.personal.fullName} — ${merged.personal.position || 'Резюме'}`;
    }

    if (this.usesNeon) {
      const saved = await this.query(sql => sql`
        UPDATE resumes SET title = ${next.title}, data = ${JSON.stringify(next.data)}, version = ${next.version}, updated_at = ${next.updatedAt}
        WHERE id = ${id} AND version = ${expectedVersion}
        RETURNING version
      `);
      if (saved.length === 0) {
        // Пока шёл запрос, резюме изменила или удалила другая вкладка.
        const fresh = await this.findResume(id);
        if (!fresh) throw new Error('NOT_FOUND');
        return { status: 'conflict', version: fresh.version, data: fresh.data };
      }
    } else {
      this.resumes.set(id, next);
      this.persist();
    }
    return { status: 'ok', version: next.version };
  }

  public async duplicateResume(id: string, session: DbSession): Promise<DbResume> {
    const original = await this.getResume(id, session);
    if (!original) throw new Error('NOT_FOUND');

    const newId = crypto.randomUUID();
    const clonedData = JSON.parse(JSON.stringify(original.data));
    clonedData.id = newId;
    clonedData.updatedAt = new Date().toISOString();

    const clone: DbResume = {
      id: newId,
      ownerUserId: session.userId,
      ownerSession: session.id,
      title: `${original.title} (Копия)`,
      data: clonedData,
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    await this.insertResume(clone);
    return clone;
  }

  public async deleteResume(id: string, session: DbSession): Promise<boolean> {
    if (!(await this.getResume(id, session))) return false;
    if (this.usesNeon) {
      await this.query(sql => sql`DELETE FROM resumes WHERE id = ${id}`);
    } else {
      this.resumes.delete(id);
      this.persist();
    }
    return true;
  }

  // --- AI USAGE & GENERATIONS ---
  public getAiUsageToday(resumeId: string): number {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    return this.aiGenerations.filter(
      g => g.resumeId === resumeId && new Date(g.createdAt) >= startOfDay && g.status === 'ok'
    ).length;
  }

  public recordAiGeneration(resumeId: string, block: string, model: string, status: string) {
    this.aiGenerations.push({
      id: crypto.randomUUID(),
      resumeId,
      block,
      model,
      status,
      createdAt: new Date().toISOString(),
    });
    this.persist();
  }

  // --- EXPORTS ---
  public createExport(resumeId: string, format: 'pdf-desktop' | 'pdf-mobile' | 'png-mobile'): DbExport {
    const exp: DbExport = {
      id: crypto.randomUUID(),
      resumeId,
      format,
      status: 'queued',
      createdAt: new Date().toISOString(),
    };
    this.exports.set(exp.id, exp);
    this.persist();
    return exp;
  }

  public getExport(id: string): DbExport | null {
    return this.exports.get(id) || null;
  }

  public updateExport(id: string, updates: Partial<DbExport>) {
    const exp = this.exports.get(id);
    if (exp) {
      Object.assign(exp, updates);
      this.persist();
    }
  }
}

export const dbStore = new DatabaseStore();
