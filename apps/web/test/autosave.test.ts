import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultResumeData } from '@cvb/shared';

const ID = '11111111-1111-4111-8111-111111111111';
const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
});

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
let useResumeStore: typeof import('../src/store/resume.js').useResumeStore;
const fetchMock = vi.fn();
const state = () => useResumeStore.getState();
const type = (name: string) => state().updateField('personal.fullName', name);
const sent = (n: number) => JSON.parse(fetchMock.mock.calls[n][1].body);

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  store.clear();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  ({ useResumeStore } = await import('../src/store/resume.js'));
  state().initResume(ID, createDefaultResumeData(ID), 1);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('Autosave', () => {
  it('says saved only after the server confirms', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
    type('Анна');
    await vi.advanceTimersByTimeAsync(1500);
    expect(state()).toMatchObject({ saveState: 'saving', lastSavedAt: null });
    answer(reply(200, { version: 2 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(state()).toMatchObject({ saveState: 'saved', serverVersion: 2 });
    expect(store.size).toBe(0);
  });

  it('shows a refused save, keeps the change and repeats it', async () => {
    fetchMock.mockResolvedValueOnce(reply(503, {})).mockResolvedValueOnce(reply(200, { version: 2 }));
    type('Анна');
    await vi.advanceTimersByTimeAsync(1500);
    expect(state()).toMatchObject({ saveState: 'error', lastSavedAt: null });
    expect(store.size).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state().saveState).toBe('saved');
    expect(sent(1).patch.personal.fullName).toBe('Анна');
  });

  it('does not repeat a permanent refusal and tells a lost network apart', async () => {
    fetchMock.mockResolvedValueOnce(reply(404, {})).mockRejectedValueOnce(new TypeError('network'));
    type('Анна');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state().saveState).toBe('error');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    type('Анна Б');
    await vi.advanceTimersByTimeAsync(1500);
    expect(state().saveState).toBe('offline');
  });

  it('sends what was typed while the previous save was running', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise(resolve => (answer = resolve))).mockResolvedValueOnce(reply(200, { version: 3 }));
    type('Анна');
    await vi.advanceTimersByTimeAsync(1500);
    type('Анна Иванова');
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    answer(reply(200, { version: 2 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(sent(1)).toMatchObject({ version: 2, patch: { personal: { fullName: 'Анна Иванова' } } });
    await vi.advanceTimersByTimeAsync(0);
    expect(state().saveState).toBe('saved');
  });

  it('keeps the latest text when another tab saved first', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise(resolve => (answer = resolve))).mockResolvedValueOnce(reply(200, { version: 6 }));
    type('Анна');
    await vi.advanceTimersByTimeAsync(1500);
    type('Анна Иванова');
    answer(reply(409, { version: 5, data: createDefaultResumeData(ID) }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(sent(1)).toMatchObject({ version: 5, patch: { personal: { fullName: 'Анна Иванова' } } });
    expect(state().saveState).toBe('saved');
  });

  it('sends unconfirmed changes after the page is opened again', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('network')).mockResolvedValueOnce(reply(200, { version: 2 }));
    type('Анна');
    await vi.advanceTimersByTimeAsync(1500);
    state().initResume(ID, createDefaultResumeData(ID), 1);
    expect(state().data.personal.fullName).toBe('Анна');
    await vi.advanceTimersByTimeAsync(1500);
    expect(state().saveState).toBe('saved');
  });
});
