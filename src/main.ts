import { DemoSeedService } from './modules/demo/demo-seed.service';
import { publicUploads } from './modules/uploads/public-uploads.middleware';
import { join } from 'path';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { RequestLoggingInterceptor } from './common/interceptors/request-logging.interceptor';
import { CacheControlInterceptor } from './common/interceptors/cache-control.interceptor';
import { corsOrigins } from './common/config/staging-mode';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const config = app.get(ConfigService);
  const isProduction = config.get<string>('NODE_ENV') === 'production';

  // Trust the first proxy hop (load balancer/reverse proxy) so req.ip reflects
  // the real client IP - required for accurate session IP-binding checks.
  app.getHttpAdapter().getInstance().set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          imgSrc: ["'self'", 'data:'],
          objectSrc: ["'none'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          frameAncestors: ["'none'"],
        },
      },
      crossOriginResourcePolicy: { policy: 'same-site' },
    }),
  );

  const allowedOrigins = corsOrigins({
    ALLOWED_ORIGINS: config.get<string>('ALLOWED_ORIGINS', ''),
    STAGING_MODE: config.get<string>('STAGING_MODE'),
  });

  app.enableCors({
    origin: (origin, callback) => {
      // Allow non-browser requests (no Origin header), e.g. server-to-server, curl.
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(new Error(`Origin ${origin} is not allowed by CORS`), false);
    },
    credentials: true,
    exposedHeaders: ['Retry-After', 'Retry-After-strict', 'Retry-After-upload'],
  });
  app.use('/uploads', publicUploads(join(config.get<string>('UPLOAD_STORAGE_ROOT') ?? process.cwd(), 'uploads')));

  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new RequestLoggingInterceptor(), new CacheControlInterceptor());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  if (!isProduction) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('EzyHotels API')
      .setDescription('Backend APIs for EzyHotels hotel booking platform')
      .setVersion('0.1.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('docs', app, document, {
      swaggerOptions: {
        persistAuthorization: true,
      },
    });
  }

  const port = Number(config.get<number>('PORT', 4000));
  await app.listen(port);
  // STAGING_MODE=true only: builds the demo accounts and hotels in the background.
  app.get(DemoSeedService).startAfterListen(port);
}

void bootstrap();
