import { Component, OnInit, OnDestroy, NgZone, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { Html5Qrcode } from 'html5-qrcode';

export interface CashierOrderItem {
  name: string;
  image?: string;
  isNew?: boolean;
  quantity?: number;
  price?: number;
  isReward?: boolean;
  qualifiesForPoints?: boolean;
  earnPercentage?: number;
  pointsEarned?: number;
  pointsCost?: number;
  rewardLabel?: string;
}

export interface CashierOrder {
  id: number;
  tableNumber: number;
  status: 'PREPARING' | 'SERVED';
  items: CashierOrderItem[];
  orderCode?: string;
  totalAmount?: number;
  paymentMethod?: string;
  orderDate?: string;
}

export interface StoreTableStatus {
  tableNumber: number;
  occupied: boolean;
}

const SHARED_ORDERS_STATE_KEY = 'mr_hungry_shared_accepted_orders_v1';
const ORDER_QR_TTL_MS = 30 * 60 * 1000;
const SHARED_TABLES_STATE_KEY = 'mr_hungry_table_occupancy_v1';

@Component({
  selector: 'app-kitchen-dashboard',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './kitchen-dashboard.html',
  styleUrls: ['./kitchen-dashboard.css']
})
export class KitchenDashboardComponent implements OnInit, OnDestroy {
  readonly TOTAL_TABLES = 20;
  cashierName: string = 'CASHIER';

  // Active customer orders (synced bidirectionally between Kitchen & Admin)
  orders: CashierOrder[] = [];
  private liveOccupancyOrders: CashierOrder[] = [];
  orderActionError = '';

  // Read-only Store Tables (1 - 20) derived automatically from active orders
  tablesList: StoreTableStatus[] = [];
  storeOccupancy: number = 0;
  showTablesModal: boolean = false;

  // Shared accepted, served, & completed order tracking
  private acceptedOrderIds = new Set<number>();
  private servedOrderIds = new Set<number>();
  private completedOrderIds = new Set<number>();
  private menuImageMap = new Map<string, string>();
  private menuPriceMap = new Map<string, number>();
  private isUpdatingOrder: boolean = false;
  private hasLoadedGlobalDashboardState = false;
  private lastResetTimestamp: number = 0;
  private dailySalesRecords: any[] = [];

  // Count of orders where COMPLETE has been pressed
  completedServedCount: number = 0;

  // Scan modal, logo, & settings menu state
  showScanModal: boolean = false;
  scannedCode: string = '';
  logoError: boolean = false;
  showSettingsMenu: boolean = false;
  isNavigationMenuOpen = false;

  // Order Summary Review Screen state
  scannedOrderPreview: CashierOrder | null = null;
  isConfirmingOrder: boolean = false;

  // QR scanner state
  private qrScanner: Html5Qrcode | null = null;
  private refreshTimer: any = null;
  isScanning: boolean = false;
  isStartingScanner: boolean = false;
  scanStatus: string = '';
  scanError: string = '';
  scanSuccess: string = '';
  confirmationMessage = '';
  isLookingUp: boolean = false;
  private scanHandled: boolean = false;

  private storageListener = (event: StorageEvent) => {
    if (event.key === SHARED_ORDERS_STATE_KEY || event.key === SHARED_TABLES_STATE_KEY) {
      this.ngZone.run(() => {
        this.restoreCachedState();
        this.cdr.detectChanges();
      });
    }
  };

  constructor(private router: Router, private ngZone: NgZone, private cdr: ChangeDetectorRef) {}

  ngOnInit(): void {
    this.syncTablesFromOrders();

    const savedUser = sessionStorage.getItem('user');
    if (savedUser) {
      try {
        const user = JSON.parse(savedUser);
        this.cashierName = user.username || 'CASHIER';
      } catch {
        this.cashierName = 'CASHIER';
      }
    }

    this.restoreCachedState();

    window.addEventListener('storage', this.storageListener);
    void this.ensureMenuDataLoaded().then(() => {
      this.restoreCachedState();
      void this.fetchActiveOrders();
    });
    this.refreshTimer = setInterval(() => {
      if (!this.showScanModal && !this.scannedOrderPreview && !this.isUpdatingOrder) {
        void this.fetchActiveOrders();
      }
    }, 2000);
  }

  ngOnDestroy(): void {
    window.removeEventListener('storage', this.storageListener);
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
    }
    void this.stopScanner();
  }

  // Alias so both `orders` and `ordersList` work in templates
  get ordersList(): CashierOrder[] {
    return this.orders;
  }

  set ordersList(value: CashierOrder[]) {
    this.orders = value;
  }

  get isSettingsOpen(): boolean {
    return this.showSettingsMenu;
  }

  set isSettingsOpen(value: boolean) {
    this.showSettingsMenu = value;
  }

  // --- Automatic Read-Only Table Occupancy (Tables 1 - 20) ---
  // Matches AdminDashboardComponent: table stays OCCUPIED during PREPARING and SERVED, freeing only when COMPLETE is clicked
  private syncTablesFromOrders(): void {
    const occupiedTables = new Set<number>();
    const occupancyOrders = this.hasLoadedGlobalDashboardState
      ? this.liveOccupancyOrders
      : this.orders;
    for (const order of occupancyOrders) {
      const tableNum = Number(order.tableNumber);
      if (
        (order.status === 'PREPARING' || order.status === 'SERVED') &&
        Number.isFinite(tableNum) &&
        tableNum >= 1 &&
        tableNum <= this.TOTAL_TABLES
      ) {
        occupiedTables.add(tableNum);
      }
    }

    this.tablesList = Array.from({ length: this.TOTAL_TABLES }, (_, idx) => {
      const tableNumber = idx + 1;
      return {
        tableNumber,
        occupied: occupiedTables.has(tableNumber)
      };
    });

    this.storeOccupancy = Math.min(
      100,
      Math.round((this.occupiedTablesCount / this.TOTAL_TABLES) * 100)
    );

    try {
      localStorage.setItem(SHARED_TABLES_STATE_KEY, JSON.stringify(this.tablesList));
    } catch {
      // ignore storage quota errors
    }
  }

  get occupiedTablesCount(): number {
    return this.tablesList.filter(t => t.occupied).length;
  }

  isTableOccupied(tableNumber: number): boolean {
    const num = Number(tableNumber);
    if (!Number.isFinite(num) || num < 1 || num > this.TOTAL_TABLES) return false;
    return Boolean(this.tablesList.find(t => t.tableNumber === num)?.occupied);
  }

  openTablesModal(): void {
    this.showSettingsMenu = false;
    this.syncTablesFromOrders();
    this.showTablesModal = true;
    this.cdr.detectChanges();
  }

  closeTablesModal(): void {
    this.showTablesModal = false;
    this.cdr.detectChanges();
  }

  // Orders currently in PREPARING state
  get preparingCount(): number {
    return this.orders.filter(o => o.status === 'PREPARING').length;
  }

  // Orders currently in SERVED state (once SERVE button is clicked)
  get servedCount(): number {
    return this.orders.filter(o => o.status === 'SERVED').length;
  }

  // Orders where COMPLETE button has been pressed
  get completedCount(): number {
    return Math.max(this.completedServedCount, this.completedOrderIds.size, this.dailySalesRecords.length);
  }

  get previewEstimatedTotal(): number {
    if (!this.scannedOrderPreview) return 0;
    if (this.scannedOrderPreview.totalAmount && this.scannedOrderPreview.totalAmount > 0) {
      return this.scannedOrderPreview.totalAmount;
    }
    return this.scannedOrderPreview.items.reduce(
      (sum, item) => sum + ((item.price || 0) * (item.quantity || 1)),
      0
    );
  }

  get previewEstimatedPoints(): number {
    const items = this.scannedOrderPreview?.items || [];
    const qualifyingSpendCents = items.reduce((total, item) =>
      item.qualifiesForPoints === true && !item.isReward
        ? total + Math.round((Number(item.price) || 0) * 100) * (Number(item.quantity) || 1)
        : total, 0);
    const percentage = items.find(item => item.qualifiesForPoints === true)?.earnPercentage || 0;
    return Math.round((qualifyingSpendCents * Math.round(percentage * 100)) / 10000) / 100;
  }

  private isAfterLastReset(rawDate: any): boolean {
    if (!this.lastResetTimestamp) return true;
    if (!rawDate) return true;
    const parsed = new Date(rawDate).getTime();
    if (isNaN(parsed)) return true;
    return parsed >= this.lastResetTimestamp;
  }

  private normalizeNameKey(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  private async ensureMenuDataLoaded(): Promise<void> {
    if (this.menuImageMap.size > 0 && this.menuPriceMap.size > 0) return;
    try {
      const res = await fetch('/api/menu-data');
      if (!res.ok) return;
      const data = await res.json();
      const items = Array.isArray(data?.items) ? data.items : [];

      for (const m of items) {
        const rawName = String(m?.name ?? '').trim();
        if (!rawName) continue;

        const img = this.extractImageUrl(m);
        if (img) {
          this.menuImageMap.set(rawName.toLowerCase(), img);
          this.menuImageMap.set(this.normalizeNameKey(rawName), img);
        }

        const price = Number(m?.price ?? m?.item_price ?? 0);
        if (Number.isFinite(price) && price > 0) {
          this.menuPriceMap.set(rawName.toLowerCase(), price);
          this.menuPriceMap.set(this.normalizeNameKey(rawName), price);
        }
      }
    } catch (err) {
      console.warn('Could not load menu item data from /api/menu-data:', err);
    }
  }

  private extractImageUrl(obj: any): string | undefined {
    if (!obj || typeof obj !== 'object') return undefined;
    const raw =
      obj.image ??
      obj.image_url ??
      obj.imageUrl ??
      obj.img ??
      obj.photo ??
      obj.picture ??
      obj.item?.image ??
      obj.item?.image_url ??
      obj.item?.imageUrl;

    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;

    if (!trimmed.startsWith('http') && !trimmed.startsWith('data:') && !trimmed.startsWith('/')) {
      return `/${trimmed}`;
    }
    return trimmed;
  }

  private resolveItemImage(item: any, itemName: string): string | undefined {
    const clean = itemName.trim();
    return (
      this.extractImageUrl(item) ||
      this.menuImageMap.get(clean.toLowerCase()) ||
      this.menuImageMap.get(this.normalizeNameKey(clean))
    );
  }

  private resolveItemPrice(item: any, itemName: string): number {
    const directPrice = Number(item?.price ?? item?.item?.price ?? item?.unit_price ?? 0);
    if (item?.isReward === true) return 0;
    if (Number.isFinite(directPrice) && directPrice > 0) {
      return directPrice;
    }
    const clean = itemName.trim();
    return (
      this.menuPriceMap.get(clean.toLowerCase()) ??
      this.menuPriceMap.get(this.normalizeNameKey(clean)) ??
      0
    );
  }

  private buildSalesRecordFromOrder(order: CashierOrder, completedAt?: string): any {
    const mappedItems = order.items.map(item => {
      const qty = Number(item.quantity || 1);
      const price = this.resolveItemPrice(item, item.name);
      return {
        name: item.name,
        quantity: qty,
        price,
        subtotal: qty * price
      };
    });

    const itemsSold = mappedItems.reduce((sum, i) => sum + i.quantity, 0);
    const itemsIncome = mappedItems.reduce((sum, i) => sum + i.subtotal, 0);
    const income = order.totalAmount && order.totalAmount > 0 ? order.totalAmount : itemsIncome;

    return {
      orderId: order.id,
      orderCode: order.orderCode,
      tableNumber: order.tableNumber,
      completedAt: completedAt || new Date().toISOString(),
      itemsSold,
      income,
      items: mappedItems
    };
  }

  private saveCachedState(): void {
    this.syncTablesFromOrders();

    const totalItemsSold = this.dailySalesRecords.reduce((sum, r) => sum + Number(r.itemsSold || 0), 0);
    const totalIncomeReceived = this.dailySalesRecords.reduce((sum, r) => sum + Number(r.income || 0), 0);

    const buildPayload = (includeImages: boolean) => ({
      lastResetTimestamp: this.lastResetTimestamp,
      orders: this.orders.map(o => ({
        ...o,
        items: o.items.map(i => ({
          ...i,
          image: includeImages ? i.image : (i.image && i.image.length < 2048 ? i.image : undefined)
        }))
      })),
      acceptedIds: Array.from(this.acceptedOrderIds),
      servedIds: Array.from(this.servedOrderIds),
      completedIds: Array.from(this.completedOrderIds),
      completedServedCount: this.completedCount,
      dailySalesRecords: this.dailySalesRecords,
      totalItemsSold,
      totalIncomeReceived
    });

    try {
      localStorage.setItem(SHARED_ORDERS_STATE_KEY, JSON.stringify(buildPayload(true)));
    } catch {
      try {
        localStorage.setItem(SHARED_ORDERS_STATE_KEY, JSON.stringify(buildPayload(false)));
      } catch {
        // ignore storage quota errors
      }
    }
  }

  private restoreCachedState(): void {
    try {
      const raw = localStorage.getItem(SHARED_ORDERS_STATE_KEY);
      if (!raw) {
        this.orders = [];
        this.dailySalesRecords = [];
        this.completedServedCount = 0;
        this.syncTablesFromOrders();
        return;
      }
      const parsed = JSON.parse(raw);

      if (!this.hasLoadedGlobalDashboardState && typeof parsed?.lastResetTimestamp === 'number') {
        this.lastResetTimestamp = parsed.lastResetTimestamp;
      }
      if (Array.isArray(parsed?.acceptedIds)) {
        this.acceptedOrderIds = new Set<number>(parsed.acceptedIds.map(Number));
      } else {
        this.acceptedOrderIds.clear();
      }
      if (Array.isArray(parsed?.servedIds)) {
        this.servedOrderIds = new Set<number>(parsed.servedIds.map(Number));
      } else {
        this.servedOrderIds.clear();
      }
      if (Array.isArray(parsed?.completedIds)) {
        this.completedOrderIds = new Set<number>(parsed.completedIds.map(Number));
      } else {
        this.completedOrderIds.clear();
      }
      if (Array.isArray(parsed?.dailySalesRecords)) {
        this.dailySalesRecords = parsed.dailySalesRecords.filter((r: any) =>
          this.isAfterLastReset(r.completedAt)
        );
      } else {
        this.dailySalesRecords = [];
      }
      if (Array.isArray(parsed?.orders)) {
        this.orders = parsed.orders
          .filter((o: any) =>
            this.acceptedOrderIds.has(Number(o.id)) &&
            !this.completedOrderIds.has(Number(o.id)) &&
            this.isAfterLastReset(o.orderDate)
          )
          .map((o: any) => {
            const isServed = String(o.status).toUpperCase() === 'SERVED' || this.servedOrderIds.has(Number(o.id));
            const items = Array.isArray(o.items)
              ? o.items.map((item: any) => {
                  const name = String(item?.name ?? 'Item');
                  return {
                    ...item,
                    name,
                    price: this.resolveItemPrice(item, name),
                    image: this.resolveItemImage(item, name)
                  };
                })
              : [];
            return {
              ...o,
              items,
              status: (isServed ? 'SERVED' : 'PREPARING') as 'PREPARING' | 'SERVED'
            };
          });
      } else {
        this.orders = [];
      }
      if (typeof parsed?.completedServedCount === 'number') {
        this.completedServedCount = parsed.completedServedCount;
      } else {
        this.completedServedCount = 0;
      }
      this.syncTablesFromOrders();
    } catch {
      this.syncTablesFromOrders();
    }
  }

  // Bidirectional sync: picks up orders scanned/accepted/served/completed on Admin OR Kitchen
  async fetchActiveOrders(): Promise<void> {
    if (this.isUpdatingOrder) return;

    try {
      await this.ensureMenuDataLoaded();

      const [ordersRes, statsRes] = await Promise.all([
        fetch('/api/orders?includeCompleted=true'),
        fetch('/api/orders/stats')
      ]);
      if (!ordersRes.ok) {
        throw new Error(await this.readErrorDetail(ordersRes, 'Failed to load orders'));
      }
      if (!statsRes.ok) {
        throw new Error(await this.readErrorDetail(statsRes, 'Failed to load shared dashboard state'));
      }

      const stats = await statsRes.json();
      const sharedResetTimestamp = Number(stats?.lastResetTimestamp);
      if (!Number.isSafeInteger(sharedResetTimestamp) || sharedResetTimestamp < 0) {
        throw new Error('The orders stats API returned an invalid shared reset timestamp.');
      }
      this.lastResetTimestamp = sharedResetTimestamp;
      this.hasLoadedGlobalDashboardState = true;

      const data = await ordersRes.json();
      if (Array.isArray(data)) {
        const salesMap = new Map<number, any>();
        const completedIds = new Set<number>();

        for (const raw of data) {
          const id = Number(raw?.id ?? raw?.order_id ?? raw?.orderId);
          const rawStatus = String(raw?.status ?? '').toUpperCase();
          const rawDate = raw?.completed_at ?? raw?.completedAt ?? raw?.created_at ?? raw?.createdAt;

          if (Number.isSafeInteger(id) && id > 0 &&
              rawStatus === 'COMPLETED' && this.isAfterLastReset(rawDate)) {
            completedIds.add(id);
            const normalized = this.normalizeOrder(raw);
            if (normalized) {
              salesMap.set(id, this.buildSalesRecordFromOrder(normalized, rawDate));
            }
          }
        }

        this.completedOrderIds = completedIds;
        this.dailySalesRecords = Array.from(salesMap.values());
        this.completedServedCount = completedIds.size;

        const activeServerOrders = data
          .filter((raw: any) => {
            const rawStatus = String(raw?.status ?? '').toUpperCase();
            return ['READY', 'PREPARING', 'SERVED'].includes(rawStatus);
          })
          .map((raw: any) => this.normalizeOrder(raw))
          .filter((order: CashierOrder | null): order is CashierOrder => order !== null);
        this.liveOccupancyOrders = activeServerOrders;

        const serverOrders = activeServerOrders
          .filter(order => this.isAfterLastReset(order.orderDate))
          .map(order => order.status === 'SERVED'
            ? { ...order, items: order.items.map(item => ({ ...item, isNew: false })) }
            : order);

        this.orders = serverOrders;
        this.acceptedOrderIds = new Set(serverOrders.map(order => order.id));
        this.servedOrderIds = new Set(
          serverOrders.filter(order => order.status === 'SERVED').map(order => order.id)
        );
      }

      this.syncTablesFromOrders();
      this.saveCachedState();
      this.cdr.detectChanges();
    } catch (err) {
      console.error('Failed to load active orders:', err);
    }
  }

  toggleNavigationMenu(): void {
    this.isNavigationMenuOpen = !this.isNavigationMenuOpen;
  }

  showOrdersFromMenu(): void {
    this.isNavigationMenuOpen = false;
    this.showSettingsMenu = false;
  }

  openOccupancyFromMenu(): void {
    this.isNavigationMenuOpen = false;
    this.openTablesModal();
  }

  openScannerFromMenu(): void {
    this.isNavigationMenuOpen = false;
    void this.openScanModal();
  }

  toggleSettings(): void {
    this.showSettingsMenu = !this.showSettingsMenu;
    this.cdr.detectChanges();
  }

  logout(): void {
    this.saveCachedState();

    // Only clear auth session keys so Admin income & order progress remain intact
    sessionStorage.removeItem('user');
    localStorage.removeItem('user');
    localStorage.removeItem('token');
    localStorage.removeItem('authToken');
    localStorage.removeItem('role');
    sessionStorage.removeItem('guestMode');

    this.isNavigationMenuOpen = false;
    this.showSettingsMenu = false;
    window.location.href = '/';
  }

  // Step 1: Press SERVE -> marks order as SERVED (table stays OCCUPIED until COMPLETE)
  async markOrderServed(order: CashierOrder, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (this.isUpdatingOrder || order.status === 'SERVED') return;

    this.orderActionError = '';
    this.isUpdatingOrder = true;
    this.cdr.detectChanges();

    try {
      const response = await fetch(`/api/orders/${order.id}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'SERVED' })
      });
      if (!response.ok) {
        throw new Error(await this.readErrorDetail(response, 'Could not mark order as served'));
      }

      order.status = 'SERVED';
      order.items = order.items.map(i => ({ ...i, isNew: false }));
      this.liveOccupancyOrders = this.liveOccupancyOrders.map(liveOrder =>
        liveOrder.id === order.id ? { ...order } : liveOrder
      );
      this.servedOrderIds.add(order.id);
      this.syncTablesFromOrders();
      this.saveCachedState();
    } catch (error) {
      console.error('Failed to mark order as SERVED:', error);
      this.orderActionError = error instanceof Error ? error.message : 'Could not mark order as served.';
    } finally {
      this.isUpdatingOrder = false;
      this.cdr.detectChanges();
    }
    if (this.orderActionError) void this.fetchActiveOrders();
  }

  // Step 2: Press COMPLETE -> removes from board, frees table occupancy, records sales/income, & increments COMPLETED counter
  async completeOrder(order: CashierOrder, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (this.isUpdatingOrder) return;

    this.orderActionError = '';
    this.isUpdatingOrder = true;
    this.cdr.detectChanges();

    try {
      const response = await fetch(`/api/orders/${order.id}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'COMPLETED' })
      });
      if (!response.ok) {
        throw new Error(await this.readErrorDetail(response, 'Could not complete order'));
      }

      this.acceptedOrderIds.delete(order.id);
      this.servedOrderIds.add(order.id);
      this.completedOrderIds.add(order.id);
      this.liveOccupancyOrders = this.liveOccupancyOrders.filter(liveOrder => liveOrder.id !== order.id);
      this.orders = this.orders.filter(existing => existing.id !== order.id);

      const newRecord = this.buildSalesRecordFromOrder(order);
      const existingIdx = this.dailySalesRecords.findIndex(record => record.orderId === order.id);
      if (existingIdx >= 0) this.dailySalesRecords[existingIdx] = newRecord;
      else this.dailySalesRecords.unshift(newRecord);

      this.completedServedCount = Math.max(this.completedOrderIds.size, this.dailySalesRecords.length);
      this.syncTablesFromOrders();
      this.saveCachedState();
    } catch (error) {
      console.error('Failed to mark order as COMPLETED:', error);
      this.orderActionError = error instanceof Error ? error.message : 'Could not complete order.';
    } finally {
      this.isUpdatingOrder = false;
      this.cdr.detectChanges();
    }
    if (this.orderActionError) void this.fetchActiveOrders();
  }

  async handleOrderAction(order: CashierOrder, event?: Event): Promise<void> {
    if (order.status === 'PREPARING') {
      await this.markOrderServed(order, event);
    } else if (order.status === 'SERVED') {
      await this.completeOrder(order, event);
    }
  }

  async openScanModal(): Promise<void> {
    this.scannedCode = '';
    this.scanStatus = '';
    this.scanError = '';
    this.scanSuccess = '';
    this.scanHandled = false;
    this.isLookingUp = false;
    this.showScanModal = true;
    this.cdr.detectChanges();
  }

  async closeScanModal(): Promise<void> {
    this.showScanModal = false;
    this.isLookingUp = false;
    this.scanHandled = false;
    this.scanStatus = '';
    this.cdr.detectChanges();
    await this.stopScanner();
    this.cdr.detectChanges();
  }

  async submitScan(): Promise<void> {
    const value = this.scannedCode.trim();
    if (!value || this.isLookingUp) return;
    await this.loadOrder(value, 'manual');
  }

  async startScanner(): Promise<void> {
    if (this.isScanning || this.isStartingScanner) return;
    this.scanError = '';
    this.scanSuccess = '';
    this.scanStatus = 'Requesting camera access...';
    this.isStartingScanner = true;
    this.scanHandled = false;
    this.cdr.detectChanges();

    await new Promise<void>(resolve => setTimeout(resolve, 0));

    try {
      const element = document.getElementById('cashier-qr-reader');
      if (!element) {
        throw new Error('Scanner view is not ready. Please try again.');
      }

      if (!this.qrScanner) {
        this.qrScanner = new Html5Qrcode('cashier-qr-reader');
      }

      const config = { fps: 10, qrbox: { width: 220, height: 220 }, aspectRatio: 1.0 };
      const onSuccess = (decodedText: string) => {
        this.ngZone.run(() => {
          void this.onScanSuccess(decodedText);
        });
      };

      try {
        await this.qrScanner.start({ facingMode: 'environment' }, config, onSuccess, () => undefined);
      } catch {
        await this.qrScanner.start({ facingMode: 'user' }, config, onSuccess, () => undefined);
      }

      this.isScanning = true;
      this.scanStatus = 'Camera active. Point it at a customer QR code.';
    } catch (err: any) {
      const message = err?.message || String(err || 'Unable to access camera.');
      this.scanError = this.formatCameraError(message);
      this.scanStatus = '';
      this.isScanning = false;
      try {
        if (this.qrScanner) {
          await this.qrScanner.clear();
        }
      } catch {
        // ignore cleanup errors
      }
    } finally {
      this.isStartingScanner = false;
      this.cdr.detectChanges();
    }
  }

  async stopScanner(): Promise<void> {
    if (!this.qrScanner) {
      this.isScanning = false;
      return;
    }

    try {
      if (this.isScanning || this.qrScanner.isScanning) {
        await this.qrScanner.stop();
      }
      await this.qrScanner.clear();
    } catch {
      // ignore stop/clear errors during modal close
    } finally {
      this.isScanning = false;
      this.isStartingScanner = false;
      this.cdr.detectChanges();
    }
  }

  private async onScanSuccess(decodedText: string): Promise<void> {
    if (this.scanHandled || this.isLookingUp) return;
    this.scanHandled = true;
    this.scannedCode = decodedText.trim();
    this.scanStatus = 'QR code detected. Loading order summary...';
    this.scanError = '';
    this.cdr.detectChanges();

    if (this.qrScanner && this.isScanning) {
      try {
        await this.qrScanner.pause(true);
      } catch {
        // ignore pause errors
      }
    }

    const loaded = await this.loadOrder(decodedText, 'scan');
    if (!loaded && this.showScanModal) {
      this.scanHandled = false;
      if (this.qrScanner) {
        try {
          (this.qrScanner as any).resume();
        } catch {
          // if resume unavailable, keep camera stopped; user can restart
        }
      }
      this.cdr.detectChanges();
    }
  }

  private formatCameraError(message: string): string {
    const lower = message.toLowerCase();
    if (lower.includes('permission') || lower.includes('denied') || lower.includes('notallowed')) {
      return 'Camera permission was blocked. Please allow camera access or use manual order code entry below.';
    }
    if (lower.includes('notfound') || lower.includes('device') || lower.includes('no camera')) {
      return 'No camera was found on this device. You can still enter the order code manually below.';
    }
    return `Unable to start camera scanner. ${message} You can still enter the order code manually below.`;
  }

  private parseScannedValue(value: string): { orderCode?: string; orderId?: number; payload?: any } {
    const trimmed = value.trim();
    if (!trimmed) return {};

    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        const payload = Array.isArray(parsed) ? parsed[0] : parsed;
        if (payload && typeof payload === 'object') {
          const code = payload.orderCode || payload.order_code || payload.code;
          const id = payload.orderId || payload.order_id || payload.id;
          return {
            orderCode: typeof code === 'string' ? code.trim() : undefined,
            orderId: typeof id === 'number' ? id : (typeof id === 'string' && /^\d+$/.test(id) ? Number(id) : undefined),
            payload
          };
        }
      } catch {
        // fall through
      }
    }

    try {
      const url = new URL(trimmed);
      const codeParam = url.searchParams.get('orderCode') || url.searchParams.get('order_code') || url.searchParams.get('code');
      const idParam = url.searchParams.get('orderId') || url.searchParams.get('order_id') || url.searchParams.get('id');
      const segments = url.pathname.split('/').filter(Boolean);
      const last = segments[segments.length - 1] || '';
      const codeFromPath = /^ORD-\w+$/i.test(last) ? last : undefined;
      return {
        orderCode: (codeParam || codeFromPath || undefined)?.trim(),
        orderId: idParam && /^\d+$/.test(idParam) ? Number(idParam) : (/^\d+$/.test(last) ? Number(last) : undefined)
      };
    } catch {
      // not a URL
    }

    if (/^ORD-\w+$/i.test(trimmed)) {
      return { orderCode: trimmed.toUpperCase() };
    }
    if (/^\d+$/.test(trimmed)) {
      return { orderId: Number(trimmed) };
    }

    return { orderCode: trimmed };
  }

  private normalizeOrder(raw: any): CashierOrder | null {
    if (!raw || typeof raw !== 'object') return null;

    const id = Number(raw.id ?? raw.order_id ?? raw.orderId);
    const orderCode = raw.orderCode ?? raw.order_code ?? raw.code;
    const tableNumber = Number(raw.tableNumber ?? raw.table_number ?? 0);
    const statusRaw = String(raw.status ?? 'PREPARING').toUpperCase();
    const status: 'PREPARING' | 'SERVED' = statusRaw === 'SERVED' ? 'SERVED' : 'PREPARING';
    const rawItems = Array.isArray(raw.items) ? raw.items : (typeof raw.items_json === 'string' ? this.safeParseJson(raw.items_json) : []);
    const items: CashierOrderItem[] = Array.isArray(rawItems) ? rawItems.map((item: any) => {
      const itemName = String(item?.name ?? item?.item?.name ?? 'Item');
      return {
        name: itemName,
        image: this.resolveItemImage(item, itemName),
        quantity: Number(item?.quantity ?? 1),
        price: this.resolveItemPrice(item, itemName),
        isReward: item?.isReward === true,
        qualifiesForPoints: item?.qualifiesForPoints === true,
        earnPercentage: Number(item?.earnPercentage || 0),
        pointsEarned: Number(item?.pointsEarned || 0),
        pointsCost: Number(item?.pointsCost || 0),
        rewardLabel: item?.rewardLabel,
        isNew: status !== 'SERVED'
      };
    }) : [];

    if (!id && !orderCode) return null;

    const rawTotal = Number(raw.totalAmount ?? raw.total_amount ?? raw.total ?? 0);
    const computedTotal = items.reduce((sum, i) => sum + ((i.price || 0) * (i.quantity || 1)), 0);

    return {
      id: Number.isFinite(id) && id > 0 ? id : Date.now(),
      tableNumber: Number.isFinite(tableNumber) && tableNumber > 0 ? tableNumber : 0,
      status,
      items,
      orderCode: typeof orderCode === 'string' ? orderCode : undefined,
      totalAmount: rawTotal > 0 ? rawTotal : computedTotal,
      paymentMethod: String(raw.paymentMethod ?? raw.payment_method ?? 'CASH'),
      orderDate: raw.created_at ?? raw.createdAt ?? raw.order_date ?? new Date().toISOString()
    };
  }

  private safeParseJson(value: string): any {
    try { return JSON.parse(value); } catch { return null; }
  }

  async loadOrder(value: string | any, source: 'manual' | 'scan' = 'manual'): Promise<boolean> {
    if (this.isLookingUp) return false;
    this.isLookingUp = true;
    this.scanError = '';
    this.scanSuccess = '';
    this.scanStatus = source === 'scan' ? 'Loading scanned order...' : 'Looking up order...';
    this.cdr.detectChanges();

    try {
      await this.ensureMenuDataLoaded();
      let order: CashierOrder | null = null;

      if (typeof value === 'object' && value !== null) {
        order = this.normalizeOrder(value);
        if (!order?.orderCode && !order?.id) {
          throw new Error('Scanned QR payload is missing order information.');
        }
        if (order.orderCode) {
          const fetched = await this.fetchOrderByCode(order.orderCode);
          if (fetched) order = fetched;
        } else if (order.id) {
          const fetched = await this.fetchOrderById(order.id);
          if (fetched) order = fetched;
        }
      } else {
        const parsed = this.parseScannedValue(String(value));
        if (parsed.payload) {
          const normalized = this.normalizeOrder(parsed.payload);
          if (normalized?.orderCode) {
            order = await this.fetchOrderByCode(normalized.orderCode) || normalized;
          } else if (normalized?.id) {
            order = await this.fetchOrderById(normalized.id) || normalized;
          } else {
            order = normalized;
          }
        }

        if (!order && parsed.orderCode) {
          order = await this.fetchOrderByCode(parsed.orderCode);
        }
        if (!order && parsed.orderId) {
          order = await this.fetchOrderById(parsed.orderId);
        }
        if (!order && !parsed.orderCode && !parsed.orderId) {
          throw new Error('Invalid QR code. Please scan a valid order QR or enter an order code.');
        }
      }

      if (!order) {
        throw new Error('Order not found. Please check the code and try again.');
      }

      this.ngZone.run(() => {
        this.showScanModal = false;
        this.isLookingUp = false;
        this.scanHandled = false;
        this.scanStatus = '';
        this.scannedOrderPreview = order;
        this.cdr.detectChanges();
      });

      void this.stopScanner();
      return true;
    } catch (err: any) {
      const message = err?.message || 'Unable to load order.';
      const isNetworkError = err instanceof TypeError || /failed to fetch|networkerror/i.test(message);
      this.ngZone.run(() => {
        this.scanError = isNetworkError
          ? `${message}. Check that the backend server is running and the frontend proxy/API route is reachable.`
          : message;
        this.scanStatus = '';
        this.isLookingUp = false;
        this.cdr.detectChanges();
      });
      return false;
    }
  }

  async confirmScannedOrder(): Promise<void> {
    if (!this.scannedOrderPreview || this.isConfirmingOrder) return;

    this.isConfirmingOrder = true;
    this.isUpdatingOrder = true;
    this.scanError = '';
    this.cdr.detectChanges();

    try {
      const preview = this.scannedOrderPreview;
      const response = await fetch(`/api/orders/${preview.id}/confirm`, { method: 'PATCH' });
      if (!response.ok) {
        throw new Error(await this.readErrorDetail(response, 'Could not accept this order'));
      }
      const result = await response.json();
      const confirmedOrder: CashierOrder = {
        ...preview,
        status: 'PREPARING',
        orderDate: preview.orderDate || new Date().toISOString(),
        items: preview.items.map(item => ({
          ...item,
          price: this.resolveItemPrice(item, item.name),
          image: this.resolveItemImage(item, item.name),
          isNew: true
        }))
      };

      this.completedOrderIds.delete(confirmedOrder.id);
      this.servedOrderIds.delete(confirmedOrder.id);
      this.acceptedOrderIds.add(confirmedOrder.id);
      this.upsertOrder(confirmedOrder);
      this.syncTablesFromOrders();
      this.saveCachedState();
      this.confirmationMessage = Number(result?.pointsAwarded) > 0
        ? `Order accepted. ${Number(result.pointsAwarded)} loyalty point${Number(result.pointsAwarded) === 1 ? '' : 's'} awarded.`
        : 'Order accepted.';
      this.scannedOrderPreview = null;
    } catch (error: any) {
      console.error('Failed to confirm order on backend:', error);
      this.scanError = error?.message || 'Could not accept this order. Please try again.';
    } finally {
      this.isConfirmingOrder = false;
      this.isUpdatingOrder = false;
      this.cdr.detectChanges();
    }
  }

  cancelScannedOrderPreview(): void {
    this.scannedOrderPreview = null;
    this.isConfirmingOrder = false;
    this.cdr.detectChanges();
  }

  private async fetchOrderByCode(code: string): Promise<CashierOrder | null> {
    const normalizedCode = code.trim().toUpperCase();
    const url = `/api/orders/code/${encodeURIComponent(normalizedCode)}`;
    const response = await fetch(url);
    if (response.status === 404) return this.findOrderByCodeFallbacks(normalizedCode);
    if (!response.ok) {
      throw new Error(await this.readErrorDetail(response, 'Failed to look up order code'));
    }
    const data = await response.json();
    return this.normalizeOrder(data);
  }

  private async findOrderByCodeFallbacks(code: string): Promise<CashierOrder | null> {
    let apiError: unknown;
    try {
      const response = await fetch('/api/orders');
      if (!response.ok) {
        throw new Error(await this.readErrorDetail(response, 'Failed to search active orders'));
      }
      const orders = await response.json();
      if (Array.isArray(orders)) {
        const match = orders.find((order: any) =>
          String(order?.order_code ?? order?.orderCode ?? '').trim().toUpperCase() === code &&
          this.isOrderQrUsable(order)
        );
        if (match) return this.normalizeOrder(match);
      }
    } catch (error) {
      apiError = error;
    }

    try {
      const prefix = 'mr_hungry_customer_orders_';
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (!key || !key.startsWith(prefix)) continue;

        const raw = localStorage.getItem(key);
        if (!raw) continue;

        let savedOrders: any;
        try {
          savedOrders = JSON.parse(raw);
        } catch {
          continue;
        }
        if (!Array.isArray(savedOrders)) continue;

        const match = savedOrders.find((order: any) =>
          String(order?.orderCode ?? order?.order_code ?? '').trim().toUpperCase() === code &&
          this.isOrderQrUsable(order)
        );
        if (match) return this.normalizeOrder(match);
      }
    } catch (error) {
      if (apiError) {
        throw new Error(`Order lookup failed in the API and customer history: ${String(apiError)}`);
      }
      throw error;
    }

    if (apiError) throw apiError;
    return null;
  }

  private isOrderQrUsable(order: any): boolean {
    if (String(order?.status || '').trim().toUpperCase() === 'COMPLETED') return false;

    const createdAt = new Date(order?.createdAt ?? order?.created_at ?? order?.orderDate).getTime();
    const explicitExpiry = Number(order?.expiresAt);
    const expiresAt = Number.isFinite(createdAt)
      ? createdAt + ORDER_QR_TTL_MS
      : Number.isFinite(explicitExpiry) && explicitExpiry > 0 ? explicitExpiry : 0;
    return Date.now() < expiresAt;
  }

  private async fetchOrderById(id: number): Promise<CashierOrder | null> {
    const response = await fetch('/api/orders');
    if (!response.ok) {
      throw new Error(await this.readErrorDetail(response, 'Failed to look up order'));
    }
    const data = await response.json();
    if (!Array.isArray(data)) return null;
    const match = data.find((o: any) => Number(o?.id ?? o?.order_id) === id);
    return match ? this.normalizeOrder(match) : null;
  }

  private async readErrorDetail(response: Response, fallback: string): Promise<string> {
    let detail = '';
    try {
      const data = await response.clone().json();
      if (data?.message) detail = String(data.message);
      else if (data?.error) detail = typeof data.error === 'string' ? data.error : JSON.stringify(data.error);
    } catch {
      try {
        const text = await response.text();
        detail = text.replace(/\s+/g, ' ').trim().slice(0, 140);
      } catch {
        // ignore
      }
    }
    const status = `HTTP ${response.status}${response.statusText ? ' ' + response.statusText : ''}`;
    return detail ? `${fallback} (${status}): ${detail}` : `${fallback} (${status}). Check that the backend is running and reachable.`;
  }

  private upsertOrder(order: CashierOrder): void {
    const idx = this.orders.findIndex(o =>
      (order.orderCode && o.orderCode === order.orderCode) || o.id === order.id
    );
    if (idx >= 0) {
      this.orders[idx] = { ...this.orders[idx], ...order, items: order.items.length ? order.items : this.orders[idx].items };
    } else {
      this.orders = [order, ...this.orders];
    }
  }
}