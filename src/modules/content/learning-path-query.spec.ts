import { parseLearningPathQuery } from './learning-path-query.js';

describe('parseLearningPathQuery', () => {
  it('sin parámetros: límite 20 y sin cursor', () => {
    expect(parseLearningPathQuery({})).toEqual({
      ok: true,
      value: { limit: 20, cursor: undefined },
    });
  });
  it('acepta límite 1 y 100 y conserva el cursor', () => {
    expect(parseLearningPathQuery({ limit: '1', cursor: 'x' })).toEqual({
      ok: true,
      value: { limit: 1, cursor: 'x' },
    });
    expect(parseLearningPathQuery({ limit: '100' }).ok).toBe(true);
  });
  it.each(['0', '101', '1.5', 'abc', '', '-1', '1e1'])(
    'límite %j: VALIDATION_FAILED',
    (limit) => {
      expect(parseLearningPathQuery({ limit })).toEqual({
        ok: false,
        reason: 'VALIDATION_FAILED',
      });
    },
  );
});
