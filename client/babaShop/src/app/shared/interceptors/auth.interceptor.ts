import { Injectable } from '@angular/core';
import {
  HttpRequest,
  HttpHandler,
  HttpEvent,
  HttpInterceptor,
  HttpErrorResponse,
  HttpResponse,
} from '@angular/common/http';
import { Observable, throwError } from 'rxjs';
import { AuthService } from '../services/auth.service';
import { catchError, finalize, tap } from 'rxjs/operators';
import { Router } from '@angular/router';
import { MatSnackBar } from '@angular/material/snack-bar';

@Injectable()
export class AuthInterceptor implements HttpInterceptor {
  private lastShopWarningAt = 0;
  private lastErrorToastAt = 0;
  private lastErrorToastMessage = '';
  private inFlightSignatures = new Set<string>();
  private pendingPostKeys = new Map<string, { key: string; expiresAt: number }>();
  private readonly pendingKeysStorageKey = 'babashop_pending_idempotency_keys';
  private readonly idempotencyTtlMs = 10 * 60 * 1000;
  private readonly mutatingMethods = ['POST', 'PUT', 'PATCH', 'DELETE'];
  private readonly shopScopedPrefixes = [
    '/api/distributor',
    '/api/distributor-ledger',
    '/api/products',
    '/api/product-models',
    '/api/product-variations',
    '/api/stocks',
    '/api/purchases',
    '/api/purchase',
    '/api/sales',
    '/api/customer',
    '/api/order',
    '/api/orders',
  ];

  private readonly readOnlyMethods = ['GET', 'HEAD', 'OPTIONS'];

  constructor(
    private authService: AuthService,
    private router: Router,
    private snackBar: MatSnackBar,
  ) {}

  private requiresShopContext(url: string): boolean {
    return this.shopScopedPrefixes.some((prefix) => url.includes(prefix));
  }

  private showShopRequiredWarning(): void {
    const now = Date.now();
    if (now - this.lastShopWarningAt < 1500) {
      return;
    }

    this.lastShopWarningAt = now;
    this.snackBar.open('Global mode is read-only. Please select a shop to make changes.', 'Close', {
      duration: 3000,
    });
  }

  private showFriendlyError(message: string): void {
    const now = Date.now();
    const normalized = `${message || ''}`.trim();
    if (!normalized) {
      return;
    }
    if (this.lastErrorToastMessage === normalized && now - this.lastErrorToastAt < 1500) {
      return;
    }

    this.lastErrorToastMessage = normalized;
    this.lastErrorToastAt = now;
    this.snackBar.open(normalized, 'Close', { duration: 3200 });
  }

  private extractFriendlyMessage(err: HttpErrorResponse): string {
    const backendMessage =
      err?.error?.message ||
      err?.error?.error ||
      (typeof err?.error === 'string' ? err.error : '') ||
      '';

    if (backendMessage) {
      if (backendMessage.includes('Please select a shop first')) {
        return 'Global mode is read-only. Please select a shop to continue.';
      }
      if (backendMessage.includes('read-only')) {
        return backendMessage;
      }
      if (backendMessage.includes('phone') || backendMessage.includes('Phone')) {
        return 'Invalid phone number. Use 10 digit number.';
      }
      return backendMessage;
    }

    const errors = err?.error?.errors;
    if (Array.isArray(errors) && errors.length > 0) {
      const firstError = errors[0];
      if (firstError?.msg) return firstError.msg;
      if (firstError?.path === 'customerPhone') return 'Invalid phone number. Use 10 digit number.';
    }

    if (err.status === 0 || err.status === 408 || err.status === 504) {
      return 'Network delay ya connection drop hua hai. Dubara Save karne par duplicate entry nahi banegi.';
    }
    if (err.status === 400) {
      return 'Request valid nahi thi. Please entered data check karke dobara try karo.';
    }
    if (err.status === 401) {
      return 'Session expire ho gaya. Please login again.';
    }
    if (err.status === 403) {
      return 'Aapko is action ki permission nahi hai.';
    }
    if (err.status === 404) {
      return 'Requested record nahi mila.';
    }
    if (err.status === 409) {
      return 'Same data already exists. Duplicate entry allowed nahi hai.';
    }
    if (err.status === 429) {
      return 'Bahut zyada requests ho gayi. Thodi der baad try karo.';
    }
    if (err.status >= 500) {
      return 'Server side problem aayi hai. Please thodi der baad dobara try karo.';
    }

    return 'Something went wrong. Please try again.';
  }

  private stableSerialize(value: any, seen = new WeakSet()): string {
    if (value === null || value === undefined) {
      return String(value);
    }
    if (value instanceof Date) {
      return `Date:${value.toISOString()}`;
    }
    if (typeof FormData !== 'undefined' && value instanceof FormData) {
      return `FormData:${Date.now()}`;
    }
    if (typeof value !== 'object') {
      return JSON.stringify(value);
    }
    if (seen.has(value)) {
      return '"[Circular]"';
    }
    seen.add(value);
    if (Array.isArray(value)) {
      return `[${value.map((item) => this.stableSerialize(item, seen)).join(',')}]`;
    }
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${this.stableSerialize(value[k], seen)}`).join(',')}}`;
  }

