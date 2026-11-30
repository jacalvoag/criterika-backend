import { createHash } from 'node:crypto';
import { normalizeWordText } from '../minigames/word-normalization.js';
import type { ActivityContent } from './admin-activity-content.js';

/** Activities that need a reviewed board before their level can be published. */
export const isBoardContent = (
  content: ActivityContent,
): content is Extract<ActivityContent, { tablero: unknown }> =>
  content.tipo === 'SOPA_LETRAS' || content.tipo === 'CRUCIGRAMA';

/**
 * What a generated board depends on: the type, each word's identity and
 * normalized text, and the dimensions. Clues, instructions and the criteria do
 * not change where a word sits, so editing them keeps an approval valid;
 * changing a word, adding or removing one, or resizing the board does not.
 */
export function boardFingerprint(
  content: Extract<ActivityContent, { tablero: unknown }>,
): Buffer {
  const words = content.palabras
    .map((w) => ({ id: w.id, t: normalizeWordText(w.palabra) }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return createHash('sha256')
    .update(
      JSON.stringify({
        tipo: content.tipo,
        palabras: words,
        filas: content.tablero.filas,
        columnas: content.tablero.columnas,
      }),
    )
    .digest();
}
