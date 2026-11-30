import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpClient, provideHttpClient } from '@angular/common/http';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { CustomerDashboardComponent } from './customer-dashboard';

describe('CustomerDashboardComponent', () => {
  let component: CustomerDashboardComponent;
  let fixture: ComponentFixture<CustomerDashboardComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [CustomerDashboardComponent],
      providers: [provideHttpClient(), provideRouter([])]
    })
    .compileComponents();
    
    fixture = TestBed.createComponent(CustomerDashboardComponent);
    component = fixture.componentInstance;
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('calculates the customer-facing store occupancy from table statuses', () => {
    component.tablesList = Array.from({ length: component.TOTAL_TABLES }, (_, index) => ({
      tableNumber: index + 1,
      occupied: index < 3
    }));

    expect(component.occupiedTablesCount).toBe(3);
    expect(component.storeOccupancy).toBe(15);
  });

  it('updates customer occupancy from active orders in the shared backend', () => {
    const getOrders = vi.spyOn(TestBed.inject(HttpClient), 'get').mockReturnValue(of([
      { table_number: 3, status: 'READY' },
      { table_number: 8, status: 'SERVED' },
      { table_number: 9, status: 'UNCONFIRMED' },
      { table_number: 10, status: 'COMPLETED' }
    ]));

    component.refreshStoreOccupancy();

    expect(getOrders).toHaveBeenCalledWith('/api/orders');
    expect(component.occupiedTablesCount).toBe(2);
    expect(component.storeOccupancy).toBe(10);
    expect(component.tablesList.find(table => table.tableNumber === 3)?.occupied).toBe(true);
    expect(component.tablesList.find(table => table.tableNumber === 10)?.occupied).toBe(false);
    expect(component.storeOccupancyError).toBe('');
  });

  it('asks before proceeding with cashless payment for an occupied table', async () => {
    const createOrder = vi.spyOn(TestBed.inject(HttpClient), 'post');
    component.orderItems = [{ item: { id: 12, name: 'Chicken Wings', price: 99 }, quantity: 1 }];
    component.tableNumber = 3;
    component.tablesList[2].occupied = true;
    component.showPaymentModal = true;

    await component.selectPaymentAndGenerateQR('CASHLESS');

    expect(component.showOccupiedTableConfirmation).toBe(true);
    expect(component.pendingOccupiedTablePaymentMethod).toBe('CASHLESS');
    expect(component.pendingOccupiedTableNumber).toBe(3);
    expect(component.showPaymentModal).toBe(true);
    expect(component.isSubmittingOrder).toBe(false);
    expect(createOrder).not.toHaveBeenCalled();
  });

  it('continues the selected payment only after occupied-table confirmation', async () => {
    const continuePayment = vi.spyOn(component, 'selectPaymentAndGenerateQR').mockResolvedValue();
    component.showOccupiedTableConfirmation = true;
    component.pendingOccupiedTablePaymentMethod = 'CASHLESS';
    component.pendingOccupiedTableNumber = 3;

    await component.confirmOccupiedTable();

    expect(continuePayment).toHaveBeenCalledWith('CASHLESS', 3);
    expect(component.showOccupiedTableConfirmation).toBe(false);
    expect(component.pendingOccupiedTablePaymentMethod).toBeNull();
    expect(component.pendingOccupiedTableNumber).toBeNull();
  });

  it('opens the paid order QR immediately when returning from hosted payment', () => {
    const orderCode = 'ORD-ABC123';
    const order = {
      id: 42,
      orderCode,
      tableNumber: 3,
      paymentMethod: 'CASHLESS',
      totalAmount: 120,
      status: 'PENDING SCAN',
      paymentStatus: 'PAID',
      paymentProvider: 'INVOICE',
      createdAt: new Date(Date.now() - 1000).toISOString(),
      expiresAt: Date.now() + 1000,
      qrCodeDataUrl: 'data:image/png;base64,qr',
      items: []
    };
    component.savedOrders = [order];
    component.qrNow = Date.now();
    window.history.replaceState({}, '', `/customer?payment_return=success&order_code=${orderCode}`);

    component['handleHostedPaymentReturn']();

    expect(component.showMyOrdersModal).toBe(false);
    expect(component.showQrModal).toBe(true);
    expect(component.generatedOrderCode).toBe(orderCode);
    expect(component.qrCodeDataUrl).toBe(order.qrCodeDataUrl);
    localStorage.removeItem('mr_hungry_customer_orders_guest');
    window.history.replaceState({}, '', '/');
  });

  it('refreshes the saved customer session timestamp before hosted payment', () => {
    const previousActivityAt = Date.now() - 3_600_000;
    sessionStorage.setItem('user', JSON.stringify({
      sessionToken: 'test-session',
      lastActivityAt: previousActivityAt
    }));

    component['refreshCustomerSessionActivity']();

    const savedUser = JSON.parse(sessionStorage.getItem('user') || '{}');
    expect(savedUser.lastActivityAt).toBeGreaterThan(previousActivityAt);
    expect(savedUser.sessionToken).toBe('test-session');
    sessionStorage.removeItem('user');
  });

  it('does not reopen a dismissed QR from a background payment refresh in View Orders', async () => {
    sessionStorage.setItem('user', JSON.stringify({ sessionToken: 'test-session' }));
    const order = {
      id: 43,
      orderCode: 'ORD-NEW123',
      tableNumber: 4,
      paymentMethod: 'CASHLESS',
      totalAmount: 120,
      status: 'PAYMENT PENDING',
      paymentStatus: 'PENDING',
      paymentProvider: 'INVOICE',
      createdAt: new Date().toISOString(),
      qrCodeDataUrl: 'data:image/png;base64,qr',
      items: []
    };
    component.savedOrders = [order];
    component.generatedOrderCode = order.orderCode;
    component.showQrModal = true;
    component.closeQrModal();
    vi.spyOn(component as any, 'restoreCustomerOrdersHistory').mockImplementation(() => undefined);
    vi.spyOn(component, 'refreshMyOrdersStatus').mockResolvedValue();
    vi.spyOn(component as any, 'refreshPendingHostedPayments').mockImplementation(() => undefined);
    vi.spyOn(TestBed.inject(HttpClient), 'get').mockReturnValue(of({
      paid: true,
      status: 'PAID'
    }));

    component.openMyOrdersModal();
    await component.refreshHostedPaymentStatus(order, false);

    expect(component.showMyOrdersModal).toBe(true);
    expect(component.showQrModal).toBe(false);
    sessionStorage.removeItem('user');
  });

  it('does not offer a QR for a cancelled order', () => {
    const order = {
      orderCode: 'ORD-ABC123',
      tableNumber: 3,
      paymentMethod: 'CASHLESS',
      totalAmount: 120,
      status: 'CANCELLED',
      paymentStatus: 'PAID',
      createdAt: new Date().toISOString(),
      qrCodeDataUrl: 'data:image/png;base64,qr',
      items: []
    };

    expect(component.isQrAvailable(order)).toBe(false);
    expect(component.isOrderCancelled(order)).toBe(true);
  });

  it('increments an existing cart item instead of adding a duplicate', () => {
    const item = { id: 12, name: 'Chicken Wings', price: 150 };

    component.addToCart(item);
    component.addToCart({ ...item });

    expect(component.cart).toHaveLength(1);
    expect(component.cart[0].quantity).toBe(2);
  });

  it('keeps a redeemed reward separate from the paid version of the same menu item', () => {
    component.isGuestMode = false;
    component.addToOrder({ id: 12, name: 'Chicken Wings', price: 150 });
    component.addToOrder({
      id: 12,
      name: 'Chicken Wings',
      price: 0,
      pointsCost: 5,
      isReward: true,
      status: 'AVAILABLE'
    });

    expect(component.orderItems).toHaveLength(2);
    expect(component.orderItems[1].item.isReward).toBe(true);
    expect(component.orderItems[1].item.price).toBe(0);
    expect(component.cartTotal).toBe(150);
    localStorage.removeItem('mr_hungry_customer_cart_guest');
  });

  it('keeps guests on the menu and requires an account to start an order', () => {
    component.isGuestMode = true;
    const returnToLogin = vi.spyOn(component, 'returnToLogin');
    const item = { id: 12, name: 'Chicken Wings', price: 150 };

    component.switchView('cart');
    component.addToCart(item);
    component.addToOrder(item);

    expect(component.activeView).toBe('menu');
    expect(component.cart).toHaveLength(0);
    expect(component.orderItems).toHaveLength(0);
    expect(returnToLogin).toHaveBeenCalledTimes(2);
  });

  it('preserves a new checkout selection when an older matching order is confirmed', async () => {
    const item = { id: 12, name: 'Chicken Wings', price: 150 };
    sessionStorage.setItem('user', JSON.stringify({ sessionToken: 'test-session' }));
    component.orderItems = [{ item, quantity: 1 }];
    component.savedOrders = [{
      id: 3,
      orderCode: 'ORD-OLD123',
      tableNumber: 1,
      paymentMethod: 'CASH',
      totalAmount: 150,
      status: 'PENDING SCAN',
      createdAt: new Date().toISOString(),
      qrCodeDataUrl: '',
      items: [{ ...item, quantity: 1 }]
    }];
    localStorage.removeItem('mr_hungry_customer_orders_guest');
    localStorage.removeItem('mr_hungry_customer_cart_guest');
    vi.spyOn(TestBed.inject(HttpClient), 'get').mockReturnValue(of([
      { order_code: 'ORD-OLD123', status: 'PREPARING' }
    ]));

    await component.refreshMyOrdersStatus();

    expect(component.orderItems).toEqual([{ item, quantity: 1 }]);
    localStorage.removeItem('mr_hungry_customer_orders_guest');
    localStorage.removeItem('mr_hungry_customer_cart_guest');
    sessionStorage.removeItem('user');
  });

  it('loads account orders from the backend even when browser history is empty', async () => {
    sessionStorage.setItem('user', JSON.stringify({ sessionToken: 'account-session' }));
    const getOrders = vi.spyOn(TestBed.inject(HttpClient), 'get').mockReturnValue(of([{
      id: 17,
      orderCode: 'ORD-ABC123',
      tableNumber: 4,
      paymentMethod: 'CASH',
      totalAmount: 120,
      status: 'UNCONFIRMED',
      createdAt: new Date().toISOString(),
      items: [{ id: 2, name: 'Manok', price: 120, quantity: 1 }]
    }]));

    await component.refreshMyOrdersStatus();

    expect(getOrders).toHaveBeenCalledWith('/api/customer/orders', {
      headers: { Authorization: 'Bearer account-session' }
    });
    expect(component.savedOrders).toHaveLength(1);
    expect(component.savedOrders[0].orderCode).toBe('ORD-ABC123');
    expect(component.savedOrders[0].status).toBe('PENDING SCAN');
    sessionStorage.removeItem('user');
    localStorage.removeItem('mr_hungry_customer_orders_guest');
  });

  it('filters menu items by search term and selected category', () => {
    component.menuItems = [
      { id: 1, name: 'Iced Tea', category: 'DRINKS' },
      { id: 2, name: 'Chicken Wings', category: 'CHICKEN WINGS' }
    ];
    component.menuSearchTerm = 'iced';

    expect(component.filteredMenuItems.map(item => item.name)).toEqual(['Iced Tea']);

    component.menuSearchTerm = '';
    component.selectCategory('CHICKEN WINGS');
    expect(component.filteredMenuItems.map(item => item.name)).toEqual(['Chicken Wings']);
  });

  it('estimates percentage points to two decimals from qualifying spend', () => {
    component.loyaltySettings = { earnPercentage: 10, applyToAllItems: true, milestoneGoals: [5, 10] };
    component.orderItems = [
      { item: { id: 1, price: 99.99, isPointsEligible: false }, quantity: 1 },
      { item: { id: 2, price: 20, isReward: true, pointsCost: 5 }, quantity: 1 }
    ];

    expect(component.estimatedPointsToEarn).toBe(10);
    expect(component.estimatePointsForItem({ price: 99.99 })).toBe(10);
  });

  it('credits fractional points for an eligible item priced below one hundred', () => {
    component.loyaltySettings = { earnPercentage: 1, applyToAllItems: true, milestoneGoals: [5, 10] };
    component.orderItems = [{ item: { id: 1, price: 99 }, quantity: 1 }];

    expect(component.estimatedPointsToEarn).toBe(0.99);
    expect(component.estimatePointsForItem(component.orderItems[0].item)).toBe(0.99);
  });

  it('uses admin-configured decimal milestones in customer progress', () => {
    expect(component.applyLoyaltySettings({
      earnPercentage: 10,
      applyToAllItems: true,
      milestoneGoals: [3.5, 11.25]
    })).toBe(true);
    component.loyaltyPoints = 1.75;

    expect(component.loyaltyMilestonesLoaded).toBe(true);
    expect(component.rewardMilestones).toEqual([3.5, 11.25]);
    expect(component.getMilestoneStampCount(3.5)).toBe(4);
    expect(component.isMilestoneStampFilled(3.5, 2)).toBe(true);
    expect(component.isMilestoneStampFilled(3.5, 3)).toBe(false);
  });

  it('does not present default milestones when the server omits configured goals', () => {
    expect(component.applyLoyaltySettings({
      earnPercentage: 1,
      applyToAllItems: true
    })).toBe(false);

    expect(component.loyaltyMilestonesLoaded).toBe(false);
    expect(component.rewardMilestones).toEqual([]);
  });

  it('uses item eligibility when the admin disables all-item earning', () => {
    component.loyaltySettings = { earnPercentage: 10, applyToAllItems: false, milestoneGoals: [5, 10] };
    component.orderItems = [
      { item: { id: 1, price: 100, isPointsEligible: false }, quantity: 1 },
      { item: { id: 2, price: 50, isPointsEligible: true }, quantity: 2 }
    ];

    expect(component.isItemEligibleForPoints(component.orderItems[0].item)).toBe(false);
    expect(component.estimatedPointsToEarn).toBe(10);
  });

  it('does not present a failed balance request as a zero-point balance', async () => {
    component.isGuestMode = false;
    component['getCustomerSessionToken'] = () => 'test-session';
    vi.spyOn(TestBed.inject(HttpClient), 'get').mockReturnValue(
      throwError(() => new Error('Loyalty API unavailable'))
    );

    await component.loadLoyaltyBalance();

    expect(component.loyaltyBalanceLoaded).toBe(false);
    expect(component.rewardError).toContain('Could not load your points');
  });

  it('explains when the running backend does not expose the rewards API', async () => {
    component.isGuestMode = false;
    component['getCustomerSessionToken'] = () => 'test-session';
    vi.spyOn(TestBed.inject(HttpClient), 'get').mockReturnValue(
      throwError(() => ({ status: 404, error: '<!doctype html>' }))
    );

    await component.loadLoyaltyBalance();

    expect(component.loyaltyBalanceLoaded).toBe(false);
    expect(component.rewardError).toContain('rewards API is missing');
  });
});