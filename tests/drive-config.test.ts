import { describe, expect, it } from 'vitest';
import { r2EndpointOverride, r2Host, presignR2, type DriveConfig } from '../src/drive/drive-config.js';

const CFG: DriveConfig = {
  accountId: 'acct123',
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  bucket: 'quantmail-drive',
};
const FIXED_NOW = new Date('2026-12-25T12:00:00Z');

describe('R2 endpoint override (QUANTDRIVE_R2_ENDPOINT)', () => {
  it('unset: the signing host is the production R2 host, unchanged', () => {
    expect(r2EndpointOverride({})).toBeNull();
    expect(r2Host(CFG, {})).toBe('acct123.r2.cloudflarestorage.com');
  });

  it('loopback http (127.0.0.1 or localhost) is accepted for dev stores', () => {
    expect(r2Host(CFG, { QUANTDRIVE_R2_ENDPOINT: 'http://127.0.0.1:9000' })).toBe('127.0.0.1:9000');
    expect(r2Host(CFG, { QUANTDRIVE_R2_ENDPOINT: 'http://localhost:9000' })).toBe('localhost:9000');
  });

  it('https is accepted for any host', () => {
    expect(r2Host(CFG, { QUANTDRIVE_R2_ENDPOINT: 'https://s3.example.test' })).toBe('s3.example.test');
  });

  it('a non-loopback plain-http URL is rejected, and the production host is used instead', () => {
    expect(r2EndpointOverride({ QUANTDRIVE_R2_ENDPOINT: 'http://evil.example:9000' })).toBeNull();
    expect(r2Host(CFG, { QUANTDRIVE_R2_ENDPOINT: 'http://evil.example:9000' })).toBe('acct123.r2.cloudflarestorage.com');
  });

  it('a malformed URL is ignored', () => {
    expect(r2EndpointOverride({ QUANTDRIVE_R2_ENDPOINT: 'not a url' })).toBeNull();
  });

  it('the override keeps the path-style /<bucket>/<key> form and signs against the override host', () => {
    const presigned = presignR2(CFG, { method: 'GET', key: 'owner-1/abc123', now: FIXED_NOW, ttlSeconds: 300 });
    // Re-run with the override in the environment; presignR2 reads process.env for the host.
    const prior = process.env['QUANTDRIVE_R2_ENDPOINT'];
    process.env['QUANTDRIVE_R2_ENDPOINT'] = 'http://127.0.0.1:9000';
    try {
      const dev = presignR2(CFG, { method: 'GET', key: 'owner-1/abc123', now: FIXED_NOW, ttlSeconds: 300 });
      expect(dev.url.startsWith('http://127.0.0.1:9000/quantmail-drive/owner-1/abc123?')).toBe(true);
      expect(dev.url).toContain('X-Amz-Signature=');
      expect(dev.url).not.toContain('r2.cloudflarestorage.com');
      expect(presigned.url.startsWith('https://acct123.r2.cloudflarestorage.com/quantmail-drive/owner-1/abc123?')).toBe(true);
    } finally {
      if (prior === undefined) delete process.env['QUANTDRIVE_R2_ENDPOINT'];
      else process.env['QUANTDRIVE_R2_ENDPOINT'] = prior;
    }
  });
});
