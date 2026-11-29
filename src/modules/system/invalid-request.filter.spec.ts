import { BadRequestException } from '@nestjs/common';
import { InvalidRequestFilter } from './invalid-request.filter.js';

function run(exception: BadRequestException) {
  const headers: Record<string, string> = {};
  let status = 0;
  let type = '';
  let body: Record<string, unknown> = {};
  const response = {
    setHeader: (k: string, v: string) => (headers[k] = v),
    status(s: number) {
      status = s;
      return this;
    },
    type(t: string) {
      type = t;
      return this;
    },
    json(b: Record<string, unknown>) {
      body = b;
      return this;
    },
  };
  new InvalidRequestFilter().catch(exception, {
    switchToHttp: () => ({ getResponse: () => response }),
  } as never);
  return { headers, status, type, body };
}

describe('InvalidRequestFilter', () => {
  it('responde INVALID_REQUEST sin reflejar el mensaje de la excepción', () => {
    const r = run(new BadRequestException('Unexpected token SECRETO-FICTICIO'));
    expect(r.status).toBe(400);
    expect(r.type).toBe('application/problem+json');
    expect(r.body.code).toBe('INVALID_REQUEST');
    expect(r.headers['Cache-Control']).toBe('no-store');
    expect(r.headers['X-Request-Id']).toBe(r.body.requestId);
    expect(JSON.stringify(r)).not.toContain('SECRETO-FICTICIO');
  });
});
