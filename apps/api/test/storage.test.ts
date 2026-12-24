import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

// Настоящий PostgreSQL в памяти вместо Neon: проверяются сами запросы и отказы базы.
const pg = new PGlite();
let failOn: RegExp | null = null;
vi.mock('@neondatabase/serverless', () => ({
  neon: () => async (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (failOn?.test(strings.join('?'))) throw new Error('connection terminated');
    return (await pg.sql(strings, ...values)).rows;
  },
}));

let server: any;
let otherServer: any;
beforeAll(async () => {
  process.env.NODE_ENV = 'test';
  process.env.VERCEL = '1';
  process.env.DATABASE_URL = 'test';
  await pg.exec(`
    CREATE TABLE sessions (id UUID PRIMARY KEY, user_id UUID, token_hash TEXT NOT NULL UNIQUE, created_at TIMESTAMPTZ NOT NULL, expires_at TIMESTAMPTZ NOT NULL);
    CREATE TABLE resumes (id UUID PRIMARY KEY, owner_user_id UUID, owner_session UUID, title TEXT NOT NULL, data JSONB NOT NULL, version INTEGER NOT NULL,
      public_slug TEXT UNIQUE, created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL);
  `);
  ({ server } = await import('../src/server.js'));
  vi.resetModules();
  ({ server: otherServer } = await import('../src/server.js'));
  await Promise.all([server.ready(), otherServer.ready()]);
}, 60_000);
afterAll(async () => {
  await server?.close();
  await otherServer?.close();
  await pg.close();
  delete process.env.DATABASE_URL;
});
beforeEach(() => {
  failOn = null;
});

const call = (method: string, url: string, sid?: string, payload?: unknown, app = server, headers = {}) =>
  app.inject({ method, url: `/api/v1${url}`, payload, headers, cookies: sid ? { sid } : {} });
const newVisitor = async () => (await call('POST', '/session')).cookies.find((c: any) => c.name === 'sid').value;
const inBase = async (id: string) => (await pg.query<any>('SELECT * FROM resumes WHERE id = $1', [id])).rows[0];
const named = (fullName: string) => ({ personal: { fullName } });

describe('Saving to the database', () => {
  it('confirms a change only when it is in the database', async () => {
    const sid = await newVisitor();
    const { id } = (await call('POST', '/resumes', sid, {})).json();
    const reply = await call('PATCH', `/resumes/${id}`, sid, { version: 1, patch: named('Первое') });
    expect(reply.json()).toEqual({ version: 2 });
    expect(await inBase(id)).toMatchObject({ version: 2, title: 'Первое — Резюме', data: { personal: { fullName: 'Первое' } } });
  });

  it('reports a failed write and accepts the same change later', async () => {
    const sid = await newVisitor();
    const { id } = (await call('POST', '/resumes', sid, {})).json();
    failOn = /UPDATE resumes/;
    const failed = await call('PATCH', `/resumes/${id}`, sid, { version: 1, patch: named('Второе') });
    expect(failed.statusCode).toBe(503);
    expect(failed.body).not.toMatch(/connection|version/);
    expect((await inBase(id)).version).toBe(1);

    failOn = null;
    expect((await call('GET', `/resumes/${id}`, sid)).json().data.personal.fullName).toBe('');
    expect((await call('PATCH', `/resumes/${id}`, sid, { version: 1, patch: named('Второе') })).json()).toEqual({ version: 2 });
  });

  it('does not confirm creating, copying, deleting or a new visit without the database', async () => {
    const sid = await newVisitor();
    const { id } = (await call('POST', '/resumes', sid, {})).json();
    failOn = /INSERT|DELETE/;
    const replies = await Promise.all([
      call('POST', '/resumes', sid, {}),
      call('POST', `/resumes/${id}/duplicate`, sid),
      call('DELETE', `/resumes/${id}`, sid),
      call('POST', '/session'),
    ]);
    expect(replies.map((r: any) => r.statusCode)).toEqual([503, 503, 503, 503]);
    expect(replies[3].cookies).toEqual([]);
    failOn = null;
    expect((await call('GET', '/resumes', sid)).json()).toHaveLength(1);
  });

  it('keeps the visitor when the database cannot be read', async () => {
    const sid = await newVisitor();
    failOn = /SELECT/;
    const reply = await call('GET', '/resumes', sid);
    expect(reply.statusCode).toBe(503);
    expect(reply.cookies).toEqual([]); // новая cookie отрезала бы человека от его резюме
  });

  it('shares resumes between servers and lets one of two simultaneous changes win', async () => {
    const sid = await newVisitor();
    const { id } = (await call('POST', '/resumes', sid, {})).json();
    const replies = await Promise.all([
      call('PATCH', `/resumes/${id}`, sid, { version: 1, patch: named('А') }),
      call('PATCH', `/resumes/${id}`, sid, { version: 1, patch: named('Б') }, otherServer),
    ]);
    expect(replies.map((r: any) => r.statusCode).sort()).toEqual([200, 409]);
    expect((await call('GET', `/resumes/${id}`, sid, undefined, otherServer)).json().version).toBe(2);
    expect((await call('GET', `/resumes/${id}`, await newVisitor(), undefined, otherServer)).statusCode).toBe(404);
    expect((await call('GET', '/resumes/not-an-id', sid)).statusCode).toBe(404);
  });

  it('keeps the photo in the resume and rejects other files', async () => {
    const sid = await newVisitor();
    const { id } = (await call('POST', '/resumes', sid, {})).json();
    const send = (bytes: string) =>
      call('POST', `/resumes/${id}/photo`, sid,
        `--x\r\nContent-Disposition: form-data; name="file"; filename="a.webp"\r\nContent-Type: image/webp\r\n\r\n${bytes}\r\n--x--\r\n`,
        server, { 'content-type': 'multipart/form-data; boundary=x' });
    expect((await send('<svg onload=alert(1)>')).statusCode).toBe(400);
    expect((await send('RIFF0000WEBPphoto')).statusCode).toBe(200);
    expect((await inBase(id)).data.personal.photoUrl).toMatch(/^data:image\/webp;base64,/);
    failOn = /UPDATE resumes/;
    expect((await send('RIFF0000WEBPother')).statusCode).toBe(503);
  });
});
