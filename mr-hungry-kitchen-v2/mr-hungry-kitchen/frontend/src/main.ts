import { bootstrapApplication } from '@angular/platform-browser';
import { appConfig } from './app/app.config';
import { AppComponent } from './app/app';

const RAILWAY_URL = 'https://mr-hungry-kitchen-production.up.railway.app';
const isLocalHost = ['localhost', '127.0.0.1'].includes(window.location.hostname);

if (!isLocalHost) {
  const originalFetch = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof input === 'string' && input.startsWith('/api')) {
      input = `${RAILWAY_URL}${input}`;
    }
    return originalFetch(input, init);
  };
}

bootstrapApplication(AppComponent, appConfig)
  .catch((err) => console.error(err));