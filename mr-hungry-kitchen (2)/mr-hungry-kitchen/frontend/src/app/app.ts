import { ChangeDetectorRef, Component, OnDestroy, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ReactiveFormsModule, FormBuilder, FormGroup, Validators } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { Router, RouterOutlet } from '@angular/router';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, ReactiveFormsModule, RouterOutlet],
  templateUrl: './app.html',
  styleUrl: './app.css'
})
export class AppComponent implements OnInit, OnDestroy {
  isLogin = true;
  isLoggedIn = false;
  isGuestMode = false;
  hasStarted = false;
  showLoginPassword = false;
  showRegisterPassword = false;
  errorMessage = '';
  isSubmitting = false;

  loginForm: FormGroup;
  registerForm: FormGroup;

  private apiUrl = '/api';
  private readonly idleTimeoutMs = 60 * 60 * 1000;
  private readonly activityWriteIntervalMs = 30 * 1000;
  private lastActivityAt = 0;
  private lastPersistedActivityAt = 0;
  private idleCheckInterval: number | null = null;
  private readonly activityListener = () => this.recordActivity();
  private readonly visibilityListener = () => {
    if (document.visibilityState === 'visible') this.checkIdleTimeout();
  };
  constructor(
    private fb: FormBuilder,
    private http: HttpClient,
    private router: Router,
    private cdr: ChangeDetectorRef
  ) {
    this.loginForm = this.fb.group({
      email: ['', [Validators.required, Validators.email]],
      password: ['', Validators.required]
    });

    this.registerForm = this.fb.group({
      email: ['', [Validators.required, Validators.email]],
      username: ['', Validators.required],
      contact: ['', Validators.required],
      password: ['', [Validators.required, Validators.minLength(6)]],
      role: ['customer', Validators.required]
    });
  }

  ngOnInit(): void {
    ['pointerdown', 'keydown', 'mousemove', 'touchstart', 'scroll'].forEach(eventName => {
      document.addEventListener(eventName, this.activityListener, { passive: true });
    });
    document.addEventListener('visibilitychange', this.visibilityListener);
    this.idleCheckInterval = window.setInterval(() => this.checkIdleTimeout(), 10000);

    const currentUrl = new URL(window.location.href);
    const paymentReturn = currentUrl.searchParams.get('payment_return');
    const orderCode = currentUrl.searchParams.get('order_code');
    const isPaymentReturn = ['success', 'cancelled'].includes(paymentReturn || '') &&
      /^ORD-[A-Z0-9]{6}$/.test(String(orderCode || '').toUpperCase());
    const savedUser = sessionStorage.getItem('user') ||
      (isPaymentReturn ? localStorage.getItem('user') : null);
    if (savedUser) {
      try {
        const user = JSON.parse(savedUser);
        const lastActivityAt = Number(user.lastActivityAt);
        if (!Number.isFinite(lastActivityAt) || lastActivityAt <= 0 ||
            Date.now() - lastActivityAt >= this.idleTimeoutMs) {
          sessionStorage.removeItem('user');
        } else {
          sessionStorage.setItem('user', savedUser);
          this.lastActivityAt = lastActivityAt;
          this.lastPersistedActivityAt = lastActivityAt;
          this.isLoggedIn = true;
          sessionStorage.removeItem('guestMode');
          this.redirectByRole(user.role);
        }
      } catch (error) {
        console.error('Could not restore the user session:', error);
        sessionStorage.removeItem('user');
      }
    } else if (sessionStorage.getItem('guestMode') === 'true') {
      this.isGuestMode = true;
      this.router.navigate(['/customer']);
    }
  }

  ngOnDestroy(): void {
    ['pointerdown', 'keydown', 'mousemove', 'touchstart', 'scroll'].forEach(eventName => {
      document.removeEventListener(eventName, this.activityListener);
    });
    document.removeEventListener('visibilitychange', this.visibilityListener);
    if (this.idleCheckInterval !== null) {
      window.clearInterval(this.idleCheckInterval);
    }
  }

  startApp(): void {
    this.hasStarted = true;
  }

  enterGuestMode(): void {
    sessionStorage.setItem('guestMode', 'true');
    this.isGuestMode = true;
    this.router.navigate(['/customer']);
  }

