import { ApplicationConfig } from '@angular/core';
import { provideRouter } from '@angular/router';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { routes } from './app.routes';

const RAILWAY_URL = 'https://mr-hungry-kitchen-production.up.railway.app';
const isLocalHost = ['localhost', '127.0.0.1'].includes(window.location.hostname);

export const appConfig: ApplicationConfig = {
  providers: [
    provideRouter(routes),
    provideHttpClient(
      withInterceptors([
        (req, next) => {
          if (!isLocalHost && req.url.startsWith('/api')) {
            req = req.clone({ url: `${RAILWAY_URL}${req.url}` });
          }
          return next(req);
        }
      ])
    )
  ]
};