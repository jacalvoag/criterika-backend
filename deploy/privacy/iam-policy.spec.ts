import { execFileSync } from 'node:child_process';

const base = {
  AWS_ACCOUNT_ID: '123456789012',
  AWS_REGION: 'us-east-2',
  PRIVACY_S3_BUCKET: 'ejemplo-archivos',
  PRIVACY_LEDGER_BUCKET: 'ejemplo-registro',
  PRIVACY_BACKUP_EXPORT_BUCKET: 'ejemplo-respaldos',
};

type Statement = {
  Effect: string;
  Action: string[];
  Resource: string[];
  Condition?: unknown;
};

function policy(extra: Record<string, string> = {}) {
  const out = execFileSync('python3', ['-I', 'deploy/privacy/iam-policy.py'], {
    env: { PATH: process.env.PATH ?? '', ...base, ...extra },
    encoding: 'utf8',
  });
  return (JSON.parse(out) as { Statement: Statement[] }).Statement;
}

const puts = (statements: Statement[], effect: string) =>
  statements.filter(
    (s) => s.Effect === effect && s.Action.includes('s3:PutObject'),
  );

describe('política IAM de privacidad y medios', () => {
  it('concede PutObject solo en el subprefijo de medios del bucket de archivos y en el objeto del registro', () => {
    const resources = puts(policy(), 'Allow').flatMap((s) => s.Resource);
    expect(resources.sort()).toEqual([
      'arn:aws:s3:::ejemplo-archivos/privacy/media/*',
      'arn:aws:s3:::ejemplo-registro/ledger/deletions-v1.json',
    ]);
  });

  it('respeta un prefijo configurado y no escribe en respaldos ni en otras rutas', () => {
    const statements = policy({ PRIVACY_S3_PREFIX: 'archivos-privados/' });
    const allowed = puts(statements, 'Allow').flatMap((s) => s.Resource);
    expect(allowed).toContain(
      'arn:aws:s3:::ejemplo-archivos/archivos-privados/media/*',
    );
    expect(allowed.some((r) => r.includes('ejemplo-respaldos'))).toBe(false);
    expect(
      allowed.filter((r) => r.startsWith('arn:aws:s3:::ejemplo-archivos/')),
    ).toEqual(['arn:aws:s3:::ejemplo-archivos/archivos-privados/media/*']);
  });

  it('exige la creación condicional (If-None-Match) en los medios', () => {
    const deny = puts(policy(), 'Deny').find((s) =>
      s.Resource.includes('arn:aws:s3:::ejemplo-archivos/privacy/media/*'),
    );
    expect(deny?.Condition).toEqual({ Null: { 's3:if-none-match': 'true' } });
  });

  it('la lectura y el borrado siguen limitados al prefijo de archivos y no hay escritura pública', () => {
    const statements = policy();
    const text = JSON.stringify(statements);
    expect(text).not.toContain('"Principal"');
    expect(text).not.toContain('s3:PutBucketPolicy');
    expect(text).not.toContain('s3:PutObjectAcl');
    const dangerous = statements.filter(
      (s) =>
        s.Effect === 'Allow' &&
        s.Action.includes('s3:PutObject') &&
        s.Resource.includes('*'),
    );
    expect(dangerous).toEqual([]);
  });
});
