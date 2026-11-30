import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';
import { vi } from 'vitest';
import { AppComponent } from './app';

describe('AppComponent', () => {
  let httpMock: HttpTestingController;

  beforeEach(async () => {
    localStorage.removeItem('user');
    sessionStorage.removeItem('user');
    sessionStorage.removeItem('guestMode');

    await TestBed.configureTestingModule({
      imports: [AppComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([])
      ],
    }).compileComponents();

    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpMock.verify();
    vi.restoreAllMocks();
    localStorage.removeItem('user');
    sessionStorage.removeItem('user');
    sessionStorage.removeItem('guestMode');
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    expect(app).toBeTruthy();
  });

  it('shows duplicate account feedback after a registration response', async () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    app.startApp();
    app.switchTab(false);
    app.registerForm.setValue({
      email: 'taken@example.com',
      username: 'taken-user',
      contact: '09123456789',
      password: 'password',
      role: 'customer'
    });
    fixture.detectChanges();

    app.onRegister();
    const request = httpMock.expectOne('/api/register');
    expect(app.isSubmitting).toBe(true);
    request.flush(
      { message: 'This email address is already registered. This username is already taken.' },
      { status: 409, statusText: 'Conflict' }
    );
    await fixture.whenStable();

    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('[role="alert"]')?.textContent)
      .toContain('This email address is already registered.');
    expect(app.isSubmitting).toBe(false);
  });

  it('logs in after one submit and updates the view when the response arrives', async () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    app.startApp();
    app.loginForm.setValue({ email: 'user@example.com', password: 'password' });
    fixture.detectChanges();

    app.onLogin();
    app.onLogin();

    const request = httpMock.expectOne('/api/login');
    expect(app.isSubmitting).toBe(true);
    request.flush({
      sessionToken: 'session-token',
      user: {
        id: 1,
        username: 'user',
        email: 'user@example.com',
        role: 'customer',
        status: 'ACTIVE'
      }
    });
    await fixture.whenStable();

    expect(app.isLoggedIn).toBe(true);
    expect(app.isSubmitting).toBe(false);
    expect(navigate).toHaveBeenCalledOnce();
    expect(JSON.parse(sessionStorage.getItem('user') || '{}').sessionToken).toBe('session-token');
  });

  it('preserves payment return details when routing a customer to the dashboard', () => {
    window.history.replaceState({}, '', '/?payment_return=success&order_code=ORD-ABC123');
    const fixture = TestBed.createComponent(AppComponent);
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);

    fixture.componentInstance.redirectByRole('customer');

    expect(navigate).toHaveBeenCalledWith(['/customer'], {
      queryParams: { payment_return: 'success', order_code: 'ORD-ABC123' }
    });
    fixture.destroy();
    window.history.replaceState({}, '', '/');
  });

  it('shows the welcome screen before opening account access', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.welcome-screen')).not.toBeNull();
    fixture.nativeElement.querySelector('.start-btn').click();
    fixture.detectChanges();

    expect(app.hasStarted).toBe(true);
    expect(fixture.nativeElement.querySelector('.main-container')).not.toBeNull();
  });

  it('clears a saved account after one hour without recorded activity', () => {
    vi.spyOn(Date, 'now').mockReturnValue(3_601_001);
    sessionStorage.setItem('user', JSON.stringify({
      id: 1,
      role: 'customer',
      lastActivityAt: 1_000
    }));

    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    fixture.detectChanges();

    expect(app.isLoggedIn).toBe(false);
    expect(sessionStorage.getItem('user')).toBeNull();
    expect(fixture.nativeElement.querySelector('.welcome-screen')).not.toBeNull();
  });

  it('shows the welcome screen instead of restoring an account from persistent storage', () => {
    localStorage.setItem('user', JSON.stringify({
      id: 1,
      role: 'customer',
      lastActivityAt: Date.now()
    }));

    const fixture = TestBed.createComponent(AppComponent);
    fixture.detectChanges();

    expect(fixture.componentInstance.isLoggedIn).toBe(false);
    expect(fixture.nativeElement.querySelector('.welcome-screen')).not.toBeNull();
  });

  it('restores a persisted account for a valid hosted payment return', () => {
    window.history.replaceState({}, '', '/?payment_return=success&order_code=ORD-ABC123');
    localStorage.setItem('user', JSON.stringify({
      id: 1,
      role: 'customer',
      lastActivityAt: Date.now()
    }));
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);

    const fixture = TestBed.createComponent(AppComponent);
    fixture.detectChanges();

    expect(fixture.componentInstance.isLoggedIn).toBe(true);
    expect(sessionStorage.getItem('user')).not.toBeNull();
    fixture.destroy();
    window.history.replaceState({}, '', '/');
  });

  it('restores the same-tab account session after refresh', () => {
    sessionStorage.setItem('user', JSON.stringify({
      id: 1,
      role: 'customer',
      lastActivityAt: Date.now()
    }));
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);

    const fixture = TestBed.createComponent(AppComponent);
    fixture.detectChanges();

    expect(fixture.componentInstance.isLoggedIn).toBe(true);
    expect(sessionStorage.getItem('user')).not.toBeNull();
  });
});