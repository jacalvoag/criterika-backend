import { BootstrapEmailCode } from './bootstrap-email-code.js';

it('solo acepta un código entregado y una sola vez, sin serializar secretos', async () => {
  const challenge = new BootstrapEmailCode(
    () => 0,
    () => '123456',
  );
  expect(challenge.accept('123456')).toBe('not_sent');
  let delivered = '';
  await challenge.deliver(async (code) => {
    delivered = code;
  });
  expect(delivered).toBe('123456');
  expect(JSON.stringify(challenge)).not.toContain('123456');
  expect(challenge.accept('123456')).toBe('verified');
  expect(challenge.valid()).toBe(true);
  expect(challenge.accept('123456')).toBe('used');
  challenge.close();
  expect(challenge.valid()).toBe(false);
});

it('vence exactamente a los diez minutos también después de verificar', async () => {
  let now = 10;
  const challenge = new BootstrapEmailCode(
    () => now,
    () => '123456',
  );
  await challenge.deliver(async () => {});
  now += 599999;
  expect(challenge.accept('123456')).toBe('verified');
  now++;
  expect(challenge.valid()).toBe(false);
});

it('rechaza un código correcto si ya venció antes de introducirlo', async () => {
  let now = 0;
  const challenge = new BootstrapEmailCode(
    () => now,
    () => '123456',
  );
  await challenge.deliver(async () => {});
  now = 600000;
  expect(challenge.accept('123456')).toBe('expired');
  expect(challenge.valid()).toBe(false);
});

it('bloquea al quinto fallo incluso si son entradas mal formadas', async () => {
  const challenge = new BootstrapEmailCode(
    () => 0,
    () => '123456',
  );
  await challenge.deliver(async () => {});
  for (let n = 0; n < 4; n++)
    expect(challenge.accept('no es código')).toBe('invalid');
  expect(challenge.accept('000000')).toBe('locked');
  expect(challenge.accept('123456')).toBe('locked');
  expect(challenge.valid()).toBe(false);
});

it('un fallo de entrega no habilita verificación ni reenvío de la misma instancia', async () => {
  const challenge = new BootstrapEmailCode(
    () => 0,
    () => '123456',
  );
  await expect(
    challenge.deliver(async () => {
      throw new Error('SMTP ficticio');
    }),
  ).rejects.toThrow();
  expect(challenge.accept('123456')).toBe('not_sent');
  await expect(challenge.deliver(async () => {})).rejects.toThrow(
    'ADMIN_EMAIL_CODE_USED',
  );
  challenge.close();
});

it('cerrar invalida un código todavía no utilizado', async () => {
  const challenge = new BootstrapEmailCode(
    () => 0,
    () => '123456',
  );
  await challenge.deliver(async () => {});
  challenge.close();
  expect(challenge.accept('123456')).toBe('used');
});
