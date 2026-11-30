import { inject } from '@angular/core';
import { CanActivateFn, Router, Routes } from '@angular/router';
import { CustomerDashboardComponent } from './pages/customer-dashboard/customer-dashboard';
import { KitchenDashboardComponent } from './pages/kitchen-dashboard/kitchen-dashboard';
import { AdminDashboardComponent } from './pages/admin-dashboard/admin-dashboard';
import { AdminMenuManagementComponent } from './pages/admin-menu-management/admin-menu-management';
import { SystemAuditComponent } from './pages/system-audit/system-audit';

// FIXED PATH (Removed 'pages/' prefix):
import { AccountInformationComponent } from './pages/account-information/account-information';

const guestMenuOnlyGuard: CanActivateFn = (_route, state) => {
  if (sessionStorage.getItem('guestMode') !== 'true' || state.url === '/customer') {
    return true;
  }

  return inject(Router).parseUrl('/customer');
};

export const routes: Routes = [
  { path: 'customer', component: CustomerDashboardComponent },
  { path: 'cashier', component: KitchenDashboardComponent, canActivate: [guestMenuOnlyGuard] },
  { path: 'admin', component: AdminDashboardComponent, canActivate: [guestMenuOnlyGuard] },
  { path: 'admin-menu-management', component: AdminMenuManagementComponent, canActivate: [guestMenuOnlyGuard] },
  { path: 'system-audit', component: SystemAuditComponent, canActivate: [guestMenuOnlyGuard] },
  
  // Account Information Route
  { path: 'account-information', component: AccountInformationComponent, canActivate: [guestMenuOnlyGuard] },

  // Redirect unknown URLs to root
  { path: '**', redirectTo: '' }
];