import { Logger } from '@nestjs/common';
import { PrismaService } from './prisma.service';

describe('PrismaService start-up', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('waits for a database that is not ready yet', async () => {
    const service = new PrismaService({ datasourceUrl: 'postgresql://x/x' });
    const connect = jest
      .spyOn(service, '$connect')
      .mockRejectedValueOnce(new Error("Can't reach database server"))
      .mockRejectedValueOnce(new Error('the database system is starting up'))
      .mockResolvedValue(undefined);
    const ready = service.onModuleInit();
    await jest.advanceTimersByTimeAsync(6_000);
    await ready;
    expect(connect).toHaveBeenCalledTimes(3);
  });

  it('gives up after five minutes so PM2 can restart the app', async () => {
    const service = new PrismaService({ datasourceUrl: 'postgresql://x/x' });
    jest.spyOn(service, '$connect').mockRejectedValue(new Error('down'));
    const failed = expect(service.onModuleInit()).rejects.toThrow('down');
    await jest.advanceTimersByTimeAsync(5 * 60_000 + 3_000);
    await failed;
  });
});
