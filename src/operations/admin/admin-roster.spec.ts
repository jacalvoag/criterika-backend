import { parseAdminRoster } from './admin-roster.js';

const roster = () => ({
  administradores: ['uno', 'dos', 'tres'].map((n) => ({
    correo: `${n}@example.invalid`,
    nombre: `Nombre ${n}`,
    apellidos: 'Prueba',
  })),
});

it('normaliza correos sin eliminar puntos o sufijos y copia las identidades', () => {
  const input = roster();
  input.administradores[0].correo = ' Uno.Prueba+test@EXAMPLE.INVALID ';
  const result = parseAdminRoster(input);
  expect(result[0].correo).toBe('uno.prueba+test@example.invalid');
  result[0].nombre = 'Cambio';
  expect(input.administradores[0].nombre).toBe('Nombre uno');
});

it.each([
  null,
  [],
  { administradores: [] },
  { ...roster(), clave: 'secreto ficticio' },
  {
    administradores: [...roster().administradores, roster().administradores[0]],
  },
  {
    administradores: roster().administradores.map(
      () => roster().administradores[0],
    ),
  },
  {
    administradores: roster().administradores.map((r) => ({
      ...r,
      nombre: ' ',
    })),
  },
  {
    administradores: roster().administradores.map((r) => ({
      ...r,
      nombre: 'texto\ninyectado',
    })),
  },
  {
    administradores: roster().administradores.map((r) => ({
      ...r,
      correo: 'inválido@example.invalid',
    })),
  },
  {
    administradores: roster().administradores.map((r) => ({
      ...r,
      contrasena: 'no debe admitirse',
    })),
  },
])('rechaza un manifiesto inválido sin reflejar valores: %j', (input) => {
  expect(() => parseAdminRoster(input)).toThrow('ADMIN_ROSTER_INVALID');
});
