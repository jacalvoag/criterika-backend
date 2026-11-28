import { Module } from '@nestjs/common';
import { PlayerAccountAccessService } from './player-account-access.service.js';
import { PostgresPlayerAccountStateRepository } from './repositories/player-account-state.repository.js';
import { PostgresPlayerProfileRepository } from './repositories/player-profile.repository.js';

/** Repositories stay internal; consumers import this module for the service only. */
@Module({
  providers: [
    PostgresPlayerProfileRepository,
    PostgresPlayerAccountStateRepository,
    {
      provide: PlayerAccountAccessService,
      inject: [
        PostgresPlayerProfileRepository,
        PostgresPlayerAccountStateRepository,
      ],
      useFactory: (
        profiles: PostgresPlayerProfileRepository,
        states: PostgresPlayerAccountStateRepository,
      ) => new PlayerAccountAccessService(profiles, states),
    },
  ],
  exports: [PlayerAccountAccessService],
})
export class PlayerAccountAccessModule {}