  switchTab(isLoginTab: boolean): void {
    this.isLogin = isLoginTab;
    this.errorMessage = '';
  }

  onLogin(): void {
    if (this.isSubmitting) return;
    if (this.loginForm.invalid) {
      this.errorMessage = 'Please enter a valid email and password.';
      this.cdr.markForCheck();
      return;
    }

    this.isSubmitting = true;
    this.errorMessage = '';
    this.http.post<any>(`${this.apiUrl}/login`, this.loginForm.value).subscribe({
      next: (res) => {
        const loggedInAt = Date.now();
        sessionStorage.setItem('user', JSON.stringify({
          ...res.user,
          sessionToken: res.sessionToken,
          lastActivityAt: loggedInAt
        }));
        this.lastActivityAt = loggedInAt;
        this.lastPersistedActivityAt = loggedInAt;
        sessionStorage.removeItem('guestMode');
        this.isGuestMode = false;
        this.isLoggedIn = true;
        this.isSubmitting = false;
        this.cdr.markForCheck();
        this.redirectByRole(res.user.role);
      },
      error: (err) => {
        this.errorMessage = err.error?.message || 'Login failed. Please check your credentials.';
        this.isSubmitting = false;
        this.cdr.markForCheck();
      }
    });
  }

  onRegister(): void {
    if (this.isSubmitting) return;
    if (this.registerForm.invalid) {
      this.errorMessage = 'Please complete all fields. Password must be at least 6 characters.';
      this.cdr.markForCheck();
      return;
    }

    this.errorMessage = '';
    this.isSubmitting = true;

    this.http.post<any>(`${this.apiUrl}/register`, this.registerForm.value).subscribe({
      next: () => {
        this.isSubmitting = false;
        this.cdr.markForCheck();
        alert('Registration successful! Please log in.');
        this.switchTab(true);
        this.registerForm.reset({ role: 'customer' });
      },
      error: (err) => {
        console.error('HTTP Registration Error:', err);
        this.errorMessage = err.error?.message || 'Registration failed.';
        this.isSubmitting = false;
        this.cdr.markForCheck();
      }
    });
  }

  redirectByRole(role: string): void {
    if (role === 'admin') {
      this.router.navigate(['/admin']);
    } else if (role === 'cashier') {
      this.router.navigate(['/cashier']);
    } else {
      const currentUrl = new URL(window.location.href);
      if (currentUrl.pathname.replace(/\/+$/, '') === '/customer') return;

      const paymentReturn = currentUrl.searchParams.get('payment_return');
      const orderCode = currentUrl.searchParams.get('order_code');
      if (['success', 'cancelled'].includes(paymentReturn || '') &&
          /^ORD-[A-Z0-9]{6}$/.test(String(orderCode || '').toUpperCase())) {
        this.router.navigate(['/customer'], {
          queryParams: { payment_return: paymentReturn, order_code: orderCode }
        });
        return;
      }

      this.router.navigate(['/customer']);
    }
  }

  logout(): void {
    sessionStorage.removeItem('user');
    localStorage.removeItem('user');
    localStorage.removeItem('token');
    localStorage.removeItem('authToken');
    sessionStorage.removeItem('guestMode');
    this.isLoggedIn = false;
    this.isGuestMode = false;
    this.hasStarted = true;
    this.lastActivityAt = 0;
    this.lastPersistedActivityAt = 0;
    this.cdr.markForCheck();
    this.router.navigate(['/']);
  }

  private recordActivity(): void {
    if (!this.isLoggedIn) return;

    const now = Date.now();
    if (now - this.lastActivityAt >= this.idleTimeoutMs) {
      this.logout();
      return;
    }
    this.lastActivityAt = now;
    if (now - this.lastPersistedActivityAt < this.activityWriteIntervalMs) return;

    try {
      const user = JSON.parse(sessionStorage.getItem('user') || 'null');
      if (!user) {
        this.logout();
        return;
      }
      sessionStorage.setItem('user', JSON.stringify({ ...user, lastActivityAt: now }));
      this.lastPersistedActivityAt = now;
    } catch (error) {
      console.error('Could not persist session activity:', error);
    }
  }

  private checkIdleTimeout(): void {
    if (this.isLoggedIn && Date.now() - this.lastActivityAt >= this.idleTimeoutMs) {
      this.logout();
    }
  }
}