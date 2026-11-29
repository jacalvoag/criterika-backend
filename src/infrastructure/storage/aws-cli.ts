import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);

export class AwsOperationError extends Error {
  constructor(readonly code = 'AWS_OPERATION_FAILED') {
    super(code);
  }
}
export interface AwsJsonClient {
  call(
    service: 's3api' | 'rds',
    operation: string,
    args: readonly string[],
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>>;
}
/** Uses the instance role via the standard AWS CLI chain. No shell, static keys or raw stderr logs. */
export class AwsCli implements AwsJsonClient {
  constructor(
    private readonly region: string,
    private readonly endpoint?: string,
    private readonly executable = 'aws',
  ) {
    if (!/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(region))
      throw new AwsOperationError('AWS_REGION_INVALID');
    if (endpoint) {
      const url = new URL(endpoint);
      if (
        process.env.NODE_ENV === 'production' ||
        !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
        url.username ||
        url.password
      )
        throw new AwsOperationError('AWS_TEST_ENDPOINT_FORBIDDEN');
    }
    if (
      process.env.NODE_ENV === 'production' &&
      (process.env.AWS_ACCESS_KEY_ID || process.env.AWS_SECRET_ACCESS_KEY)
    )
      throw new AwsOperationError('AWS_INSTANCE_ROLE_REQUIRED');
  }
  async call(
    service: 's3api' | 'rds',
    operation: string,
    args: readonly string[],
    signal?: AbortSignal,
  ) {
    try {
      const { stdout } = await exec(
        this.executable,
        [
          service,
          operation,
          ...args,
          '--region',
          this.region,
          '--output',
          'json',
          '--no-paginate',
          ...(this.endpoint ? ['--endpoint-url', this.endpoint] : []),
        ],
        {
          encoding: 'utf8',
          timeout: 30_000,
          maxBuffer: 8 * 1024 * 1024,
          signal,
          env: { ...process.env, AWS_PAGER: '', AWS_CLI_AUTO_PROMPT: 'off' },
        },
      );
      const value: unknown = stdout.trim() ? JSON.parse(stdout) : {};
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new AwsOperationError('AWS_RESPONSE_INVALID');
      return value as Record<string, unknown>;
    } catch {
      throw new AwsOperationError();
    }
  }
}
