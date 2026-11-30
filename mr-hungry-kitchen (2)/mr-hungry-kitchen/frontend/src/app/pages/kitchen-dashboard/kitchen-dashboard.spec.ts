import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { KitchenDashboardComponent } from './kitchen-dashboard';

describe('KitchenDashboardComponent', () => {
  let component: KitchenDashboardComponent;
  let fixture: ComponentFixture<KitchenDashboardComponent>;
  let originalSharedOrders: string | null;
  let originalTableOccupancy: string | null;

  beforeEach(async () => {
    originalSharedOrders = localStorage.getItem('mr_hungry_shared_accepted_orders_v1');
    originalTableOccupancy = localStorage.getItem('mr_hungry_table_occupancy_v1');

    await TestBed.configureTestingModule({
      imports: [KitchenDashboardComponent],
      providers: [provideRouter([])]
    }).compileComponents();

    fixture = TestBed.createComponent(KitchenDashboardComponent);
    component = fixture.componentInstance;
  });

  afterEach(() => {
    fixture.destroy();
    if (originalSharedOrders === null) {
      localStorage.removeItem('mr_hungry_shared_accepted_orders_v1');
    } else {
      localStorage.setItem('mr_hungry_shared_accepted_orders_v1', originalSharedOrders);
    }
    if (originalTableOccupancy === null) {
      localStorage.removeItem('mr_hungry_table_occupancy_v1');
    } else {
      localStorage.setItem('mr_hungry_table_occupancy_v1', originalTableOccupancy);
    }
    vi.restoreAllMocks();
  });

  it('loads cashier-accepted and completed orders from shared backend state', async () => {
    vi.spyOn(component as any, 'ensureMenuDataLoaded').mockResolvedValue(undefined);
    const resetTimestamp = Date.UTC(2026, 10, 28, 8, 0, 0);
    const orders = [
      {
        id: 21,
        table_number: 2,
        status: 'READY',
        created_at: new Date(resetTimestamp + 1000).toISOString(),
        total_amount: 18,
        items_json: JSON.stringify([{ name: 'MANOK', quantity: 2, price: 9 }])
      },
      {
        id: 22,
        table_number: 3,
        status: 'SERVED',
        created_at: new Date(resetTimestamp + 2000).toISOString(),
        total_amount: 12,
        items_json: JSON.stringify([{ name: 'BURGER', quantity: 1, price: 12 }])
      },
      {
        id: 23,
        table_number: 4,
        status: 'COMPLETED',
        created_at: new Date(resetTimestamp + 3000).toISOString(),
        completed_at: new Date(resetTimestamp + 4000).toISOString(),
        total_amount: 10,
        items_json: JSON.stringify([{ name: 'FRIES', quantity: 1, price: 10 }])
      },
      {
        id: 24,
        table_number: 5,
        status: 'UNCONFIRMED',
        created_at: new Date(resetTimestamp + 5000).toISOString(),
        total_amount: 8,
        items_json: JSON.stringify([{ name: 'DRINK', quantity: 1, price: 8 }])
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

    await component.fetchActiveOrders();

    expect(fetchSpy).toHaveBeenCalledWith('/api/orders?includeCompleted=true');
    expect(component.orders.map(order => order.id)).toEqual([21, 22]);
    expect(component.orders.map(order => order.status)).toEqual(['PREPARING', 'SERVED']);
    expect(component.completedCount).toBe(1);
    expect(component.preparingCount).toBe(1);
    expect(component.servedCount).toBe(1);
    expect(component.storeOccupancy).toBe(10);
  });

  it('keeps occupancy unchanged when the backend rejects order completion', async () => {
    const order = {
      id: 31,
      tableNumber: 6,
      status: 'SERVED' as const,
      items: [],
      totalAmount: 12
    };
    component.orders = [order];
    (component as any).liveOccupancyOrders = [order];
    (component as any).syncTablesFromOrders();
    vi.spyOn(component, 'fetchActiveOrders').mockResolvedValue(undefined);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ message: 'Database update failed.' }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    ));

    await component.completeOrder(order);

    expect(component.orders).toEqual([order]);
    expect(component.occupiedTablesCount).toBe(1);
    expect(component.completedCount).toBe(0);
    expect(component.orderActionError).toContain('Database update failed.');
  });
});