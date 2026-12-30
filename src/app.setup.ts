import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { join } from 'path';
import { requestContextMiddleware } from './common/request-context';
import { cashierInstaller } from './common/utils/cashier-installer.util';

/**
 * Where the cashier program fetches its updates (its screens, and now and then a new installer). Linked from nowhere and
 * never listed: only the program knows the address (durob-cashier/src/updates.js). The files are copied into
 * public/cashier-updates by `npm run publish:cashier` in durob-cashier and go up with the server.
 */
export const CASHIER_UPDATES_PATH = 'cx-0b31ab4b8629543f9d5db084';

// 3002 is the customer website (durob-web). In production CORS_ORIGINS must list the website's domain too.
const DEV_ORIGINS = ['http://localhost:3000', 'http://localhost:3002', 'http://localhost:8081'];

/**
 * The cashier's Android app (durob-cashier/mobile): its screens are inside the app and only carry this address, which is
 * served nowhere else. Always allowed, whatever CORS_ORIGINS lists.
 */
const CASHIER_ANDROID_ORIGIN = 'https://cashier-app.durobalhijrah.tech';

export function configureApp(app: INestApplication) {
  const config = app.get(ConfigService);
  const configuredOrigins = config.get<string>('CORS_ORIGINS');

  // Rate limits, login locks and the audit log all read req.ip, which behind a proxy is the proxy unless this is set.
  (app as NestExpressApplication).set('trust proxy', Number(config.get('TRUST_PROXY_HOPS') ?? 0));

  app.use(helmet());

  app.enableCors({
    origin: [...(configuredOrigins ? configuredOrigins.split(',').map((origin) => origin.trim()) : DEV_ORIGINS), CASHIER_ANDROID_ORIGIN],
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    credentials: true,
  });

  // The status log names who changed a trip and from which screen; the code that writes it is far below the controllers.
  app.use(requestContextMiddleware);

  app.setGlobalPrefix('api/v1');

  // Files named by their content never change, so they may be cached; the list of the latest version never is.
  const cashierUpdates = join(__dirname, '..', 'public', 'cashier-updates');
  app.use(`/api/v1/${CASHIER_UPDATES_PATH}`, cashierInstaller(cashierUpdates));
  (app as NestExpressApplication).useStaticAssets(cashierUpdates, {
    prefix: `/api/v1/${CASHIER_UPDATES_PATH}/`,
    index: false,
    redirect: false,
    dotfiles: 'ignore',
    setHeaders: (res, file) => res.setHeader('Cache-Control', file.endsWith('manifest.json') ? 'no-store' : 'public, max-age=31536000, immutable'),
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
}