  private generateUuid(): string {
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
      }
    } catch (_) {}
    return `idem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }

  private syncPendingKeysToStorage(): void {
    try {
      const now = Date.now();
      const valid: Record<string, { key: string; expiresAt: number }> = {};
      this.pendingPostKeys.forEach((val, sig) => {
        if (val && val.expiresAt > now) {
          valid[sig] = val;
        }
      });
      sessionStorage.setItem(this.pendingKeysStorageKey, JSON.stringify(valid));
    } catch (_) {}
  }

  private loadPendingKeysFromStorage(): void {
    try {
      if (this.pendingPostKeys.size > 0) return;
      const raw = sessionStorage.getItem(this.pendingKeysStorageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const now = Date.now();
      Object.keys(parsed || {}).forEach((sig) => {
        const entry = parsed[sig];
        if (entry?.key && entry?.expiresAt > now) {
          this.pendingPostKeys.set(sig, entry);
        }
      });
    } catch (_) {}
  }

  private getOrCreatePostIdempotencyKey(signature: string): string {
    this.loadPendingKeysFromStorage();
    const now = Date.now();
    const existing = this.pendingPostKeys.get(signature);
    if (existing && existing.expiresAt > now) {
      return existing.key;
    }
    const key = this.generateUuid();
    this.pendingPostKeys.set(signature, { key, expiresAt: now + this.idempotencyTtlMs });
    this.syncPendingKeysToStorage();
    return key;
  }

  private clearPendingPostKey(signature: string): void {
    if (this.pendingPostKeys.delete(signature)) {
      this.syncPendingKeysToStorage();
    }
  }

  intercept(
    request: HttpRequest<unknown>,
    next: HttpHandler
  ): Observable<HttpEvent<unknown>> {

    const authToken = this.authService.getToken();
    const resolvedShopId = this.authService.getShopId();
    const userRole = this.authService.getUserRole();

    let headers: any = {};

    if (authToken) {
      headers['Authorization'] = `Bearer ${authToken}`;
    }

    const activeShopId = resolvedShopId;
    const isShopAdminListCall = request.url.includes('/api/shops/admin/all');
    const isShopRequiredRequest = this.requiresShopContext(request.url);
    const isSuperAdminWithoutShop = userRole === 'SUPER_ADMIN' && !activeShopId;
    const method = (request.method || '').toUpperCase();
    const isReadOnlyRequest = this.readOnlyMethods.includes(method);
    const isAuthCall = request.url.includes('/api/auth/') || request.url.includes('/api/users/login');

    if (isSuperAdminWithoutShop && isShopRequiredRequest && !isShopAdminListCall && !isReadOnlyRequest) {
      this.showShopRequiredWarning();
      if (this.router.url !== '/dashboard') {
        this.router.navigate(['/dashboard']);
      }

      return throwError(
        () =>
          new HttpErrorResponse({
            status: 400,
            statusText: 'Shop Required',
              url: request.url,
              error: {
                success: false,
                message: 'Global mode is read-only. Please select a shop to continue.',
              },
            }),
      );
    }

    if (activeShopId && !isShopAdminListCall) {
      headers['x-shop-id'] = activeShopId;
    }

    let requestSignature = '';
    if (this.mutatingMethods.includes(method) && !isAuthCall) {
      requestSignature = `${method}|${request.urlWithParams}|${activeShopId || 'global'}|${this.stableSerialize(request.body)}`;

      if (this.inFlightSignatures.has(requestSignature)) {
        const msg = 'Entry abhi process ho rahi hai, please dobara click na karein.';
        this.showFriendlyError(msg);
        return throwError(
          () =>
            new HttpErrorResponse({
              status: 429,
              statusText: 'Duplicate In-Flight',
              url: request.url,
              error: {
                success: false,
                message: msg,
              },
            }),
        );
      }

      this.inFlightSignatures.add(requestSignature);

      if (method === 'POST' && !request.headers.has('X-Idempotency-Key')) {
        headers['X-Idempotency-Key'] = this.getOrCreatePostIdempotencyKey(requestSignature);
      }
    }

    const modifiedRequest = request.clone({
      setHeaders: headers,
    });

    return next.handle(modifiedRequest).pipe(
      tap((event: HttpEvent<unknown>) => {
        if (event instanceof HttpResponse && event.status >= 200 && event.status < 300) {
          if (method === 'POST' && requestSignature) {
            this.clearPendingPostKey(requestSignature);
          }
        }
      }),
      catchError((err: HttpErrorResponse) => {
        const isLoginCall = request.url.includes('/api/auth/login');

        if (method === 'POST' && requestSignature) {
          const isRetryableNetworkFailure =
            err.status === 0 ||
            err.status === 408 ||
            err.status === 502 ||
            err.status === 503 ||
            err.status === 504 ||
            err?.error?.retrySameKey === true;

          if (isRetryableNetworkFailure) {
            const existing = this.pendingPostKeys.get(requestSignature);
            if (existing) {
              existing.expiresAt = Date.now() + this.idempotencyTtlMs;
              this.syncPendingKeysToStorage();
            }
          } else {
            this.clearPendingPostKey(requestSignature);
          }
        }

        if (err.status === 401 && !isLoginCall) {
          this.showFriendlyError(this.extractFriendlyMessage(err));
          if (authToken) {
            this.authService.removeToken();
            this.authService.removeUser();
          }
          if (this.router.url !== '/login') {
            this.router.navigateByUrl('/login');
          }
          return throwError(() => err);
        }

        if (!isLoginCall) {
          this.showFriendlyError(this.extractFriendlyMessage(err));
        }
        return throwError(() => err);
      }),
      finalize(() => {
        if (requestSignature) {
          this.inFlightSignatures.delete(requestSignature);
        }
      }),
    );
  }
}
