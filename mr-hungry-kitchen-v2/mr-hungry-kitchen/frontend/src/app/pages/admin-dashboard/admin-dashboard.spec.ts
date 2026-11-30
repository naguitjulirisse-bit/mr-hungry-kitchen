import { ComponentFixture, TestBed } from '@angular/core/testing';
import { AdminDashboardComponent } from './admin-dashboard';
import { provideRouter } from '@angular/router';

describe('AdminDashboardComponent', () => {
  let component: AdminDashboardComponent;
  let fixture: ComponentFixture<AdminDashboardComponent>;
  let originalSalesHistory: string | null;
  let originalUser: string | null;

  beforeEach(async () => {
    originalSalesHistory = localStorage.getItem('mr_hungry_admin_sales_history_v1');
    originalUser = sessionStorage.getItem('user');
    localStorage.removeItem('mr_hungry_admin_sales_history_v1');
    sessionStorage.removeItem('user');

    await TestBed.configureTestingModule({
      imports: [AdminDashboardComponent],
      // Provide a mock router environment so the test doesn't crash on injected Router
      providers: [provideRouter([])] 
    }).compileComponents();

    fixture = TestBed.createComponent(AdminDashboardComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  afterEach(() => {
    fixture.destroy();
    if (originalSalesHistory === null) {
      localStorage.removeItem('mr_hungry_admin_sales_history_v1');
    } else {
      localStorage.setItem('mr_hungry_admin_sales_history_v1', originalSalesHistory);
    }
    if (originalUser === null) {
      sessionStorage.removeItem('user');
    } else {
      sessionStorage.setItem('user', originalUser);
    }
    vi.restoreAllMocks();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('resets one table and removes its active orders using the admin session', async () => {
    sessionStorage.setItem('user', JSON.stringify({ sessionToken: 'a'.repeat(64) }));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ message: 'Table 2 occupancy reset.', cancelledCount: 1 }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    ));
    component['hasLoadedGlobalDashboardState'] = true;
    component['liveOccupancyOrders'] = [
      { id: 11, tableNumber: 2, status: 'PREPARING', items: [] },
      { id: 12, tableNumber: 3, status: 'SERVED', items: [] }
    ];
    component.ordersList = [...component['liveOccupancyOrders']];

    await component.resetTableOccupancy(2);

    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/admin/tables/2/reset',
      expect.objectContaining({
        method: 'DELETE',
        headers: { Authorization: `Bearer ${'a'.repeat(64)}` }
      })
    );
    expect(component.ordersList.map(order => order.id)).toEqual([12]);
    expect(component['liveOccupancyOrders'].map(order => order.id)).toEqual([12]);
    expect(component.isTableOccupied(2)).toBe(false);
    expect(component.isTableOccupied(3)).toBe(true);
  });

  it('archives the active totals in the backend before resetting progress', async () => {
    sessionStorage.setItem('user', JSON.stringify({ sessionToken: 'a'.repeat(64) }));
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ message: 'Sales history saved.', savedCount: 1 }),
      { status: 201, headers: { 'Content-Type': 'application/json' } }
    ));
    const startedAt = Date.UTC(2026, 10, 27, 8, 0, 0);
    component.lastResetTimestamp = startedAt;
    component.ordersList = [{
      id: 11,
      tableNumber: 2,
      status: 'PREPARING',
      items: [],
      totalAmount: 12
    }];
    component.completedServedCount = 1;
    component.dailySalesRecords = [{
      orderId: 10,
      tableNumber: 1,
      completedAt: new Date(startedAt + 1000).toISOString(),
      itemsSold: 2,
      income: 24,
      items: [{ name: 'MANOK', quantity: 2, price: 12, subtotal: 24 }]
    }];

    await component.confirmResetTodayProgress();

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/admin/sales-history');
    expect(fetchSpy.mock.calls[0][1]?.method).toBe('POST');
    const body = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    expect(body.periods).toHaveLength(1);
    expect(body.periods[0].startedAt).toBe(startedAt);
    expect(body.periods[0].totalOrders).toBe(2);
    expect(body.periods[0].totalItemsSold).toBe(2);
    expect(body.periods[0].incomeReceived).toBe(24);
    expect(body.periods[0].items).toEqual([{ name: 'MANOK', quantity: 2, income: 24 }]);
    expect(body.periods[0].endedAt).toBeGreaterThan(startedAt);
    expect(body.resetTimestamp).toBe(body.periods[0].endedAt);
    expect(component.salesHistory).toHaveLength(1);
    expect(component.totalItemsSold).toBe(0);
    expect(component.totalIncomeReceived).toBe(0);
    expect(localStorage.getItem('mr_hungry_admin_sales_history_v1')).toBeNull();
  });

  it('does not reset progress when the backend cannot archive the period', async () => {
    sessionStorage.setItem('user', JSON.stringify({ sessionToken: 'a'.repeat(64) }));
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ message: 'Sales history storage is unavailable.' }),
      { status: 503, headers: { 'Content-Type': 'application/json' } }
    ));
    const startedAt = Date.UTC(2026, 10, 27, 8, 0, 0);
    component.lastResetTimestamp = startedAt;
    component.dailySalesRecords = [{
      orderId: 10,
      tableNumber: 1,
      completedAt: new Date(startedAt + 1000).toISOString(),
      itemsSold: 2,
      income: 24,
      items: [{ name: 'MANOK', quantity: 2, price: 12, subtotal: 24 }]
    }];

    await component.confirmResetTodayProgress();

    expect(component.lastResetTimestamp).toBe(startedAt);
    expect(component.totalItemsSold).toBe(2);
    expect(component.totalIncomeReceived).toBe(24);
    expect(component.salesHistoryError).toBe('Sales history storage is unavailable.');
  });

  it('migrates existing browser sales history into the backend', async () => {
    sessionStorage.setItem('user', JSON.stringify({ sessionToken: 'a'.repeat(64) }));
    const legacyPeriod = {
      id: '100-200',
      startedAt: 100,
      endedAt: 200,
      totalOrders: 1,
      totalItemsSold: 2,
      incomeReceived: 24,
      items: [{ name: 'MANOK', quantity: 2, income: 24 }]
    };
    localStorage.setItem('mr_hungry_admin_sales_history_v1', JSON.stringify([legacyPeriod]));
    let remoteHistory: typeof legacyPeriod[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/api/admin/sales-history' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        remoteHistory = body.periods;
        return new Response(JSON.stringify({ message: 'Sales history saved.', savedCount: 1 }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ history: remoteHistory }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });

    await component.openSalesHistoryModal();

    expect(fetchSpy.mock.calls.map((call) => call[1]?.method || 'GET')).toEqual(['GET', 'POST', 'GET']);
    expect(component.salesHistory).toEqual([legacyPeriod]);
    expect(localStorage.getItem('mr_hungry_admin_sales_history_v1')).toBeNull();
  });

  it('presents the latest archived period first', () => {
    component.salesHistory = [
      { id: 'later', startedAt: 200, endedAt: 300, totalOrders: 0, totalItemsSold: 0, incomeReceived: 0, items: [] },
      { id: 'earlier', startedAt: 100, endedAt: 200, totalOrders: 0, totalItemsSold: 0, incomeReceived: 0, items: [] }
    ];

    expect(component.latestFirstSalesHistory.map(period => period.id)).toEqual(['later', 'earlier']);
  });

  it('loads READY and completed orders and uses the shared reset timestamp', async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
    if ((component as any).refreshTimer) {
      clearInterval((component as any).refreshTimer);
      (component as any).refreshTimer = null;
    }
    vi.spyOn(component as any, 'ensureMenuDataLoaded').mockResolvedValue(undefined);
    component.lastResetTimestamp = 0;
    component.dailySalesRecords = [];

    const resetTimestamp = Date.UTC(2026, 10, 28, 8, 0, 0);
    const orders = [
      {
        id: 11,
        table_number: 2,
        status: 'READY',
        created_at: new Date(resetTimestamp + 1000).toISOString(),
        total_amount: 18,
        items_json: JSON.stringify([{ name: 'MANOK', quantity: 2, price: 9 }])
      },
      {
        id: 12,
        table_number: 3,
        status: 'COMPLETED',
        created_at: new Date(resetTimestamp + 2000).toISOString(),
        completed_at: new Date(resetTimestamp + 3000).toISOString(),
        total_amount: 24,
        items_json: JSON.stringify([{ name: 'BURGER', quantity: 2, price: 12 }])
      },
      {
        id: 13,
        table_number: 4,
        status: 'UNCONFIRMED',
        created_at: new Date(resetTimestamp + 4000).toISOString(),
        total_amount: 10,
        items_json: JSON.stringify([{ name: 'FRIES', quantity: 1, price: 10 }])
      }
    ];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      if (String(input) === '/api/orders?includeCompleted=true') {
        return new Response(JSON.stringify(orders), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (String(input) === '/api/orders/stats') {
        return new Response(JSON.stringify({ lastResetTimestamp: resetTimestamp }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    });

    await component.fetchLiveOrders();

    expect(fetchSpy).toHaveBeenCalledWith('/api/orders?includeCompleted=true');
    expect(component.lastResetTimestamp).toBe(resetTimestamp);
    expect(component.ordersList.map(order => order.id)).toEqual([11]);
    expect(component.ordersList[0].status).toBe('PREPARING');
    expect(component.completedOrders).toBe(1);
    expect(component.totalOrders).toBe(2);
    expect(component.totalItemsSold).toBe(2);
    expect(component.totalIncomeReceived).toBe(24);
  });

  it('deletes only the selected backend period without changing current sales totals', async () => {
    sessionStorage.setItem('user', JSON.stringify({ sessionToken: 'a'.repeat(64) }));
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ message: 'Sales history period deleted.' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    ));
    const periodToDelete = {
      id: 'delete',
      startedAt: 100,
      endedAt: 200,
      totalOrders: 1,
      totalItemsSold: 2,
      incomeReceived: 24,
      items: []
    };
    component.salesHistory = [
      periodToDelete,
      { ...periodToDelete, id: 'keep', startedAt: 200, endedAt: 300 }
    ];
    component.totalItemsSold = 3;
    component.totalIncomeReceived = 36;

    component.openDeleteSalesPeriodConfirm(periodToDelete);
    await component.confirmDeleteSalesPeriod();

    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/admin/sales-history/delete',
      expect.objectContaining({ method: 'DELETE' })
    );
    expect(component.salesHistory.map(period => period.id)).toEqual(['keep']);
    expect(component.totalItemsSold).toBe(3);
    expect(component.totalIncomeReceived).toBe(36);
  });
});