import { isAllowedAdminBrowserRequest } from './admin-browser-request.js';

const ORIGINS = ['https://panel.example.invalid'];

describe('isAllowedAdminBrowserRequest', () => {
  it('acepta origen de la lista y la guarda CSRF', () => {
    expect(
      isAllowedAdminBrowserRequest(
        { origin: ORIGINS[0], 'x-csrf-guard': '1' },
        ORIGINS,
      ),
    ).toBe(true);
  });
  it.each([
    ['sin Origin', { 'x-csrf-guard': '1' }],
    [
      'Origin ajeno',
      { origin: 'https://otro.example.invalid', 'x-csrf-guard': '1' },
    ],
    [
      'Origin con ruta',
      { origin: 'https://panel.example.invalid/', 'x-csrf-guard': '1' },
    ],
    ['Origin null', { origin: 'null', 'x-csrf-guard': '1' }],
    ['sin guarda', { origin: ORIGINS[0] }],
    ['guarda distinta de 1', { origin: ORIGINS[0], 'x-csrf-guard': '0' }],
    ['guarda repetida', { origin: ORIGINS[0], 'x-csrf-guard': ['1', '1'] }],
  ])('rechaza %s', (_n, headers) => {
    expect(isAllowedAdminBrowserRequest(headers, ORIGINS)).toBe(false);
  });
  it('lista vacia: rechaza todo', () => {
    expect(
      isAllowedAdminBrowserRequest(
        { origin: ORIGINS[0], 'x-csrf-guard': '1' },
        [],
      ),
    ).toBe(false);
  });
});
