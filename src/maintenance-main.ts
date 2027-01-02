import { NestFactory } from '@nestjs/core';

import { MaintenanceModule } from './maintenance.module';

import { validateCoinbaseTagConfig } from './utils/coinbase-verse.utils';

async function bootstrap(): Promise<void> {
    process.env.MASTER = 'true';
    process.env.API_ENABLED = 'false';

    const application = await NestFactory.createApplicationContext(
        MaintenanceModule,
    );
    validateCoinbaseTagConfig();
    application.enableShutdownHooks();
    console.log('Maintenance services started');
}

void bootstrap();
