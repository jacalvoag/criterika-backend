import { S3ObjectStorage } from './s3-object-storage.js';
const bucket = 'criterika-prueba-evidencias';
describe('Borrado S3 con versiones', () => {
  it('retira versiones y delete markers y comprueba ausencia, sin tocar claves con el mismo prefijo', async () => {
    const call = vi
      .fn()
      .mockResolvedValueOnce({
        Versions: [
          { Key: 'privacy/a', VersionId: 'v1' },
          { Key: 'privacy/ab', VersionId: 'ajeno' },
        ],
        DeleteMarkers: [{ Key: 'privacy/a', VersionId: 'd1' }],
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    expect(
      await new S3ObjectStorage({ call }, bucket, 'privacy/').delete(
        'privacy/a',
      ),
    ).toBe('DELETED');
    expect(JSON.parse(call.mock.calls[1]![2][3]).Objects).toEqual([
      { Key: 'privacy/a', VersionId: 'v1' },
      { Key: 'privacy/a', VersionId: 'd1' },
    ]);
    expect(call).toHaveBeenCalledTimes(3);
  });
  it('un error parcial no acredita borrado', async () => {
    const call = vi
      .fn()
      .mockResolvedValueOnce({
        Versions: [{ Key: 'privacy/a', VersionId: 'v1' }],
      })
      .mockResolvedValueOnce({ Errors: [{ Code: 'AccessDenied' }] });
    await expect(
      new S3ObjectStorage({ call }, bucket, 'privacy/').delete('privacy/a'),
    ).rejects.toThrow();
  });
  it('no solicita nada fuera del bucket/prefijo permitido', async () => {
    const call = vi.fn();
    const storage = new S3ObjectStorage({ call }, bucket, 'privacy/');
    for (const key of ['other/a', 'privacy/../a', 'privacy/'])
      await expect(storage.delete(key)).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
  });
  it('una respuesta paginada incoherente falla cerrada', async () => {
    const call = vi.fn().mockResolvedValue({ IsTruncated: true });
    await expect(
      new S3ObjectStorage({ call }, bucket, 'privacy/').delete('privacy/a'),
    ).rejects.toThrow();
  });
});

describe('Escritura S3 privada', () => {
  it('crea el objeto solo si no existe y sin pasar bytes por argv', async () => {
    const call = vi.fn().mockResolvedValue({});
    await new S3ObjectStorage({ call }, bucket, 'privacy/').put(
      'privacy/media/a',
      Buffer.from('contenido'),
      'image/png',
    );
    const args = call.mock.calls[0]![2] as string[];
    expect(args).toEqual(
      expect.arrayContaining([
        '--if-none-match',
        '*',
        '--content-type',
        'image/png',
      ]),
    );
    expect(args.join(' ')).not.toContain('contenido');
  });
  it('rechaza claves fuera del prefijo y tipos mal formados antes de llamar a AWS', async () => {
    const call = vi.fn();
    const storage = new S3ObjectStorage({ call }, bucket, 'privacy/');
    await expect(
      storage.put('otro/a', Buffer.alloc(1), 'image/png'),
    ).rejects.toThrow();
    await expect(
      storage.put('privacy/a', Buffer.alloc(1), 'x; y'),
    ).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
  });
});
