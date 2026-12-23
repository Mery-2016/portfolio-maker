import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvb-test-'));
let server: any;

beforeAll(async () => {
  // Только временная папка: рабочая база в проверках не используется.
  process.env.NODE_ENV = 'test';
  process.env.VERCEL = '1';
  process.env.DATA_DIR = dataDir;
  delete process.env.DATABASE_URL;
  ({ server } = await import('../src/server.js'));
  await server.ready();
});
afterAll(async () => {
  await server?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const call = (method: string, url: string, sid?: string, payload?: unknown, headers = {}) =>
  server.inject({ method, url: `/api/v1${url}`, payload, headers, cookies: sid ? { sid } : {} });
const newVisitor = async () => (await call('POST', '/session')).cookies.find((c: any) => c.name === 'sid').value;

describe('Personal data', () => {
  it('shows and changes a resume only for its owner', async () => {
    const owner = await newVisitor();
    const stranger = await newVisitor();
    const { id, version } = (await call('POST', '/resumes', owner, { language: 'ru' })).json();
    const patch = { personal: { fullName: 'Тест Секретный', position: 'Тест' }, contacts: { phone: '+998900000000' } };
    expect((await call('PATCH', `/resumes/${id}`, owner, { version, patch })).statusCode).toBe(200);
    const { exportId } = (await call('POST', `/resumes/${id}/export`, owner, {})).json();

    // Попытки занять чужое резюме по номеру и войти с чужим email
    expect((await call('POST', '/resumes', stranger, { id })).json().id).not.toBe(id);
    for (const step of ['request', 'verify']) {
      expect((await call('POST', `/auth/email/${step}`, stranger, { email: 'a@example.com', code: '1' })).statusCode).toBe(501);
    }

    for (const sid of [stranger, undefined, 'x'.repeat(64)]) {
      const replies = await Promise.all([
        call('GET', '/resumes', sid),
        call('GET', `/resumes/${id}`, sid),
        call('GET', `/render-data/${id}`, sid),
        call('GET', `/exports/${exportId}`, sid),
        call('PATCH', `/resumes/${id}`, sid, { version: 2, patch }),
        call('POST', `/resumes/${id}/duplicate`, sid),
        call('POST', `/resumes/${id}/ai/check`, sid),
        call('DELETE', `/resumes/${id}`, sid),
      ]);
      expect(replies.map((r: any) => r.statusCode)).toEqual([200, 404, 404, 404, 403, 404, 404, 404]);
      for (const reply of replies) expect(reply.body).not.toMatch(/Секретный|998900000000/);
    }

    const mine = (await call('GET', `/resumes/${id}`, owner)).json();
    expect(mine.data.personal.fullName).toBe('Тест Секретный');
    expect((await call('GET', `/exports/${exportId}`, owner)).statusCode).toBe(200);
  });

  it('does not let other sites read answers', async () => {
    const reply = await call('GET', '/resumes', undefined, undefined, { origin: 'https://example.com' });
    expect(reply.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('keeps passwords out of the repository', () => {
    const root = path.resolve(import.meta.dirname, '../../..');
    const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(f => f && fs.existsSync(path.join(root, f)));
    const secret = /npg_[A-Za-z0-9]{8,}|postgres(ql)?:\/\/[^\s:"'`]+:[^\s$"'`]+@|AIza[\w-]{30,}|gh[pousr]_\w{30,}|sk-[\w-]{30,}/;
    expect(files.filter(f => secret.test(fs.readFileSync(path.join(root, f), 'utf8')))).toEqual([]);
  });
});
