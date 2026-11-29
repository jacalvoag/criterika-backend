import { describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { privacyHttpGate } from './privacy-http-gate.js';

function reply() {
  const response = {
    setHeader: vi.fn(),
    status: vi.fn(),
    type: vi.fn(),
    json: vi.fn(),
  };
  response.status.mockReturnValue(response);
  response.type.mockReturnValue(response);
  return response;
}

describe('privacy HTTP gate', () => {
  it('returns the standard sanitized, uncacheable problem on failure', async () => {
    const response = reply(),
      next = vi.fn();
    const gate = privacyHttpGate(() =>
      Promise.reject(new Error('private detail')),
    );
    await gate({} as Request, response as unknown as Response, next);
    expect(next).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(503);
    expect(response.type).toHaveBeenCalledWith('application/problem+json');
    expect(response.setHeader).toHaveBeenCalledWith(
      'Cache-Control',
      'no-store',
    );
    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '5');
    expect(response.json).toHaveBeenCalledWith({
      type: 'about:blank',
      title: 'Unavailable',
      status: 503,
      detail: 'Servicio no disponible.',
      code: 'SERVICE_UNAVAILABLE',
      requestId: expect.any(String),
    });
    const body = response.json.mock.calls[0]![0] as { requestId: string };
    expect(response.setHeader).toHaveBeenCalledWith(
      'X-Request-Id',
      body.requestId,
    );
  });

  it('rechecks at the five-second boundary and blocks when evidence disappears', async () => {
    let now = 10000;
    const check = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error());
    const gate = privacyHttpGate(check, () => now),
      response = reply(),
      next = vi.fn();
    await gate({} as Request, response as unknown as Response, next);
    now = 14999;
    await gate({} as Request, response as unknown as Response, next);
    expect(check).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(2);
    now = 15000;
    await gate({} as Request, response as unknown as Response, next);
    expect(check).toHaveBeenCalledTimes(2);
    expect(next).toHaveBeenCalledTimes(2);
    expect(response.status).toHaveBeenCalledWith(503);
  });

  it('does not swallow errors raised by downstream middleware', async () => {
    const gate = privacyHttpGate(async () => undefined);
    const next: NextFunction = () => {
      throw new Error('downstream');
    };
    await expect(
      gate({} as Request, reply() as unknown as Response, next),
    ).rejects.toThrow('downstream');
  });
});
