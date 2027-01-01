import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

const RETRY_DELAY_MS = 3_000;
const MAX_WAIT_MS = 5 * 60_000;

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PrismaService.name);

  /**
   * After a server reboot this app can start before Postgres does, so keep
   * trying for a while. If the database never comes up, the error is thrown,
   * the process exits and PM2 starts it again.
   */
  async onModuleInit() {
    const giveUpAt = Date.now() + MAX_WAIT_MS;
    for (;;) {
      try {
        await this.$connect();
        return;
      } catch (err) {
        if (Date.now() >= giveUpAt) throw err;
        this.logger.warn(
          `Database not ready, trying again in ${RETRY_DELAY_MS / 1000}s`,
        );
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      }
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
