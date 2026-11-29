import { POSTGRES_POOL } from './database/postgres.pool.js';
import type { Pool } from 'pg';
import { createPrivacyReadiness } from './infrastructure/storage/privacy-readiness.js';
import type { Server } from 'node:http';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { APPLICATION_SETTINGS } from './config/application-config.module.js';
import type { ApplicationSettings } from './config/environment.js';
import { configureBodyParsing } from './modules/legal/admin-legal-draft-body-parser.js';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    abortOnError: false,
  });
  app.enableShutdownHooks();
  configureBodyParsing(app);

  try {
    const settings = app.get<ApplicationSettings>(APPLICATION_SETTINGS);

    if (settings.nodeEnv === 'production') {
      const checkPrivacy = await createPrivacyReadiness(
        app.get<Pool>(POSTGRES_POOL),
      );
      await checkPrivacy();
      let verifiedUntil = 0;
      app.use(
        async (
          req: import('express').Request,
          res: import('express').Response,
          next: import('express').NextFunction,
        ) => {
          if (req.path === '/health/live') return next();
          try {
            if (Date.now() >= verifiedUntil) {
              await checkPrivacy();
              verifiedUntil = Date.now() + 5000;
            }
            next();
          } catch {
            res
              .status(503)
              .type('application/problem+json')
              .json({
                type: 'about:blank',
                title: 'Servicio temporalmente no disponible',
                status: 503,
              });
          }
        },
      );
      app.set('trust proxy', '127.0.0.1');

      const server = app.getHttpServer() as Server;
      server.keepAliveTimeout = 5_000;
      server.headersTimeout = 65_000;
      server.requestTimeout = 60_000;

      await app.listen(settings.port, '127.0.0.1');
    } else {
      await app.listen(settings.port);
    }
  } catch (error) {
    await app.close();
    throw error;
  }
}

try {
  await bootstrap();
} catch {
  console.error(
    'No se pudo iniciar Criterika. Revisar configuración y conectividad PostgreSQL.',
  );
  process.exitCode = 1;
}
