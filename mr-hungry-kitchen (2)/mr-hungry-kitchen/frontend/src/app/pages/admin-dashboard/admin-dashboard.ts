import { Component, OnInit, OnDestroy, NgZone, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { Html5Qrcode } from 'html5-qrcode';

export interface AdminOrderItem {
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

interface AdminLoyaltyItem {
  id: string;
  name: string;
  isPointsEligible: boolean;
  pointsCost: number;
}

export interface AdminOrder {
  id: number;
  tableNumber: number;
  status: 'PREPARING' | 'SERVED';
  items: AdminOrderItem[];
  orderCode?: string;
  totalAmount?: number;
  paymentMethod?: string;
  orderDate?: string;
}

export interface DailySalesRecord {
  orderId: number;
  orderCode?: string;
  tableNumber: number;
  completedAt: string;
  itemsSold: number;
  income: number;
  items: { name: string; quantity: number; price: number; subtotal: number }[];
}

export interface ArchivedSalesPeriod {
  id: string;
  startedAt: number | null;
  endedAt: number;
  totalOrders: number;
  totalItemsSold: number;
  incomeReceived: number;
  items: { name: string; quantity: number; income: number }[];
}

export interface StoreTableStatus {
  tableNumber: number;
  occupied: boolean;
}

const SHARED_ORDERS_STATE_KEY = 'mr_hungry_shared_accepted_orders_v1';
const ORDER_QR_TTL_MS = 30 * 60 * 1000;
const SHARED_TABLES_STATE_KEY = 'mr_hungry_table_occupancy_v1';
const SALES_HISTORY_STORAGE_KEY = 'mr_hungry_admin_sales_history_v1';

@Component({
  selector: 'app-admin-dashboard',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './admin-dashboard.html',
  styleUrls: ['./admin-dashboard.css']
})
export class AdminDashboardComponent implements OnInit, OnDestroy {
  readonly TOTAL_TABLES = 20;
  adminName: string = 'ADMIN';

  activeView: 'stats' | 'orders' = 'stats';

  // Progress stats (manually reset via RESET PROGRESS button)
  lastResetTimestamp: number = 0;
  totalOrders: number = 0;
  preparingOrders: number = 0;
  servedOrders: number = 0;
  completedOrders: number = 0;
  activeOrders: number = 0;
  storeOccupancy: number = 0;

  // Read-only Store Tables (1 - 20) derived automatically from active orders
  tablesList: StoreTableStatus[] = [];
  showTablesModal: boolean = false;
  isResettingTable: number | null = null;
  occupancyResetError = '';

  // Daily sales & income tracking (persisted across logouts until RESET PROGRESS)
  totalItemsSold: number = 0;
  totalIncomeReceived: number = 0;
  dailySalesRecords: DailySalesRecord[] = [];
  salesHistory: ArchivedSalesPeriod[] = [];
  showSalesModal: boolean = false;
  showSalesHistoryModal: boolean = false;
  salesHistoryPeriodToDelete: ArchivedSalesPeriod | null = null;
  isLoadingSalesHistory = false;
  isSavingSalesHistory = false;
  showResetConfirmModal: boolean = false;
  salesHistoryError: string = '';

  isMenuOpen: boolean = false;
  ordersList: AdminOrder[] = [];
  private liveOccupancyOrders: AdminOrder[] = [];
  orderActionError = '';

  private acceptedOrderIds = new Set<number>();
  private servedOrderIds = new Set<number>();
  private completedOrderIds = new Set<number>();
  private menuImageMap = new Map<string, string>();
  private menuPriceMap = new Map<string, number>();
  private isUpdatingOrder: boolean = false;
  private hasLoadedGlobalDashboardState = false;
  completedServedCount: number = 0;

  showScanModal: boolean = false;
  scannedCode: string = '';
  scannedOrderPreview: AdminOrder | null = null;
  isConfirmingOrder: boolean = false;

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
  showLoyaltySettingsModal = false;
  isLoadingLoyaltySettings = false;
  loyaltySettingsLoaded = false;
  isSavingLoyaltySettings = false;
  loyaltySettingsError = '';
  loyaltySettingsSuccess = '';
  loyaltyEarnPercentage = 10;
  loyaltyAppliesToAllItems = true;
  loyaltyMilestoneGoals: number[] = [5, 10];
  newLoyaltyMilestoneGoal: number | null = null;
  loyaltyMenuItems: AdminLoyaltyItem[] = [];

  private storageListener = (event: StorageEvent) => {
    if (event.key === SALES_HISTORY_STORAGE_KEY) {
      this.ngZone.run(() => {
        void this.syncSalesHistory();
      });
    } else if (event.key === SHARED_ORDERS_STATE_KEY || event.key === SHARED_TABLES_STATE_KEY) {
      this.ngZone.run(() => {
        this.restoreCachedState();
        this.cdr.detectChanges();
      });
    }
  };

  constructor(
    private router: Router,
    private route: ActivatedRoute,
    private ngZone: NgZone,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit(): void {
    this.syncTablesFromOrders();
    if (this.route.snapshot.queryParamMap.get('view') === 'orders') {
      this.activeView = 'orders';
    }

    const savedUser = sessionStorage.getItem('user');
    if (savedUser) {
      try {
        const user = JSON.parse(savedUser);
        this.adminName = user.username || 'ADMIN';
      } catch {
        this.adminName = 'ADMIN';
      }
    }

    // Restore cached sales/income immediately on load so income displays right away
    this.restoreCachedState();
    this.restoreSalesHistory();
    void this.syncSalesHistory();

    window.addEventListener('storage', this.storageListener);
    void this.ensureMenuDataLoaded().then(() => {
      this.restoreCachedState();
      void this.fetchLiveOrders();
    });

    this.refreshTimer = setInterval(() => {
      if (!this.showScanModal && !this.scannedOrderPreview && !this.isUpdatingOrder) {
        void this.fetchLiveOrders();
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

  // --- Automatic Read-Only Table Occupancy (Tables 1 - 20) ---
// --- Automatic Read-Only Table Occupancy (Tables 1 - 20) ---
  // Table stays OCCUPIED while order is PREPARING or SERVED, and frees up only when COMPLETE is clicked
  private syncTablesFromOrders(): void {
    const occupiedTables = new Set<number>();
    const occupancyOrders = this.hasLoadedGlobalDashboardState
      ? this.liveOccupancyOrders
      : this.ordersList;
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
    this.updateStatsCounts();
    this.showTablesModal = true;
    this.cdr.detectChanges();
  }

  closeTablesModal(): void {
    this.showTablesModal = false;
    this.cdr.detectChanges();
  }

  async resetTableOccupancy(tableNumber: number): Promise<void> {
    if (!Number.isInteger(tableNumber) || tableNumber < 1 || tableNumber > this.TOTAL_TABLES ||
        this.isResettingTable !== null) return;
    if (!window.confirm(
      `Reset Table ${tableNumber}? This will cancel its active orders.`
    )) return;

    const token = this.getAdminSessionToken();
    if (!token) {
      this.occupancyResetError = 'Please sign out and sign in again as an admin to reset occupancy.';
      return;
    }

    this.isResettingTable = tableNumber;
    this.occupancyResetError = '';
    this.cdr.detectChanges();
    try {
      const response = await fetch(`/api/admin/tables/${tableNumber}/reset`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await this.readApiResponse(response, 'Table occupancy reset');
      const removedIds = new Set<number>(
        this.liveOccupancyOrders
          .filter(order => order.tableNumber === tableNumber)
          .map(order => order.id)
      );
      this.liveOccupancyOrders = this.liveOccupancyOrders.filter(
        order => order.tableNumber !== tableNumber
      );
      this.ordersList = this.ordersList.filter(order => order.tableNumber !== tableNumber);
      for (const id of removedIds) {
        this.acceptedOrderIds.delete(id);
        this.servedOrderIds.delete(id);
      }
      this.updateStatsCounts();
      this.saveCachedState();
      if (data?.cancelledCount === 0) void this.fetchLiveOrders();
    } catch (error) {
      console.error(`Could not reset occupancy for table ${tableNumber}:`, error);
      this.occupancyResetError = error instanceof Error
        ? error.message
        : 'Could not reset table occupancy. Please try again.';
    } finally {
      this.isResettingTable = null;
      this.cdr.detectChanges();
    }
  }

  get lastResetLabel(): string {
    if (!this.lastResetTimestamp) return 'Active Session';
    return 'Since ' + new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit'
    }).format(new Date(this.lastResetTimestamp));
  }

  private isAfterLastReset(rawDate: any): boolean {
    if (!this.lastResetTimestamp) return true;
    if (!rawDate) return true;
    const parsed = new Date(rawDate).getTime();
    if (isNaN(parsed)) return true;
    return parsed >= this.lastResetTimestamp;
  }

  openResetConfirmModal(): void {
    this.salesHistoryError = '';
    this.showResetConfirmModal = true;
    this.cdr.detectChanges();
  }

  closeResetConfirmModal(): void {
    this.showResetConfirmModal = false;
    this.cdr.detectChanges();
  }

  async confirmResetTodayProgress(): Promise<void> {
    if (this.isSavingSalesHistory || this.isLoadingSalesHistory) return;
    this.updateStatsCounts();
    const resetTimestamp = Date.now();
    const archivedPeriod: ArchivedSalesPeriod = {
      id: `${this.lastResetTimestamp || 'active'}-${resetTimestamp}`,
      startedAt: this.lastResetTimestamp || null,
      endedAt: resetTimestamp,
      totalOrders: this.totalOrders,
      totalItemsSold: this.totalItemsSold,
      incomeReceived: this.totalIncomeReceived,
      items: this.aggregatedSoldItems.map(item => ({
        name: item.name,
        quantity: item.quantity,
        income: item.income
      }))
    };
    this.isSavingSalesHistory = true;
    if (!await this.persistSalesHistory([archivedPeriod], resetTimestamp)) {
      this.isSavingSalesHistory = false;
      this.cdr.detectChanges();
      return;
    }

    this.salesHistory = [
      archivedPeriod,
      ...this.salesHistory.filter(period => period.id !== archivedPeriod.id)
    ];
    localStorage.removeItem(SALES_HISTORY_STORAGE_KEY);
    this.lastResetTimestamp = resetTimestamp;
    this.ordersList = [];
    this.acceptedOrderIds.clear();
    this.servedOrderIds.clear();
    this.completedOrderIds.clear();
    this.completedServedCount = 0;
    this.dailySalesRecords = [];
    this.updateStatsCounts();
    this.saveCachedState();
    this.showResetConfirmModal = false;
    this.showSalesModal = false;
    this.salesHistoryError = '';
    this.isSavingSalesHistory = false;
    this.cdr.detectChanges();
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

  get aggregatedSoldItems(): { name: string; quantity: number; income: number }[] {
    const map = new Map<string, { name: string; quantity: number; income: number }>();
    for (const record of this.dailySalesRecords) {
      for (const item of record.items) {
        const key = item.name.trim().toUpperCase();
        const existing = map.get(key);
        if (existing) {
          existing.quantity += item.quantity;
          existing.income += item.subtotal;
        } else {
          map.set(key, {
            name: item.name,
            quantity: item.quantity,
            income: item.subtotal
          });
        }
      }
    }
    return Array.from(map.values()).sort((a, b) => b.quantity - a.quantity);
  }

  get latestFirstSalesHistory(): ArchivedSalesPeriod[] {
    return [...this.salesHistory].sort((a, b) =>
      (b.startedAt ?? b.endedAt) - (a.startedAt ?? a.endedAt) || b.endedAt - a.endedAt
    );
  }

  openSalesModal(): void {
    this.showSalesModal = true;
    this.cdr.detectChanges();
  }

  closeSalesModal(): void {
    this.showSalesModal = false;
    this.cdr.detectChanges();
  }

  async openSalesHistoryModal(): Promise<void> {
    this.showSalesHistoryModal = true;
    this.cdr.detectChanges();
    await this.syncSalesHistory();
  }

  closeSalesHistoryModal(): void {
    this.showSalesHistoryModal = false;
    this.cdr.detectChanges();
  }

  openDeleteSalesPeriodConfirm(period: ArchivedSalesPeriod): void {
    if (!this.salesHistory.some(saved => saved.id === period.id)) return;
    this.salesHistoryError = '';
    this.salesHistoryPeriodToDelete = period;
    this.cdr.detectChanges();
  }

  closeDeleteSalesPeriodConfirm(): void {
    this.salesHistoryPeriodToDelete = null;
    this.salesHistoryError = '';
    this.cdr.detectChanges();
  }

  async confirmDeleteSalesPeriod(): Promise<void> {
    if (this.isSavingSalesHistory) return;
    this.salesHistoryError = '';
    const periodToDelete = this.salesHistoryPeriodToDelete;
    if (!periodToDelete) return;

    if (!this.salesHistory.some(period => period.id === periodToDelete.id)) {
      this.closeDeleteSalesPeriodConfirm();
      return;
    }
    this.isSavingSalesHistory = true;
    try {
      const token = this.getAdminSessionToken();
      if (!token) throw new Error('Please sign out and sign in again to delete sales history.');
      const response = await fetch(`/api/admin/sales-history/${encodeURIComponent(periodToDelete.id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` }
      });
      await this.readApiResponse(response, 'Sales history API');
      this.salesHistory = this.salesHistory.filter(period => period.id !== periodToDelete.id);
      this.salesHistoryPeriodToDelete = null;
    } catch (error) {
      console.error('Could not delete sales history:', error);
      this.salesHistoryError = error instanceof Error ? error.message : 'Could not delete sales history.';
    } finally {
      this.isSavingSalesHistory = false;
      this.cdr.detectChanges();
    }
  }

  formatSalesHistoryDate(timestamp: number | null): string {
    if (timestamp === null) return 'Start not recorded';
    const date = new Date(timestamp);
    if (!Number.isFinite(date.getTime())) return 'Unknown date';
    return new Intl.DateTimeFormat('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit'
    }).format(date);
  }

  private async persistSalesHistory(
    periods: ArchivedSalesPeriod[],
    resetTimestamp?: number
  ): Promise<boolean> {
    const token = this.getAdminSessionToken();
    if (!token) {
      this.salesHistoryError = 'Please sign out and sign in again to save sales history.';
      return false;
    }

    try {
      const response = await fetch('/api/admin/sales-history', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          periods,
          ...(resetTimestamp === undefined ? {} : { resetTimestamp })
        })
      });
      await this.readApiResponse(response, 'Sales history API');
      return true;
    } catch (error) {
      console.error('Could not save sales history:', error);
      this.salesHistoryError = error instanceof Error
        ? error.message
        : 'Sales history could not be saved. Your progress was not reset.';
      return false;
    }
  }

  private async syncSalesHistory(): Promise<void> {
    if (this.isLoadingSalesHistory) return;
    this.isLoadingSalesHistory = true;
    this.salesHistoryError = '';

    try {
      const token = this.getAdminSessionToken();
      if (!token) throw new Error('Please sign out and sign in again to view sales history.');

      const legacyRaw = localStorage.getItem(SALES_HISTORY_STORAGE_KEY);
      const legacyHistory = legacyRaw
        ? this.normalizeSalesHistory(JSON.parse(legacyRaw))
        : [];
      let history = await this.fetchSalesHistory(token);
      const knownIds = new Set(history.map(period => period.id));
      const periodsToImport = legacyHistory.filter(period => !knownIds.has(period.id));
      const legacyResetTimestamp = Math.max(0, ...legacyHistory.map(period => period.endedAt));
      for (let offset = 0; offset < periodsToImport.length; offset += 500) {
        const batch = periodsToImport.slice(offset, offset + 500);
        const isLastBatch = offset + batch.length >= periodsToImport.length;
        if (!await this.persistSalesHistory(batch, isLastBatch ? legacyResetTimestamp : undefined)) {
          throw new Error(this.salesHistoryError || 'Could not migrate browser sales history.');
        }
      }
      if (periodsToImport.length > 0) {
        history = await this.fetchSalesHistory(token);
      }

      this.salesHistory = history;
      if (legacyRaw !== null) localStorage.removeItem(SALES_HISTORY_STORAGE_KEY);
    } catch (error) {
      console.error('Could not sync sales history:', error);
      this.salesHistoryError = error instanceof Error
        ? error.message
        : 'Could not load sales history.';
    } finally {
      this.isLoadingSalesHistory = false;
      this.cdr.detectChanges();
    }
  }

  private async fetchSalesHistory(token: string): Promise<ArchivedSalesPeriod[]> {
    const response = await fetch('/api/admin/sales-history', {
      headers: { Authorization: `Bearer ${token}` }
    });
    const data = await this.readApiResponse(response, 'Sales history API');
    if (!Array.isArray(data?.history)) {
      throw new Error('Sales history API returned an invalid response.');
    }
    return this.normalizeSalesHistory(data.history);
  }

  private normalizeSalesHistory(periods: any): ArchivedSalesPeriod[] {
    if (!Array.isArray(periods)) throw new Error('Stored sales history is not a list.');
    return periods.flatMap((period: any): ArchivedSalesPeriod[] => {
      const endedAt = Number(period?.endedAt);
      if (!period || typeof period.id !== 'string' || !Number.isFinite(endedAt)) return [];

      const startedAt = period.startedAt === null ? null : Number(period.startedAt);
      const items = Array.isArray(period.items)
        ? period.items
            .filter((item: any) => item && typeof item.name === 'string')
            .map((item: any) => ({
              name: item.name,
              quantity: Math.max(0, Number(item.quantity) || 0),
              income: Math.max(0, Number(item.income) || 0)
            }))
        : [];

      return [{
        id: period.id,
        startedAt: startedAt !== null && Number.isFinite(startedAt) ? startedAt : null,
        endedAt,
        totalOrders: Math.max(0, Number(period.totalOrders) || 0),
        totalItemsSold: Math.max(0, Number(period.totalItemsSold) || 0),
        incomeReceived: Math.max(0, Number(period.incomeReceived) || 0),
        items
      }];
    });
  }

  private restoreSalesHistory(): void {
    try {
      const raw = localStorage.getItem(SALES_HISTORY_STORAGE_KEY);
      this.salesHistory = raw ? this.normalizeSalesHistory(JSON.parse(raw)) : [];
    } catch (error) {
      console.error('Could not restore sales history:', error);
      this.salesHistory = [];
    }
  }

  private normalizeNameKey(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  private getAdminSessionToken(): string {
    try {
      const user = JSON.parse(sessionStorage.getItem('user') || 'null');
      return String(user?.sessionToken || '');
    } catch (error) {
      console.error('Could not read the admin session:', error);
      return '';
    }
  }

  private parseLoyaltyMilestoneGoals(value: unknown): number[] | null {
    if (!Array.isArray(value) || value.length < 1 || value.length > 10) return null;
    const goals = value.map((goal: unknown) => Number(goal));
    if (goals.some(goal =>
      !Number.isFinite(goal) || goal <= 0 || goal > 100000 ||
      Math.abs(goal * 100 - Math.round(goal * 100)) >= 1e-8
    )) return null;
    if (new Set(goals.map(goal => Math.round(goal * 100))).size !== goals.length) return null;
    return goals.sort((first, second) => first - second);
  }

  async openLoyaltySettings(): Promise<void> {
    this.isMenuOpen = false;
    this.showLoyaltySettingsModal = true;
    this.isLoadingLoyaltySettings = true;
    this.loyaltySettingsLoaded = false;
    this.loyaltyMenuItems = [];
    this.loyaltySettingsError = '';
    this.loyaltySettingsSuccess = '';
    const token = this.getAdminSessionToken();
    if (!token) {
      this.loyaltySettingsError = 'Please sign out and sign in again to manage loyalty settings.';
      this.isLoadingLoyaltySettings = false;
      return;
    }

    try {
      const [menuResponse, settingsResponse] = await Promise.all([
        fetch('/api/menu-data'),
        fetch('/api/loyalty/settings', {
          headers: { Authorization: `Bearer ${token}` }
        })
      ]);
      const menuData = await this.readApiResponse(menuResponse, 'Menu data API');
      this.loyaltyMenuItems = (Array.isArray(menuData.items) ? menuData.items : []).map((item: any) => ({
        id: String(item.id),
        name: String(item.name || ''),
        isPointsEligible: item.isPointsEligible === true,
        pointsCost: Number(item.pointsCost) || 0
      }));
      const settings = await this.readApiResponse(settingsResponse, 'Loyalty settings API');
      const milestoneGoals = this.parseLoyaltyMilestoneGoals(settings.milestoneGoals);
      if (!milestoneGoals) {
        throw new Error('The running backend did not return configurable milestone goals. Restart backend\\server.js from this workspace, then reopen Loyalty Settings.');
      }
      this.loyaltyEarnPercentage = Number(settings.earnPercentage);
      this.loyaltyAppliesToAllItems = settings.applyToAllItems === true;
      this.loyaltyMilestoneGoals = milestoneGoals;
      this.loyaltySettingsLoaded = true;
    } catch (error) {
      console.error('Could not load loyalty settings:', error);
      this.loyaltySettingsError = error instanceof Error
        ? error.message
        : 'Could not load loyalty settings.';
    } finally {
      this.isLoadingLoyaltySettings = false;
      this.cdr.detectChanges();
    }
  }

  private async readApiResponse(response: Response, endpoint: string): Promise<any> {
    const body = await response.text();
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('json')) {
      if (response.status === 404) {
        throw new Error(`${endpoint} is missing on the running backend (HTTP 404). Restart backend\\server.js from this workspace.`);
      }
      throw new Error(`${endpoint} returned HTML instead of JSON (HTTP ${response.status}). Check the Angular API proxy and backend.`);
    }

    let data: any;
    try {
      data = JSON.parse(body);
    } catch {
      throw new Error(`${endpoint} returned invalid JSON.`);
    }
    if (!response.ok) {
      throw new Error(data?.message || `${endpoint} request failed (HTTP ${response.status}).`);
    }
    return data;
  }

  async saveLoyaltySettings(): Promise<void> {
    if (this.isSavingLoyaltySettings) return;
    const percentage = Number(this.loyaltyEarnPercentage);
    if (!Number.isFinite(percentage) || percentage < 0 || percentage > 100 ||
        Math.round(percentage * 100) !== percentage * 100) {
      this.loyaltySettingsError = 'Enter a percentage from 0 to 100, with up to two decimal places.';
      return;
    }
    const validPointValue = (value: number): boolean =>
      Number.isFinite(value) && value >= 0 && value <= 100000 &&
      Math.abs(value * 100 - Math.round(value * 100)) < 1e-8;
    if (this.loyaltyMilestoneGoals.length < 1 || this.loyaltyMilestoneGoals.length > 10 ||
        this.loyaltyMilestoneGoals.some(goal => !validPointValue(goal) || goal <= 0) ||
        new Set(this.loyaltyMilestoneGoals.map(goal => Math.round(goal * 100))).size !== this.loyaltyMilestoneGoals.length) {
      this.loyaltySettingsError = 'Add one to ten unique milestone goals greater than zero, with up to two decimal places.';
      return;
    }
    if (this.loyaltyMenuItems.some(item =>
      !validPointValue(Number(item.pointsCost))
    )) {
      this.loyaltySettingsError = 'Reward point costs must be between 0 and 100,000, with up to two decimal places.';
      return;
    }
    const token = this.getAdminSessionToken();
    if (!token) {
      this.loyaltySettingsError = 'Please sign out and sign in again to save loyalty settings.';
      return;
    }

    this.isSavingLoyaltySettings = true;
    this.loyaltySettingsError = '';
    this.loyaltySettingsSuccess = '';
    try {
      const response = await fetch('/api/loyalty/settings', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          earnPercentage: percentage,
          applyToAllItems: this.loyaltyAppliesToAllItems,
          milestoneGoals: this.loyaltyMilestoneGoals,
          items: this.loyaltyMenuItems.map(item => ({
            id: item.id,
            isPointsEligible: item.isPointsEligible,
            pointsCost: Number(item.pointsCost)
          }))
        })
      });
      const savedSettings = await this.readApiResponse(response, 'Loyalty settings API');
      const savedGoals = this.parseLoyaltyMilestoneGoals(savedSettings.milestoneGoals);
      const requestedGoals = this.loyaltyMilestoneGoals
        .map(goal => Math.round(goal * 100))
        .sort((first, second) => first - second);
      if (!savedGoals || savedGoals.length !== requestedGoals.length ||
          savedGoals.some((goal, index) => Math.round(goal * 100) !== requestedGoals[index])) {
        throw new Error('The running backend did not confirm the milestone goals. Restart backend\\server.js from this workspace, then try again.');
      }
      this.loyaltyMilestoneGoals = savedGoals;
      this.loyaltySettingsSuccess = 'Loyalty settings saved.';
    } catch (error) {
      console.error('Could not save loyalty settings:', error);
      this.loyaltySettingsError = error instanceof Error
        ? error.message
        : 'Could not save loyalty settings.';
    } finally {
      this.isSavingLoyaltySettings = false;
      this.cdr.detectChanges();
    }
  }

  addLoyaltyMilestoneGoal(): void {
    const goal = Number(this.newLoyaltyMilestoneGoal);
    if (!Number.isFinite(goal) || goal <= 0 || goal > 100000 ||
        Math.abs(goal * 100 - Math.round(goal * 100)) >= 1e-8) {
      this.loyaltySettingsError = 'Milestone goals must be greater than zero and have up to two decimal places.';
      return;
    }
    if (this.loyaltyMilestoneGoals.length >= 10) {
      this.loyaltySettingsError = 'You can configure up to ten milestone goals.';
      return;
    }
    if (this.loyaltyMilestoneGoals.some(existing => Math.round(existing * 100) === Math.round(goal * 100))) {
      this.loyaltySettingsError = 'That milestone goal already exists.';
      return;
    }
    this.loyaltyMilestoneGoals = [...this.loyaltyMilestoneGoals, Math.round(goal * 100) / 100]
      .sort((first, second) => first - second);
    this.newLoyaltyMilestoneGoal = null;
    this.loyaltySettingsError = '';
  }

  removeLoyaltyMilestoneGoal(goal: number): void {
    if (this.loyaltyMilestoneGoals.length <= 1) {
      this.loyaltySettingsError = 'At least one milestone goal is required.';
      return;
    }
    this.loyaltyMilestoneGoals = this.loyaltyMilestoneGoals.filter(existing => existing !== goal);
    this.loyaltySettingsError = '';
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

  private buildSalesRecordFromOrder(order: AdminOrder, completedAt?: string): DailySalesRecord {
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

  private updateStatsCounts(): void {
    this.syncTablesFromOrders();

    this.activeOrders = this.ordersList.length;
    this.preparingOrders = this.ordersList.filter(o => o.status === 'PREPARING').length;
    this.servedOrders = this.ordersList.filter(o => o.status === 'SERVED').length;
    this.completedOrders = Math.max(this.completedServedCount, this.dailySalesRecords.length);
    this.totalOrders = this.activeOrders + this.completedOrders;

    this.totalItemsSold = this.dailySalesRecords.reduce((sum, r) => sum + Number(r.itemsSold || 0), 0);
    this.totalIncomeReceived = this.dailySalesRecords.reduce((sum, r) => sum + Number(r.income || 0), 0);

    // Store occupancy reflects taken tables (active orders) out of 20
    this.storeOccupancy = Math.min(
      100,
      Math.round((this.occupiedTablesCount / this.TOTAL_TABLES) * 100)
    );
  }

  private saveCachedState(): void {
    const buildPayload = (includeImages: boolean) => ({
      lastResetTimestamp: this.lastResetTimestamp,
      orders: this.ordersList.map(o => ({
        ...o,
        items: o.items.map(i => ({
          ...i,
          image: includeImages ? i.image : (i.image && i.image.length < 2048 ? i.image : undefined)
        }))
      })),
      acceptedIds: Array.from(this.acceptedOrderIds),
      servedIds: Array.from(this.servedOrderIds),
      completedIds: Array.from(this.completedOrderIds),
      completedServedCount: this.completedServedCount,
      dailySalesRecords: this.dailySalesRecords,
      totalItemsSold: this.totalItemsSold,
      totalIncomeReceived: this.totalIncomeReceived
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
        this.ordersList = [];
        this.dailySalesRecords = [];
        this.completedServedCount = 0;
        this.updateStatsCounts();
        return;
      }

      const parsed = JSON.parse(raw);

      if (!this.hasLoadedGlobalDashboardState && typeof parsed?.lastResetTimestamp === 'number') {
        this.lastResetTimestamp = parsed.lastResetTimestamp;
      }
      if (Array.isArray(parsed?.acceptedIds)) {
        this.acceptedOrderIds = new Set<number>(parsed.acceptedIds.map(Number));
      }
      if (Array.isArray(parsed?.servedIds)) {
        this.servedOrderIds = new Set<number>(parsed.servedIds.map(Number));
      }
      if (Array.isArray(parsed?.completedIds)) {
        this.completedOrderIds = new Set<number>(parsed.completedIds.map(Number));
      }
      if (Array.isArray(parsed?.dailySalesRecords)) {
        this.dailySalesRecords = parsed.dailySalesRecords
          .filter((r: DailySalesRecord) => this.isAfterLastReset(r.completedAt))
          .map((r: DailySalesRecord) => {
            const repairedItems = Array.isArray(r.items)
              ? r.items.map(it => {
                  const qty = Number(it.quantity || 1);
                  const price = this.resolveItemPrice(it, it.name);
                  const subtotal = Number(it.subtotal) > 0 ? Number(it.subtotal) : qty * price;
                  return { ...it, quantity: qty, price, subtotal };
                })
              : [];
            const itemsSold = repairedItems.reduce((s, i) => s + i.quantity, 0) || Number(r.itemsSold || 0);
            const itemsIncome = repairedItems.reduce((s, i) => s + i.subtotal, 0);
            const income = Number(r.income) > 0 ? Number(r.income) : itemsIncome;
            return {
              ...r,
              items: repairedItems,
              itemsSold,
              income
            };
          });
      }
      if (Array.isArray(parsed?.orders)) {
        this.ordersList = parsed.orders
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
      }
      if (typeof parsed?.completedServedCount === 'number') {
        this.completedServedCount = parsed.completedServedCount;
      }

      this.updateStatsCounts();

      // Fallback if saved totals exist from prior session before itemized repair
      if (this.totalIncomeReceived === 0 && typeof parsed?.totalIncomeReceived === 'number' && parsed.totalIncomeReceived > 0) {
        this.totalIncomeReceived = parsed.totalIncomeReceived;
      }
      if (this.totalItemsSold === 0 && typeof parsed?.totalItemsSold === 'number' && parsed.totalItemsSold > 0) {
        this.totalItemsSold = parsed.totalItemsSold;
      }
    } catch {
      this.updateStatsCounts();
    }
  }

  toggleMenu(): void {
    this.isMenuOpen = !this.isMenuOpen;
    this.cdr.detectChanges();
  }

  openOrdersView(): void {
    this.activeView = 'orders';
    this.isMenuOpen = false;
    this.updateStatsCounts();
    this.cdr.detectChanges();
    void this.ensureMenuDataLoaded().then(() => {
      this.restoreCachedState();
      void this.fetchLiveOrders();
    });
  }

  backToStats(): void {
    this.scannedOrderPreview = null;
    this.activeView = 'stats';
    if (this.route.snapshot.queryParamMap.has('view')) {
      void this.router.navigate([], {
        queryParams: { view: null },
        queryParamsHandling: 'merge',
        replaceUrl: true
      });
    }
    this.updateStatsCounts();
    this.cdr.detectChanges();
  }

  // Only count & display orders recorded after the last manual reset
  async fetchLiveOrders(): Promise<void> {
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

      if (ordersRes.ok) {
        const data = await ordersRes.json();
        if (Array.isArray(data)) {
          const salesMap = new Map<number, DailySalesRecord>();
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
            .filter((order: AdminOrder | null): order is AdminOrder => order !== null);
          this.liveOccupancyOrders = activeServerOrders;

          const serverOrders = activeServerOrders
            .filter(order => this.isAfterLastReset(order.orderDate))
            .map(serverOrder => {
              if (serverOrder.status === 'SERVED') {
                return {
                  ...serverOrder,
                  status: 'SERVED' as const,
                  items: serverOrder.items.map(i => ({ ...i, isNew: false }))
                };
              }
              return serverOrder;
            });

          this.ordersList = serverOrders;
          this.acceptedOrderIds = new Set(serverOrders.map(order => order.id));
          this.servedOrderIds = new Set(
            serverOrders.filter(order => order.status === 'SERVED').map(order => order.id)
          );
        }
      }

      this.updateStatsCounts();
      this.saveCachedState();
      this.cdr.detectChanges();
    } catch (err) {
      console.warn('Could not load live orders from server:', err);
    }
  }

  // Step 1: Press SERVE -> marks order as SERVED and automatically sets table to UNOCCUPIED
  async markOrderServed(order: AdminOrder, event?: Event): Promise<void> {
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
      this.updateStatsCounts();
      this.saveCachedState();
    } catch (error) {
      console.error('Failed to mark order as SERVED:', error);
      this.orderActionError = error instanceof Error ? error.message : 'Could not mark order as served.';
    } finally {
      this.isUpdatingOrder = false;
      this.cdr.detectChanges();
    }
    if (this.orderActionError) void this.fetchLiveOrders();
  }

  // Step 2: Press COMPLETE -> removes from board, records items sold & income, persists across logouts
  async completeOrder(order: AdminOrder, event?: Event): Promise<void> {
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
      this.ordersList = this.ordersList.filter(existing => existing.id !== order.id);

      const newRecord = this.buildSalesRecordFromOrder(order);
      const existingIdx = this.dailySalesRecords.findIndex(record => record.orderId === order.id);
      if (existingIdx >= 0) this.dailySalesRecords[existingIdx] = newRecord;
      else this.dailySalesRecords.unshift(newRecord);

      this.completedServedCount = Math.max(this.completedOrderIds.size, this.dailySalesRecords.length);
      this.updateStatsCounts();
      this.saveCachedState();
    } catch (error) {
      console.error('Failed to mark order as COMPLETED:', error);
      this.orderActionError = error instanceof Error ? error.message : 'Could not complete order.';
    } finally {
      this.isUpdatingOrder = false;
      this.cdr.detectChanges();
    }
    if (this.orderActionError) void this.fetchLiveOrders();
  }

  // --- QR Scanner & Order Summary Flow ---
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
      const element = document.getElementById('admin-qr-reader');
      if (!element) {
        throw new Error('Scanner view is not ready. Please try again.');
      }

      if (!this.qrScanner) {
        this.qrScanner = new Html5Qrcode('admin-qr-reader');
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

  private normalizeOrder(raw: any): AdminOrder | null {
    if (!raw || typeof raw !== 'object') return null;

    const id = Number(raw.id ?? raw.order_id ?? raw.orderId);
    const orderCode = raw.orderCode ?? raw.order_code ?? raw.code;
    const tableNumber = Number(raw.tableNumber ?? raw.table_number ?? 0);
    const statusRaw = String(raw.status ?? 'PREPARING').toUpperCase();
    const status: 'PREPARING' | 'SERVED' = statusRaw === 'SERVED' ? 'SERVED' : 'PREPARING';
    const rawItems = Array.isArray(raw.items)
      ? raw.items
      : (typeof raw.items_json === 'string' ? this.safeParseJson(raw.items_json) : []);

    const items: AdminOrderItem[] = Array.isArray(rawItems)
      ? rawItems.map((item: any) => {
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
        })
      : [];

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
      let order: AdminOrder | null = null;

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
            order = (await this.fetchOrderByCode(normalized.orderCode)) || normalized;
          } else if (normalized?.id) {
            order = (await this.fetchOrderById(normalized.id)) || normalized;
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
      const confirmedOrder: AdminOrder = {
        ...preview,
        status: 'PREPARING',
        orderDate: new Date().toISOString(),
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
      this.updateStatsCounts();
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

  private async fetchOrderByCode(code: string): Promise<AdminOrder | null> {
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

  private async findOrderByCodeFallbacks(code: string): Promise<AdminOrder | null> {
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

  private async fetchOrderById(id: number): Promise<AdminOrder | null> {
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

  private upsertOrder(order: AdminOrder): void {
    const idx = this.ordersList.findIndex(o =>
      (order.orderCode && o.orderCode === order.orderCode) || o.id === order.id
    );
    if (idx >= 0) {
      this.ordersList[idx] = {
        ...this.ordersList[idx],
        ...order,
        items: order.items.length ? order.items : this.ordersList[idx].items
      };
    } else {
      this.ordersList = [order, ...this.ordersList];
    }
  }

  logout(): void {
    // Save current income, sales records, and progress state before logging out
    this.updateStatsCounts();
    this.saveCachedState();

    // Only clear auth session keys so saved income & daily sales remain intact
    sessionStorage.removeItem('user');
    localStorage.removeItem('user');
    localStorage.removeItem('token');
    localStorage.removeItem('authToken');
    localStorage.removeItem('role');

    window.location.href = '/';
  }

  goToMenuManagement(): void {
    this.saveCachedState();
    this.router.navigate(['/admin-menu-management']);
  }

  goToSystemAudit(): void {
    this.saveCachedState();
    this.router.navigate(['/system-audit']);
  }
}

