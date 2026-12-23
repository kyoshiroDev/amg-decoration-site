// Module global de l'infrastructure : magasin de sessions, anti-répétition, compteurs de
// blocage, témoins d'appareil et pool du journal,
// démarrés après l'amorçage et fermés à l'arrêt (SIGTERM, app.close()).
import {
  Inject,
  Injectable,
  Module,
  type DynamicModule,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { Infrastructure } from './infrastructure.js';
import {
  ACCOUNT_STORE_OVERRIDE,
  ATTEMPT_STORE,
  CLOCK,
  DEVICE_STORE,
  JOURNAL_BUDGET,
  JOURNAL_WRITER,
  ONCE_STORE,
  SESSION_STORE,
} from './tokens.js';

const INFRASTRUCTURE = Symbol('INFRASTRUCTURE');

@Injectable()
export class InfrastructureLifecycle implements OnApplicationBootstrap, OnApplicationShutdown {
  constructor(@Inject(INFRASTRUCTURE) private readonly infrastructure: Infrastructure) {}

  onApplicationBootstrap(): void {
    this.infrastructure.start();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.infrastructure.close();
  }
}

@Module({})
export class InfrastructureModule {
  static forRoot(infrastructure: Infrastructure): DynamicModule {
    return {
      module: InfrastructureModule,
      global: true,
      providers: [
        { provide: INFRASTRUCTURE, useValue: infrastructure },
        { provide: SESSION_STORE, useValue: infrastructure.sessionStore },
        { provide: ONCE_STORE, useValue: infrastructure.onceStore },
        { provide: ATTEMPT_STORE, useValue: infrastructure.attemptStore },
        { provide: DEVICE_STORE, useValue: infrastructure.deviceStore },
        { provide: ACCOUNT_STORE_OVERRIDE, useValue: infrastructure.accountStore },
        { provide: CLOCK, useValue: infrastructure.now },
        { provide: JOURNAL_BUDGET, useValue: infrastructure.journalBudget },
        { provide: JOURNAL_WRITER, useValue: infrastructure.journal },
        InfrastructureLifecycle,
      ],
      exports: [
        SESSION_STORE,
        ONCE_STORE,
        ATTEMPT_STORE,
        DEVICE_STORE,
        ACCOUNT_STORE_OVERRIDE,
        CLOCK,
        JOURNAL_BUDGET,
        JOURNAL_WRITER,
      ],
    };
  }
}
