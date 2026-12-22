import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendComposedMail } from './api-compose';

const payload = { to: ['recipient@example.test'], subject: 'Hello', body: 'Body' };
const respond = (body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status: 202 }));

afterEach(() => vi.unstubAllGlobals());

describe('sendComposedMail scheduled and held responses', () => {
  it('reads the job id and time from the nested job of a scheduled send', async () => {
    vi.stubGlobal('fetch', respond({ status: 'SCHEDULED', job: { jobId: 'job-9', scheduledAt: '2030-01-02T09:00:00.000Z' } }));
    await expect(sendComposedMail({ ...payload, scheduledAt: '2030-01-02T09:00:00.000Z' })).resolves.toEqual({
      kind: 'scheduled',
      jobId: 'job-9',
      scheduledAt: '2030-01-02T09:00:00.000Z',
    });
  });

  it('prefers a top-level jobId and falls back to the requested time when the job has none', async () => {
    vi.stubGlobal('fetch', respond({ status: 'SCHEDULED', jobId: 'top', job: { jobId: 'nested' } }));
    await expect(sendComposedMail({ ...payload, scheduledAt: '2030-01-02T09:00:00.000Z' })).resolves.toMatchObject({
      kind: 'scheduled',
      jobId: 'top',
      scheduledAt: '2030-01-02T09:00:00.000Z',
    });
  });

  it('returns no job id for a scheduled reply without one and ignores a non-object job', async () => {
    vi.stubGlobal('fetch', respond({ status: 'SCHEDULED', job: 'nope' }));
    const outcome = await sendComposedMail({ ...payload, scheduledAt: '2030-01-02T09:00:00.000Z' });
    expect(outcome).toMatchObject({ kind: 'scheduled', jobId: undefined });
  });

  it('keeps the undo-hold contract: top-level jobId and sendAt', async () => {
    vi.stubGlobal('fetch', respond({ status: 'pending', jobId: 'hold-1', sendAt: 1_900_000_000_000, job: { jobId: 'hold-1' } }));
    await expect(sendComposedMail({ ...payload, undoSendSeconds: 10 })).resolves.toEqual({
      kind: 'pending',
      jobId: 'hold-1',
      sendAt: 1_900_000_000_000,
    });
  });
});
