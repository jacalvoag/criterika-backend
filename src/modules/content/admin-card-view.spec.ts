import {
  cardHasUnpublishedChanges,
  cardPublicationErrors,
  draftSlots,
  laterStagesBlocked,
  mediaErrors,
  projectAdminCard,
} from './admin-card-view.js';
import type {
  AdminCardRecord,
  MediaFact,
} from './repositories/admin-card.repository.js';

const m = (n: number) => `00000000-0000-4000-8000-00000000050${n}`;
const card = (over: Partial<AdminCardRecord> = {}): AdminCardRecord => ({
  id: 'c',
  unidadId: 'u',
  nombre: 'N',
  descripcion: 'D',
  estado: 'BORRADOR',
  imagenBase: m(1),
  publicado: { nombre: null, descripcion: null, imagenBase: null },
  etapas: [1, 2, 3].map((n) => ({
    numero: n as 1 | 2 | 3,
    imagen: m(n + 1),
    imagenPublicada: null,
    habilitada: true,
  })),
  version: 4n,
  ...over,
});
const published = (): AdminCardRecord => {
  const c = card({ estado: 'PUBLICADO' });
  c.publicado = { nombre: 'N', descripcion: 'D', imagenBase: m(1) };
  c.etapas.forEach((e) => (e.imagenPublicada = e.imagen));
  return c;
};

describe('proyección de la carta', () => {
  it('tres evoluciones con precios fijos y versión numérica', () => {
    const v = projectAdminCard(card());
    expect(v.version).toBe(4);
    expect(v.evoluciones.map((e) => e.costoGemas)).toEqual([150, 350, 500]);
    expect(v.imagenBaseMediaId).toBe(m(1));
  });
  it('cambios sin publicar: nunca publicada, igual, y cada campo que difiere', () => {
    expect(cardHasUnpublishedChanges(card())).toBe(true);
    expect(cardHasUnpublishedChanges(published())).toBe(false);
    const name = published();
    name.nombre = 'Otro';
    const base = published();
    base.imagenBase = m(9);
    const stage = published();
    stage.etapas[1]!.imagen = m(9);
    const text = published();
    text.descripcion = 'Otra';
    for (const c of [name, base, stage, text])
      expect(cardHasUnpublishedChanges(c)).toBe(true);
  });
});

describe('reglas de publicación', () => {
  it('una carta completa no tiene errores', () => {
    expect(cardPublicationErrors(card())).toEqual([]);
  });
  it('un error por requisito con su ruta', () => {
    const c = card({ imagenBase: null });
    c.etapas[1]!.imagen = null;
    c.etapas[2]!.imagen = c.etapas[0]!.imagen;
    expect(cardPublicationErrors(c).map((e) => [e.code, e.path])).toEqual([
      ['MISSING_BASE_IMAGE', 'imagenBaseMediaId'],
      ['MISSING_EVOLUTION_IMAGE', 'evoluciones/2/imagenMediaId'],
      ['DUPLICATE_IMAGE', 'imagenes'],
    ]);
  });
  it('la base repetida como evolución es imagen duplicada', () => {
    const c = card();
    c.etapas[0]!.imagen = c.imagenBase;
    expect(cardPublicationErrors(c).map((e) => e.code)).toEqual([
      'DUPLICATE_IMAGE',
    ]);
  });
});

describe('imágenes', () => {
  const ok: MediaFact = {
    uso: 'EVOLUCION',
    estado: 'ACTIVO',
    tipo: 'image/png',
  };
  it('cada posición exige el uso que le corresponde', () => {
    const slots = draftSlots(card());
    expect(slots.map((s) => s.uso)).toEqual([
      'CARTA_BASE',
      'EVOLUCION',
      'EVOLUCION',
      'EVOLUCION',
    ]);
    expect(draftSlots(card({ imagenBase: null, etapas: [] }))).toEqual([]);
  });
  it.each([
    ['inexistente', undefined, 'MEDIA_NOT_FOUND'],
    ['no activa', { ...ok, estado: 'REGISTRADO' }, 'MEDIA_NOT_ACTIVE'],
    ['pdf', { ...ok, tipo: 'application/pdf' }, 'MEDIA_NOT_IMAGE'],
    ['otro uso', { ...ok, uso: 'AVATAR' }, 'MEDIA_WRONG_USE'],
  ])('imagen %s', (_n, fact, code) => {
    const slots = [{ path: 'p', id: m(2), uso: 'EVOLUCION' as const }];
    const facts = new Map(fact ? [[m(2), fact as MediaFact]] : []);
    expect(mediaErrors(slots, facts)).toEqual([
      expect.objectContaining({ path: 'p', code }),
    ]);
  });
  it('una imagen válida no produce errores', () => {
    expect(
      mediaErrors(
        [{ path: 'p', id: m(2), uso: 'EVOLUCION' }],
        new Map([[m(2), ok]]),
      ),
    ).toEqual([]);
  });
});

describe('advertencia de etapas', () => {
  const view = (flags: boolean[]) => ({
    evoluciones: flags.map((h, i) => ({
      etapa: i + 1,
      imagenMediaId: null,
      habilitada: h,
      costoGemas: 0,
    })),
  });
  it('hay advertencia solo si una etapa posterior sigue habilitada', () => {
    expect(laterStagesBlocked(view([false, true, true]), 1)).toBe(true);
    expect(laterStagesBlocked(view([false, false, true]), 1)).toBe(true);
    expect(laterStagesBlocked(view([true, true, false]), 3)).toBe(false);
    expect(laterStagesBlocked(view([false, false, false]), 1)).toBe(false);
  });
});
