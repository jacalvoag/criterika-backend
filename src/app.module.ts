import { HealthModule } from './modules/system/health.module.js';
import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { InvalidRequestFilter } from './modules/system/invalid-request.filter.js';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { PostgresModule } from './database/postgres.module.js';
import { RegistrationHttpModule } from './modules/auth/registration-http.module.js';
import { REGISTRATION_RATE_LIMITER } from './modules/auth/registration-http.controller.js';
import { RegistrationRateLimiterService } from './modules/auth/registration-rate-limiter.js';
import { PlayerEconomyModule } from './modules/economy/player-economy.module.js';
import { AttemptHeartbeatModule } from './modules/gameplay/attempt-heartbeat.module.js';
import { LevelPreviewModule } from './modules/content/level-preview.module.js';
import { PlayerShopModule } from './modules/economy/player-shop.module.js';
import { CurrentAttemptModule } from './modules/gameplay/current-attempt.module.js';
import { PlayerMediaModule } from './modules/media/player-media.module.js';
import { PlayerPrivacyModule } from './modules/privacy/player-privacy.module.js';

@Module({
  imports: [
    PostgresModule,
    HealthModule,
    RegistrationHttpModule.register({
      provide: REGISTRATION_RATE_LIMITER,
      useClass: RegistrationRateLimiterService,
    }),
    PlayerEconomyModule,
    AttemptHeartbeatModule,
    LevelPreviewModule,
    PlayerShopModule,
    CurrentAttemptModule,
    PlayerMediaModule,
    PlayerPrivacyModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    { provide: APP_FILTER, useClass: InvalidRequestFilter },
  ],
})
export class AppModule {}
