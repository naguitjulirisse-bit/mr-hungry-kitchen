import { Component, OnInit, OnDestroy, ChangeDetectorRef, NgZone } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import * as QRCode from 'qrcode';

const SHARED_ORDERS_STATE_KEY = 'mr_hungry_shared_accepted_orders_v1';
const QR_CODE_TTL_MS = 30 * 60 * 1000;

export interface CustomerSavedOrder {
  id?: number;
  orderCode: string;
  tableNumber: number;
  paymentMethod: 'CASH' | 'CASHLESS' | string;
  totalAmount: number;
  status: string;
  createdAt: string;
  expiresAt?: number;
  qrCodeDataUrl: string;
  paymentStatus?: string;
  paymentProvider?: 'INVOICE' | 'SESSION' | string;
  checkoutUrl?: string;
  items: {
    id: any;
    name: string;
    price: number;
    quantity: number;
    image?: string;
    isReward?: boolean;
    pointsEarned?: number;
    pointsCost?: number;
    rewardLabel?: string;
  }[];
}

interface CustomerTableStatus {
  tableNumber: number;
  occupied: boolean;
}

@Component({
  selector: 'app-customer-dashboard',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './customer-dashboard.html',
  styleUrl: './customer-dashboard.css'
})
export class CustomerDashboardComponent implements OnInit, OnDestroy {
  private readonly API_URL = '/api';
  readonly MIN_TABLE = 1;
  readonly MAX_TABLE = 20;
  readonly TOTAL_TABLES = 20;

  customerName = 'CUSTOMER';
  isGuestMode = sessionStorage.getItem('guestMode') === 'true';
  private userStorageId = 'guest';
  showSettingsMenu = false;
  showProfileModal = false;
  isSavingProfile = false;
  profileError = '';
  profileSuccess = '';
  private profileUserId: number | null = null;
  private profileSessionToken = '';
  profileForm = {
    username: '',
    email: '',
    contact: '',
    newPassword: '',
    confirmNewPassword: ''
  };
  showHelpModal = false;
  showNavMenu = false;
  isOrderListDrawerOpen = false;
  showStoreOccupancyModal = false;
  tablesList: CustomerTableStatus[] = Array.from({ length: 20 }, (_, index) => ({
    tableNumber: index + 1,
    occupied: false
  }));
  storeOccupancyError = '';
  
  activeView: 'main' | 'menu' | 'cart' | 'checkout' = this.isGuestMode ? 'menu' : 'main';

  menuItems: any[] = [
    { id: 1, name: 'CW SOLO 4PCS. (1 FLAVOR)', price: 115, category: 'CHICKEN WINGS', status: 'AVAILABLE', isNew: true, isPopular: false, isTopPick: false },
    { id: 2, name: 'CW SOLO 6PCS. (2 FLAVOR)', price: 165, category: 'CHICKEN WINGS', status: 'AVAILABLE', isNew: false, isPopular: true, isTopPick: true },
    { id: 3, name: 'CREAMY CARBONARA', price: 200, category: 'PASTA', status: 'AVAILABLE', isNew: false, isPopular: false, isTopPick: false },
    { id: 4, name: 'BEEF TAPA RICE', price: 150, category: 'RICE MEALS', status: 'AVAILABLE', isNew: true, isPopular: true, isTopPick: true },
    { id: 5, name: 'HOUSE ICED TEA', price: 50, category: 'DRINKS', status: 'AVAILABLE', isNew: false, isPopular: false, isTopPick: false }
  ];

  newDeals: any[] = [];
  cart: any[] = [];
  orderItems: any[] = [];
  private orderItemsWereSubmitted = false;

  // ==========================================
  // PAYMENT SELECTION, TABLE NUMBER (1-20) & QR GENERATOR STATE
  // ==========================================
  tableNumber: number | null = null;
  tableNumberError: string = '';
  orderType: 'DINE_IN' | 'TAKEOUT' = 'DINE_IN';
  showPaymentModal: boolean = false;
  paymentError = '';
  selectedPaymentMethod: 'CASH' | 'CASHLESS' | '' = '';
  showOccupiedTableConfirmation = false;
  pendingOccupiedTablePaymentMethod: 'CASH' | 'CASHLESS' | null = null;
  pendingOccupiedTableNumber: number | null = null;
  qrCodeDataUrl: string = '';
  generatedOrderCode: string = '';
  qrExpiresAt: number | null = null;
  qrNow = Date.now();
  qrModalTableNumber: number | null = null;
  showQrModal: boolean = false;
  isSubmittingOrder: boolean = false;
  qrSaveFeedback: string = '';

  // ==========================================
  // CUSTOMER SAVED ORDERS ("VIEW ORDERS") STATE
  // ==========================================
  savedOrders: CustomerSavedOrder[] = [];
  showMyOrdersModal: boolean = false;
  isLoadingMyOrders: boolean = false;
  paymentReturnMessage = '';
  showRewardsModal = false;
  loyaltyPoints = 0;
  loyaltyBalanceLoaded = false;
  loyaltyMilestonesLoaded = false;
  isLoadingLoyaltyPoints = false;
  isRedeemingReward = false;
  rewardError = '';
  rewardMessage = '';
  loyaltySettings = { earnPercentage: 10, applyToAllItems: true, milestoneGoals: [5, 10] };
  readonly rewardStampSlots = Array.from({ length: 10 }, (_, index) => index + 1);
  private qrExpirationInterval: number | null = null;
  private orderStatusRefreshInterval: number | null = null;
  private storeOccupancyRefreshInterval: number | null = null;
  private readonly paymentStatusChecks = new Set<string>();
  private readonly invoiceStatusPollingIntervals = new Map<string, number>();
  private readonly autoOpenPaidQrOrderCodes = new Set<string>();
  private readonly dismissedQrOrderCodes = new Set<string>();

  private storageListener = (event: StorageEvent): void => {
    if (event.key !== SHARED_ORDERS_STATE_KEY || !event.newValue) return;

    this.ngZone.run(() => {
      const statuses = this.getSharedOrderStatuses(event.newValue);
      this.applySavedOrderStatuses(statuses);
      this.cdr.detectChanges();
    });
  };

  get isValidTableNumber(): boolean {
    if (this.orderType === 'TAKEOUT') return true;
    const parsed = Number(this.tableNumber);
    return this.tableNumber !== null && Number.isInteger(parsed) && parsed >= this.MIN_TABLE && parsed <= this.MAX_TABLE;
  }

  get occupiedTablesCount(): number {
    return this.tablesList.filter(table => table.occupied).length;
  }

  get storeOccupancy(): number {
    return Math.round((this.occupiedTablesCount / this.TOTAL_TABLES) * 100);
  }

  private applyLiveStoreOccupancy(orders: any[]): void {
    const occupiedTables = new Set<number>();
    for (const order of orders) {
      const status = String(order?.status || '').trim().toUpperCase();
      const tableNumber = Number(order?.tableNumber ?? order?.table_number);
      if (['READY', 'PREPARING', 'SERVED'].includes(status) &&
          Number.isInteger(tableNumber) && tableNumber >= 1 && tableNumber <= this.TOTAL_TABLES) {
        occupiedTables.add(tableNumber);
      }
    }

    this.tablesList = Array.from({ length: this.TOTAL_TABLES }, (_, index) => ({
      tableNumber: index + 1,
      occupied: occupiedTables.has(index + 1)
    }));
    this.storeOccupancyError = '';
  }

  refreshStoreOccupancy(): void {
    this.http.get<any[]>(`${this.API_URL}/orders`).subscribe({
      next: orders => this.ngZone.run(() => {
        if (!Array.isArray(orders)) {
          this.storeOccupancyError = 'Live store occupancy is temporarily unavailable.';
          this.cdr.detectChanges();
          return;
        }
        this.applyLiveStoreOccupancy(orders);
        this.cdr.detectChanges();
      }),
      error: error => this.ngZone.run(() => {
        console.error('Could not refresh store occupancy:', error);
        this.storeOccupancyError = 'Live store occupancy is temporarily unavailable.';
        this.cdr.detectChanges();
      })
    });
  }

  openStoreOccupancyModal(): void {
    this.refreshStoreOccupancy();
    this.showStoreOccupancyModal = true;
    this.cdr.detectChanges();
  }

  closeStoreOccupancyModal(): void {
    this.showStoreOccupancyModal = false;
    this.cdr.detectChanges();
  }

  getOrderLocationLabel(tableNumber: number | null | undefined): string {
    const parsed = Number(tableNumber);
    return Number.isFinite(parsed) && parsed > 0
      ? `DINE IN • TABLE #${parsed}`
      : 'TAKEOUT';
  }

  selectOrderType(orderType: 'DINE_IN' | 'TAKEOUT'): void {
    this.orderType = orderType;
    this.tableNumberError = '';
  }

  cancelOccupiedTableConfirmation(): void {
    this.showOccupiedTableConfirmation = false;
    this.pendingOccupiedTablePaymentMethod = null;
    this.pendingOccupiedTableNumber = null;
  }

  async confirmOccupiedTable(): Promise<void> {
    const method = this.pendingOccupiedTablePaymentMethod;
    const tableNumber = this.pendingOccupiedTableNumber;
    this.cancelOccupiedTableConfirmation();

    if (!method || tableNumber === null ||
        this.orderType !== 'DINE_IN' || Number(this.tableNumber) !== tableNumber) {
      return;
    }
    await this.selectPaymentAndGenerateQR(method, tableNumber);
  }

  onTableNumberInput(event: Event): void {
    const input = event.target as HTMLInputElement;
    const digitsOnly = input.value.replace(/[^0-9]/g, '');

    if (!digitsOnly) {
      this.tableNumber = null;
      this.tableNumberError = '';
      return;
    }

    let parsed = parseInt(digitsOnly, 10);
    if (parsed < this.MIN_TABLE) {
      parsed = this.MIN_TABLE;
      this.tableNumberError = `Table number must be between ${this.MIN_TABLE} and ${this.MAX_TABLE}.`;
    } else if (parsed > this.MAX_TABLE) {
      parsed = this.MAX_TABLE;
      this.tableNumberError = `Only Tables ${this.MIN_TABLE} to ${this.MAX_TABLE} are available.`;
    } else {
      this.tableNumberError = '';
    }

    this.tableNumber = parsed;
    input.value = String(parsed);
  }

  // ==========================================
  // PER-ACCOUNT CART & ORDERS STORAGE HELPERS
  // ==========================================
  private getCartStorageKey(): string {
    return `mr_hungry_customer_cart_${this.userStorageId}`;
  }

  private getOrdersStorageKey(): string {
    return `mr_hungry_customer_orders_${this.userStorageId}`;
  }

  private saveCustomerOrdersHistory(): void {
    try {
      const trimmed = this.savedOrders.slice(0, 30).map(order => ({
        ...order,
        items: order.items.map(it => ({
          ...it,
          image: typeof it.image === 'string' && it.image.length < 2048 ? it.image : undefined
        }))
      }));
      localStorage.setItem(this.getOrdersStorageKey(), JSON.stringify(trimmed));
    } catch {
      // ignore storage quota errors
    }
  }

  private restoreCustomerOrdersHistory(): void {
    try {
      const raw = localStorage.getItem(this.getOrdersStorageKey());
      if (!raw) {
        this.savedOrders = [];
        return;
      }
      const parsed = JSON.parse(raw);
      this.savedOrders = Array.isArray(parsed) ? parsed : [];
    } catch {
      this.savedOrders = [];
    }
  }

  private saveCustomerCartState(): void {
    try {
      const payload = {
        cart: this.cart.map(item => ({
          ...item,
          image: typeof item?.image === 'string' && item.image.length < 2048 ? item.image : undefined
        })),
        orderItemsSubmitted: this.orderItemsWereSubmitted,
        orderItems: this.orderItems.map(entry => ({
          quantity: entry.quantity,
          item: {
            ...entry.item,
            image: typeof entry.item?.image === 'string' && entry.item.image.length < 2048 ? entry.item.image : undefined
          }
        }))
      };
      localStorage.setItem(this.getCartStorageKey(), JSON.stringify(payload));
    } catch {
      // ignore storage quota errors
    }
  }

  private restoreCustomerCartState(): void {
    try {
      const raw = localStorage.getItem(this.getCartStorageKey());
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.cart)) {
        this.cart = this.normalizeCartItems(parsed.cart);
      }
      const restoredOrderItems = Array.isArray(parsed?.orderItems) ? parsed.orderItems : [];
      this.orderItemsWereSubmitted = parsed?.orderItemsSubmitted === true;
      this.orderItems = this.orderItemsWereSubmitted ? [] : restoredOrderItems;
      this.saveCustomerCartState();
    } catch {
      // ignore malformed saved cart
    }
  }

  private areSameMenuItems(first: any, second: any): boolean {
    if (Boolean(first?.isReward) !== Boolean(second?.isReward)) return false;
    if (first?.id != null && second?.id != null) {
      return String(first.id) === String(second.id);
    }

    return String(first?.name || '').trim().toLowerCase() === String(second?.name || '').trim().toLowerCase() &&
      Number(first?.price) === Number(second?.price);
  }

  private normalizeCartItems(items: any[]): any[] {
    const normalized: any[] = [];

    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const quantity = Math.max(1, Math.floor(Number(item.quantity) || 1));
      const existing = normalized.find(entry => this.areSameMenuItems(entry, item));
      if (existing) {
        existing.quantity += quantity;
      } else {
        normalized.push({ ...item, quantity });
      }
    }

    return normalized;
  }

  private syncSavedCartWithLiveMenu(): void {
    if (!this.menuItems.length) return;
    const menuMap = new Map<string, any>(this.menuItems.map(m => [String(m.id), m]));

    if (this.cart.length > 0) {
      this.cart = this.normalizeCartItems(this.cart.map(c => {
        const live = menuMap.get(String(c.id));
        return live ? { ...live, quantity: c.quantity } : c;
      }));
    }

    if (this.orderItems.length > 0) {
      this.orderItems = this.orderItems.map(entry => {
        const live = menuMap.get(String(entry.item?.id));
        return live && !entry.item?.isReward ? { ...entry, item: { ...live } } : entry;
      });
    }

    this.saveCustomerCartState();
  }

  private isConfirmedOrderStatus(status: unknown): boolean {
    return ['PREPARING', 'READY', 'SERVED', 'COMPLETED'].includes(String(status || '').toUpperCase());
  }

  private getSharedOrderStatuses(rawState: string | null): Map<string, string> {
    const statuses = new Map<string, string>();
    if (!rawState) return statuses;

    try {
      const state = JSON.parse(rawState);
      for (const order of Array.isArray(state?.orders) ? state.orders : []) {
        const code = String(order?.orderCode ?? order?.order_code ?? '').trim().toUpperCase();
        const status = String(order?.status || '').trim().toUpperCase();
        if (code && this.isConfirmedOrderStatus(status)) statuses.set(code, status);
      }

      for (const record of Array.isArray(state?.dailySalesRecords) ? state.dailySalesRecords : []) {
        const code = String(record?.orderCode ?? record?.order_code ?? '').trim().toUpperCase();
        if (code) statuses.set(code, 'COMPLETED');
      }

      const completedIds = new Set(
        (Array.isArray(state?.completedIds) ? state.completedIds : []).map((id: unknown) => String(id))
      );
      for (const order of this.savedOrders) {
        if (order.id != null && completedIds.has(String(order.id))) {
          statuses.set(order.orderCode.trim().toUpperCase(), 'COMPLETED');
        }
      }
    } catch (error) {
      console.warn('Could not read shared order status:', error);
    }

    return statuses;
  }

  private applySavedOrderStatuses(statuses: Map<string, string>): void {
    if (statuses.size === 0) return;

    let updated = false;
    this.savedOrders = this.savedOrders.map(order => {
      const status = statuses.get(order.orderCode.trim().toUpperCase());
      if (!status) return order;

      const qrUnavailable = status === 'COMPLETED' || status === 'CANCELLED';
      if (order.status === status && (!qrUnavailable || !order.qrCodeDataUrl)) return order;
      updated = true;
      return {
        ...order,
        status,
        qrCodeDataUrl: qrUnavailable ? '' : order.qrCodeDataUrl
      };
    });

    const currentStatus = statuses.get(this.generatedOrderCode.trim().toUpperCase());
    if (currentStatus === 'COMPLETED' || currentStatus === 'CANCELLED') this.hideCurrentQr();
    if (updated) this.saveCustomerOrdersHistory();
  }

  private getQrExpiryTime(order: CustomerSavedOrder): number {
    const createdAt = new Date(order.createdAt).getTime();
    if (Number.isFinite(createdAt)) return createdAt + QR_CODE_TTL_MS;

    const explicitExpiry = Number(order.expiresAt);
    return Number.isFinite(explicitExpiry) && explicitExpiry > 0 ? explicitExpiry : 0;
  }

  isQrExpired(order: CustomerSavedOrder): boolean {
    return this.qrNow >= this.getQrExpiryTime(order);
  }

  isOrderCompleted(order: CustomerSavedOrder): boolean {
    return String(order.status || '').trim().toUpperCase() === 'COMPLETED';
  }

  isOrderCancelled(order: CustomerSavedOrder): boolean {
    return String(order.status || '').trim().toUpperCase() === 'CANCELLED';
  }

  shouldShowOrderStatus(order: CustomerSavedOrder): boolean {
    return !(
      this.isQrExpired(order) &&
      String(order.status || '').trim().toUpperCase() === 'PENDING SCAN'
    );
  }

  getOrderStatusLabel(status: string): string {
    const normalizedStatus = String(status || '').trim().toUpperCase();
    return normalizedStatus === 'READY' || normalizedStatus === 'PREPARING'
      ? 'CONFIRMED'
      : normalizedStatus;
  }

  isQrAvailable(order: CustomerSavedOrder): boolean {
    const paymentIsRequired = String(order.paymentMethod || '').toUpperCase() === 'CASHLESS';
    const paymentIsConfirmed = String(order.paymentStatus || '').toUpperCase() === 'PAID';
    return !this.isOrderCompleted(order) &&
      !this.isOrderCancelled(order) &&
      (!paymentIsRequired || paymentIsConfirmed) &&
      !this.isQrExpired(order);
  }

  getQrCountdown(order: CustomerSavedOrder): string {
    const seconds = Math.max(0, Math.ceil((this.getQrExpiryTime(order) - this.qrNow) / 1000));
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  }

  getActiveQrCountdown(): string {
    if (this.qrExpiresAt === null) return '';
    const seconds = Math.max(0, Math.ceil((this.qrExpiresAt - this.qrNow) / 1000));
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  }

  private hideCurrentQr(): void {
    this.showQrModal = false;
    this.qrCodeDataUrl = '';
    this.generatedOrderCode = '';
    this.qrExpiresAt = null;
    this.qrSaveFeedback = '';
  }

  private removeUnavailableQrCodes(): void {
    let updated = false;
    this.savedOrders = this.savedOrders.map(order => {
      if (this.isQrAvailable(order) || !order.qrCodeDataUrl) return order;
      updated = true;
      return { ...order, qrCodeDataUrl: '' };
    });

    if (this.showQrModal && this.qrExpiresAt !== null && this.qrNow >= this.qrExpiresAt) {
      this.hideCurrentQr();
    }
    if (updated) this.saveCustomerOrdersHistory();
  }

  deleteExpiredOrder(order: CustomerSavedOrder): void {
    if (!this.isQrExpired(order)) return;

    const orderCode = order.orderCode.trim().toUpperCase();
    this.savedOrders = this.savedOrders.filter(
      saved => saved.orderCode.trim().toUpperCase() !== orderCode
    );
    if (this.generatedOrderCode.trim().toUpperCase() === orderCode) this.hideCurrentQr();
    this.saveCustomerOrdersHistory();
  }

  // ==========================================
  // CART & ORDER LIST LOGIC
  // ==========================================
  addToCart(item: any) {
    if (this.isGuestMode) {
      this.returnToLogin();
      return;
    }
    if (item.status === 'UNAVAILABLE') return;
    const existingItem = this.cart.find(cartItem => this.areSameMenuItems(cartItem, item));
    if (existingItem) {
      existingItem.quantity = Math.max(1, Math.floor(Number(existingItem.quantity) || 1)) + 1;
    } else {
      this.cart.push({ ...item, quantity: 1 });
    }
    this.saveCustomerCartState();
    this.closeItemModal();
  }

  addToOrder(item: any, quantity: number = 1) {
    if (this.isGuestMode) {
      this.returnToLogin();
      return;
    }
    if (item.status === 'UNAVAILABLE') return;
    this.orderItemsWereSubmitted = false;
    const quantityToAdd = Math.max(1, Math.floor(Number(quantity) || 1));
    const existingItem = this.orderItems.find(c => this.areSameMenuItems(c.item, item));
    if (existingItem) {
      existingItem.quantity += quantityToAdd;
    } else {
      this.orderItems.push({ item: { ...item }, quantity: quantityToAdd });
    }
    this.saveCustomerCartState();
    this.isOrderListDrawerOpen = true;
    this.closeItemModal();
  }

  increaseCartQuantity(cartItem: any): void {
    cartItem.quantity = Math.max(1, Math.floor(Number(cartItem.quantity) || 1)) + 1;
    this.saveCustomerCartState();
  }

  decreaseCartQuantity(cartItem: any): void {
    const quantity = Math.max(1, Math.floor(Number(cartItem.quantity) || 1));
    if (quantity > 1) {
      cartItem.quantity = quantity - 1;
      this.saveCustomerCartState();
    } else {
      this.removeFromCart(cartItem);
    }
  }

  removeFromCart(cartItem: any) {
    this.cart = this.cart.filter(c => c !== cartItem);
    this.saveCustomerCartState();
  }

  increaseQty(orderItem: any) {
    this.orderItemsWereSubmitted = false;
    orderItem.quantity++;
    this.saveCustomerCartState();
  }

  decreaseQty(orderItem: any) {
    if (orderItem.quantity > 1) {
      this.orderItemsWereSubmitted = false;
      orderItem.quantity--;
      this.saveCustomerCartState();
    } else {
      this.removeFromOrder(orderItem);
    }
  }

  removeFromOrder(orderItem: any) {
    this.orderItemsWereSubmitted = false;
    this.orderItems = this.orderItems.filter(c => c !== orderItem);
    this.saveCustomerCartState();
  }

  get cartTotal() {
    return this.orderItems.reduce((total, c) => total + (c.item.price * c.quantity), 0);
  }

  get estimatedPointsToEarn(): number {
    const qualifyingSpendCents = this.orderItems.reduce((total, entry) => {
      const item = entry.item;
      const qualifies = !item?.isReward &&
        (this.loyaltySettings.applyToAllItems || item?.isPointsEligible === true);
      return qualifies
        ? total + Math.round((Number(item.price) || 0) * 100) * (Number(entry.quantity) || 0)
        : total;
    }, 0);
    const percentageBasisPoints = Math.round(this.loyaltySettings.earnPercentage * 100);
    return Math.round((qualifyingSpendCents * percentageBasisPoints) / 10000) / 100;
  }

  get rewardMilestones(): number[] {
    return this.loyaltySettings.milestoneGoals;
  }

  applyLoyaltySettings(settings: any): boolean {
    const goals = Array.isArray(settings?.milestoneGoals)
      ? settings.milestoneGoals.map((goal: unknown) => Number(goal))
      : [];
    const validGoals = goals.length >= 1 && goals.length <= 10 &&
      goals.every((goal: number) =>
        Number.isFinite(goal) && goal > 0 && goal <= 100000 &&
        Math.abs(goal * 100 - Math.round(goal * 100)) < 1e-8
      ) &&
      new Set(goals.map((goal: number) => Math.round(goal * 100))).size === goals.length;

    this.loyaltySettings = {
      earnPercentage: Number(settings?.earnPercentage) || 0,
      applyToAllItems: settings?.applyToAllItems === true,
      milestoneGoals: validGoals ? goals.sort((first: number, second: number) => first - second) : []
    };
    this.loyaltyMilestonesLoaded = validGoals;
    return validGoals;
  }

  private async refreshLoyaltySettings(): Promise<void> {
    this.loyaltyMilestonesLoaded = false;
    try {
      const data = await firstValueFrom(this.http.get<any>(`${this.API_URL}/menu-data`));
      if (!this.applyLoyaltySettings(data?.loyaltySettings)) {
        console.warn('The server did not return valid customer loyalty milestone goals.');
      }
    } catch (error) {
      console.warn('Could not refresh customer loyalty milestone goals:', error);
    } finally {
      this.cdr.detectChanges();
    }
  }

  isItemEligibleForPoints(item: any): boolean {
    return !item?.isReward &&
      (this.loyaltySettings.applyToAllItems || item?.isPointsEligible === true);
  }

  estimatePointsForItem(item: any, quantity = 1): number {
    if (!this.isItemEligibleForPoints(item)) return 0;
    const spendCents = Math.round((Number(item?.price) || 0) * 100) * Math.max(1, Number(quantity) || 1);
    return Math.round((spendCents * Math.round(this.loyaltySettings.earnPercentage * 100)) / 10000) / 100;
  }

  get rewardItems(): any[] {
    return this.menuItems.filter(item =>
      Number(item.pointsCost) > 0 && item.status !== 'UNAVAILABLE'
    );
  }

  get pendingRewardPointsCost(): number {
    const points = this.orderItems.reduce((total, entry) =>
      total + (entry.item?.isReward ? Number(entry.item.pointsCost || 0) * Number(entry.quantity || 0) : 0), 0);
    return Math.round(points * 100) / 100;
  }

  canRedeemReward(item: any): boolean {
    return this.loyaltyBalanceLoaded &&
      Math.round((this.loyaltyPoints - this.pendingRewardPointsCost) * 100) >=
        Math.round(Number(item.pointsCost || 0) * 100);
  }

  openRewardsModal(): void {
    this.showNavMenu = false;
    this.showSettingsMenu = false;
    this.rewardError = '';
    this.rewardMessage = '';
    this.showRewardsModal = true;
    void this.refreshLoyaltySettings();
    void this.loadLoyaltyBalance();
  }

  closeRewardsModal(): void {
    this.showRewardsModal = false;
    this.rewardError = '';
  }

  getMilestoneProgress(goal: number): number {
    return Math.min(Math.round(this.loyaltyPoints * 100) / 100, goal);
  }

  getMilestoneRemaining(goal: number): number {
    return Math.max(0, Math.round((goal - this.loyaltyPoints) * 100) / 100);
  }

  isMilestoneStampFilled(goal: number, stamp: number): boolean {
    return this.loyaltyPoints >= (goal * stamp) / this.getMilestoneStampCount(goal);
  }

  getMilestoneStampCount(goal: number): number {
    return Math.min(this.rewardStampSlots.length, Math.max(1, Math.ceil(goal)));
  }

  async loadLoyaltyBalance(): Promise<void> {
    if (this.isGuestMode || this.isLoadingLoyaltyPoints) return;
    const sessionToken = this.getCustomerSessionToken();
    if (!sessionToken) {
      this.rewardError = 'Please sign out and sign in again to view your points.';
      return;
    }

    this.isLoadingLoyaltyPoints = true;
    this.rewardError = '';
    try {
      const response = await firstValueFrom(this.http.get<any>(
        `${this.API_URL}/loyalty/balance`,
        { headers: { Authorization: `Bearer ${sessionToken}` } }
      ));
      this.loyaltyPoints = Math.round((Number(response?.pointsBalance) || 0) * 100) / 100;
      this.loyaltyBalanceLoaded = true;
    } catch (error: any) {
      this.loyaltyBalanceLoaded = false;
      this.rewardError = Number(error?.status) === 404
        ? 'The rewards API is missing on the running backend (HTTP 404). Restart backend/server.js from this workspace, then sign in again.'
        : error?.error?.message || 'Could not load your points. Please try again.';
    } finally {
      this.isLoadingLoyaltyPoints = false;
      this.cdr.detectChanges();
    }
  }

  async redeemReward(item: any): Promise<void> {
    if (this.isRedeemingReward || !this.canRedeemReward(item)) return;
    const sessionToken = this.getCustomerSessionToken();
    if (!sessionToken) {
      this.rewardError = 'Please sign out and sign in again to redeem a reward.';
      return;
    }

    this.isRedeemingReward = true;
    this.rewardError = '';
    this.rewardMessage = '';
    try {
      const response = await firstValueFrom(this.http.post<any>(
        `${this.API_URL}/loyalty/redeem`,
        { productId: item.id },
        { headers: { Authorization: `Bearer ${sessionToken}` } }
      ));
      if (!response?.item?.isReward || Number(response.item.price) !== 0) {
        throw new Error('The server returned an invalid reward item.');
      }

      this.addToOrder(response.item);
      this.rewardMessage = `${response.item.name} added to your order as a free reward. Points are used when a cash order is accepted or online payment is confirmed.`;
    } catch (error: any) {
      this.rewardError = error?.error?.message || error?.message || 'Could not redeem this reward. Please try again.';
    } finally {
      this.isRedeemingReward = false;
      this.cdr.detectChanges();
    }
  }

  // ==========================================
  // STEP 1: OPEN PAYMENT & TABLE NUMBER MODAL
  // ==========================================
  openPaymentModal(): void {
    if (this.orderItems.length === 0) return;
    this.tableNumberError = '';
    this.paymentError = '';
    this.showPaymentModal = true;
  }

  closePaymentModal(): void {
    this.tableNumberError = '';
    this.paymentError = '';
    this.cancelOccupiedTableConfirmation();
    this.showPaymentModal = false;
  }

  private getCustomerSessionToken(): string {
    try {
      const user = JSON.parse(sessionStorage.getItem('user') || 'null');
      return String(user?.sessionToken || '');
    } catch (error) {
      console.error('Could not read the customer session:', error);
      return '';
    }
  }

  private refreshCustomerSessionActivity(): void {
    try {
      const rawUser = sessionStorage.getItem('user');
      if (!rawUser) return;

      const user = JSON.parse(rawUser);
      if (!user || typeof user !== 'object' || !user.sessionToken) return;

      sessionStorage.setItem('user', JSON.stringify({
        ...user,
        lastActivityAt: Date.now()
      }));
    } catch (error) {
      console.error('Could not refresh the customer session before hosted checkout:', error);
    }
  }

  private getApiErrorMessage(error: unknown, fallback: string): string {
    if (typeof error !== 'object' || error === null) return fallback;
    if ('error' in error) {
      const backendError = error.error;
      if (typeof backendError === 'object' && backendError !== null &&
          'message' in backendError && typeof backendError.message === 'string') {
        return backendError.message;
      }
    }
    if ('message' in error && typeof error.message === 'string') return error.message;
    return fallback;
  }

  private getTrustedXenditCheckoutUrl(rawUrl: unknown): string | null {
    try {
      const url = new URL(String(rawUrl || ''));
      const trustedHost = ['xen.to', 'dev.xen.to'].includes(url.hostname) ||
        url.hostname.endsWith('.xendit.co');
      return url.protocol === 'https:' && trustedHost ? url.toString() : null;
    } catch {
      return null;
    }
  }

  private async startHostedCheckout(
    payload: any,
    formattedItems: CustomerSavedOrder['items'],
    parsedTable: number,
    createdAt: number,
    expiresAt: number,
    returnToOrdersOnError = false
  ): Promise<void> {
    const sessionToken = this.getCustomerSessionToken();
    if (!sessionToken) {
      const message = 'Please sign out and sign in again before paying online.';
      if (returnToOrdersOnError) {
        this.paymentReturnMessage = message;
        this.showMyOrdersModal = true;
      } else {
        this.paymentError = message;
        this.showPaymentModal = true;
      }
      this.isSubmittingOrder = false;
      return;
    }

    try {
      const response = await firstValueFrom(this.http.post<any>(
        `${this.API_URL}/payments/xendit/create-invoice`,
        payload,
        {
          headers: {
            Authorization: `Bearer ${sessionToken}`,
            'X-Frontend-Origin': window.location.origin
          }
        }
      ));
      const invoiceUrl = this.getTrustedXenditCheckoutUrl(response?.invoice_url);
      if (!invoiceUrl || !response?.invoice_id) {
        throw new Error('Xendit returned an invalid invoice link.');
      }

      const orderCode = String(response.order_code || payload.order_code).trim().toUpperCase();
      const savedRecord: CustomerSavedOrder = {
        id: response.order_id,
        orderCode,
        tableNumber: parsedTable,
        paymentMethod: 'CASHLESS',
        totalAmount: Number(response.total_amount),
        status: 'PAYMENT PENDING',
        paymentStatus: 'PENDING',
        paymentProvider: 'INVOICE',
        checkoutUrl: invoiceUrl,
        createdAt: new Date(createdAt).toISOString(),
        expiresAt,
        qrCodeDataUrl: '',
        items: Array.isArray(response.items) ? response.items : formattedItems
      };
      this.savedOrders = [
        savedRecord,
        ...this.savedOrders.filter(order => order.orderCode !== orderCode)
      ];
      this.saveCustomerOrdersHistory();
      this.paymentReturnMessage = 'Continue to checkout. Your cashier QR will appear here after payment is confirmed.';
      this.showMyOrdersModal = true;
      this.isSubmittingOrder = false;
      this.cdr.detectChanges();
      this.refreshCustomerSessionActivity();
      window.location.assign(invoiceUrl);
    } catch (error: any) {
      console.error('Could not create Xendit checkout:', error);
      const message = error?.error?.message || error?.message || 'Could not start online payment. Please try again.';
      if (returnToOrdersOnError) {
        this.paymentReturnMessage = message;
        this.showMyOrdersModal = true;
      } else {
        this.paymentError = message;
        this.showPaymentModal = true;
      }
      this.isSubmittingOrder = false;
      this.cdr.detectChanges();
    }
  }

  // ==========================================
  // STEP 2: VALIDATE TABLE # (1-20) & PAYMENT -> GENERATE & STORE QR CODE
  // ==========================================
  async selectPaymentAndGenerateQR(
    method: 'CASH' | 'CASHLESS',
    confirmedOccupiedTableNumber: number | null = null
  ): Promise<void> {
    if (this.orderItems.length === 0 || this.isSubmittingOrder) return;

    const parsedTable = this.orderType === 'TAKEOUT' ? 0 : Number(this.tableNumber);
    if (this.orderType === 'DINE_IN' && !this.isValidTableNumber) {
      this.tableNumberError = `Please enter a valid table number (${this.MIN_TABLE}–${this.MAX_TABLE}).`;
      return;
    }

    const selectedTableIsOccupied = this.orderType === 'DINE_IN' &&
      this.tablesList.some(table => table.tableNumber === parsedTable && table.occupied);
    if (selectedTableIsOccupied && confirmedOccupiedTableNumber !== parsedTable) {
      this.pendingOccupiedTablePaymentMethod = method;
      this.pendingOccupiedTableNumber = parsedTable;
      this.showOccupiedTableConfirmation = true;
      return;
    }

    this.tableNumberError = '';
    this.paymentError = '';
    this.selectedPaymentMethod = method;
    this.showPaymentModal = false;
    this.isSubmittingOrder = true;

    const codeSuffix = Math.random().toString(36).slice(2, 8).padEnd(6, '0').toUpperCase();
    const orderCode = `ORD-${codeSuffix}`;
    const qrCreatedAt = Date.now();
    const expiresAt = qrCreatedAt + QR_CODE_TTL_MS;
    const totalSnapshot = this.cartTotal;
    if (!Number.isFinite(totalSnapshot) || totalSnapshot < 0 ||
        (method === 'CASHLESS' && totalSnapshot === 0)) {
      this.paymentError = method === 'CASHLESS'
        ? 'Online payment requires a total greater than ₱0.00. Choose cash for free reward orders.'
        : 'Your order total is invalid. Please refresh the menu and add the items again.';
      this.showPaymentModal = true;
      this.isSubmittingOrder = false;
      return;
    }

    const formattedItems = this.orderItems.map(entry => ({
      id: entry.item.id,
      name: entry.item.name,
      price: entry.item.price,
      image: entry.item.image || '',
      isNew: entry.item.isNew || false,
      isReward: entry.item.isReward === true,
      pointsEarned: entry.item.pointsEarned || 0,
      pointsCost: entry.item.pointsCost || 0,
      rewardLabel: entry.item.rewardLabel || '',
      quantity: entry.quantity
    }));

    const payload = {
      order_code: orderCode,
      table_number: parsedTable,
      items: formattedItems,
      total_amount: totalSnapshot,
      payment_method: method
    };

    if (method === 'CASHLESS') {
      await this.startHostedCheckout(
        payload,
        formattedItems,
        parsedTable,
        qrCreatedAt,
        expiresAt
      );
      return;
    }

    const sessionToken = this.getCustomerSessionToken();
    if (!sessionToken) {
      this.paymentError = 'Please sign out and sign in again before placing an order.';
      this.showPaymentModal = true;
      this.isSubmittingOrder = false;
      return;
    }
    const orderRequest = firstValueFrom(this.http.post<any>(
      `${this.API_URL}/orders`,
      payload,
      { headers: { Authorization: `Bearer ${sessionToken}` } }
    )).then(
      response => ({ succeeded: true as const, response }),
      error => ({ succeeded: false as const, error })
    );

    try {
      let qrDataUrl = await QRCode.toDataURL(orderCode, {
        width: 260,
        margin: 2,
        color: {
          dark: '#4a2111',
          light: '#fce1cd'
        }
      });

      this.ngZone.run(() => {
        this.generatedOrderCode = orderCode;
        this.qrCodeDataUrl = qrDataUrl;
        this.qrExpiresAt = expiresAt;
        this.qrNow = Date.now();
        this.qrModalTableNumber = parsedTable;
        this.qrSaveFeedback = '';
        this.showQrModal = true;
        this.cdr.detectChanges();
      });

      const result = await orderRequest;
      if (!result.succeeded) throw result.error;
      const res = result.response;
      const savedOrderCode = String(res?.order_code ?? orderCode).trim().toUpperCase();
      if (savedOrderCode !== orderCode) {
        qrDataUrl = await QRCode.toDataURL(savedOrderCode, {
          width: 260,
          margin: 2,
          color: {
            dark: '#4a2111',
            light: '#fce1cd'
          }
        });
      }

      this.ngZone.run(() => {
        this.isSubmittingOrder = false;
        this.generatedOrderCode = savedOrderCode;
        this.qrCodeDataUrl = qrDataUrl;

        const savedRecord: CustomerSavedOrder = {
          id: res?.id ?? res?.order_id,
          orderCode: savedOrderCode,
          tableNumber: parsedTable,
          paymentMethod: method,
          totalAmount: Number(res?.total_amount ?? totalSnapshot),
          status: 'PENDING SCAN',
          createdAt: new Date(qrCreatedAt).toISOString(),
          expiresAt,
          qrCodeDataUrl: Date.now() < expiresAt ? qrDataUrl : '',
          items: Array.isArray(res?.items) ? res.items : formattedItems
        };
        this.savedOrders = [
          savedRecord,
          ...this.savedOrders.filter(o => o.orderCode !== savedOrderCode)
        ];
        this.saveCustomerOrdersHistory();

        this.orderItems = [];
        this.orderItemsWereSubmitted = true;
        this.saveCustomerCartState();
        this.cdr.detectChanges();
      });
    } catch (err) {
      this.ngZone.run(() => {
        this.isSubmittingOrder = false;
        this.showQrModal = false;
        this.qrCodeDataUrl = '';
        this.generatedOrderCode = '';
        this.qrExpiresAt = null;
        this.cdr.detectChanges();
      });
      console.error('Could not prepare or submit order:', err);
      this.paymentError = this.getApiErrorMessage(
        err,
        'Could not process the order. Please try again and make sure the server is running.'
      );
      this.showPaymentModal = true;
      this.cdr.detectChanges();
    }
  }

  // ==========================================
  // SAVE / DOWNLOAD QR CODE IMAGE TO DEVICE
  // ==========================================
  downloadQrCode(dataUrl?: string, orderCode?: string): void {
    this.qrNow = Date.now();
    const savedOrder = orderCode
      ? this.savedOrders.find(order => order.orderCode.toUpperCase() === orderCode.trim().toUpperCase())
      : undefined;
    if (savedOrder && !this.isQrAvailable(savedOrder)) {
      this.removeUnavailableQrCodes();
      return;
    }
    if (!orderCode && this.qrExpiresAt !== null && this.qrNow >= this.qrExpiresAt) {
      this.hideCurrentQr();
      return;
    }

    const targetUrl = dataUrl || savedOrder?.qrCodeDataUrl || (orderCode ? '' : this.qrCodeDataUrl);
    const targetCode = (orderCode || this.generatedOrderCode || 'ORD-ABC123').trim();
    if (!targetUrl) return;

    const link = document.createElement('a');
    link.href = targetUrl;
    link.download = `${targetCode}.png`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    this.qrSaveFeedback = 'QR code saved to your device!';
    this.cdr.detectChanges();
    setTimeout(() => {
      this.qrSaveFeedback = '';
      this.cdr.detectChanges();
    }, 2500);
  }

  closeQrModal(): void {
    const closedOrderCode = this.generatedOrderCode.trim().toUpperCase();
    if (closedOrderCode) this.dismissedQrOrderCodes.add(closedOrderCode);
    this.showQrModal = false;
    this.qrSaveFeedback = '';
    if (!this.showMyOrdersModal) {
      this.selectedPaymentMethod = '';
      this.switchView('main');
    }
  }

  // ==========================================
  // VIEW ORDERS MODAL & LIVE STATUS REFRESH
  // ==========================================
  openMyOrdersModal(): void {
    this.showSettingsMenu = false;
    this.showNavMenu = false;
    this.isOrderListDrawerOpen = false;
    this.showQrModal = false;
    this.restoreCustomerOrdersHistory();
    this.showMyOrdersModal = true;
    void this.refreshMyOrdersStatus();
    this.refreshPendingHostedPayments();
  }

  closeMyOrdersModal(): void {
    this.showMyOrdersModal = false;
  }

  private handleHostedPaymentReturn(): void {
    const url = new URL(window.location.href);
    const returnStatus = url.searchParams.get('payment_return');
    const orderCode = String(url.searchParams.get('order_code') || '').trim().toUpperCase();
    if (!returnStatus || !/^ORD-[A-Z0-9]{6}$/.test(orderCode)) return;

    const order = this.savedOrders.find(saved => saved.orderCode.toUpperCase() === orderCode);
    if (!order) {
      this.showMyOrdersModal = true;
      this.paymentReturnMessage = 'Restoring your order after checkout...';
      return;
    }

    url.searchParams.delete('payment_return');
    url.searchParams.delete('order_code');
    window.history.replaceState(
      {},
      document.title,
      `${url.pathname}${url.search}${url.hash}`
    );

    this.showMyOrdersModal = returnStatus === 'cancelled';

    if (String(order.paymentStatus || '').toUpperCase() === 'PAID' && this.isQrAvailable(order)) {
      this.showMyOrdersModal = false;
      void this.openSavedOrderQr(order);
      return;
    }

    this.paymentReturnMessage = returnStatus === 'cancelled'
      ? 'Checkout was cancelled. Your order is still pending payment.'
      : 'Checking your payment confirmation...';
    if (order.paymentProvider === 'INVOICE') {
      this.startInvoiceStatusPolling(order, true);
    } else {
      void this.refreshHostedPaymentStatus(order, true, true);
    }
  }

  private refreshPendingHostedPayments(): void {
    for (const order of this.savedOrders) {
      if (order.paymentMethod === 'CASHLESS' && order.paymentStatus === 'PENDING') {
        if (order.paymentProvider === 'INVOICE') {
          this.startInvoiceStatusPolling(order);
        } else {
          void this.refreshHostedPaymentStatus(order, false);
        }
      }
    }
  }

  private startInvoiceStatusPolling(
    order: CustomerSavedOrder,
    showQrOnPaymentConfirmation = false
  ): void {
    const orderCode = order.orderCode.trim().toUpperCase();
    if (showQrOnPaymentConfirmation) this.autoOpenPaidQrOrderCodes.add(orderCode);
    if (this.invoiceStatusPollingIntervals.has(orderCode) ||
        order.paymentStatus !== 'PENDING' ||
        order.paymentProvider !== 'INVOICE') {
      return;
    }

    const intervalId = window.setInterval(() => {
      void this.refreshHostedPaymentStatus(
        order,
        false,
        this.autoOpenPaidQrOrderCodes.has(orderCode)
      );
    }, 2500);
    this.invoiceStatusPollingIntervals.set(orderCode, intervalId);
    void this.refreshHostedPaymentStatus(
      order,
      false,
      this.autoOpenPaidQrOrderCodes.has(orderCode)
    );
  }

  private stopInvoiceStatusPolling(orderCode: string): void {
    const normalizedCode = orderCode.trim().toUpperCase();
    const intervalId = this.invoiceStatusPollingIntervals.get(normalizedCode);
    if (intervalId === undefined) return;
    window.clearInterval(intervalId);
    this.invoiceStatusPollingIntervals.delete(normalizedCode);
  }

  async refreshHostedPaymentStatus(
    order: CustomerSavedOrder,
    showFeedback = true,
    showQrOnPaymentConfirmation = false
  ): Promise<void> {
    const orderCode = order.orderCode.trim().toUpperCase();
    if (this.paymentStatusChecks.has(orderCode)) return;

    const sessionToken = this.getCustomerSessionToken();
    if (!sessionToken) {
      if (showFeedback) {
        this.paymentReturnMessage = 'Please sign in again to check your payment status.';
      }
      return;
    }

    this.paymentStatusChecks.add(orderCode);
    try {
      const isInvoice = order.paymentProvider === 'INVOICE';
      const response = await firstValueFrom(this.http.get<any>(
        isInvoice
          ? `${this.API_URL}/payments/xendit/status/${encodeURIComponent(orderCode)}`
          : `${this.API_URL}/payments/${encodeURIComponent(orderCode)}/status`,
        { headers: { Authorization: `Bearer ${sessionToken}` } }
      ));
      const responseStatus = String(response?.status || response?.payment_status || '').toUpperCase();
      const isPaid = isInvoice ? response?.paid === true : responseStatus === 'PAID';
      const paymentStatus = isPaid ? 'PAID' : responseStatus;
      const checkoutUrl = this.getTrustedXenditCheckoutUrl(response?.invoice_url || response?.checkout_url);
      let qrCodeDataUrl = order.qrCodeDataUrl;
      if (isPaid && !qrCodeDataUrl) {
        qrCodeDataUrl = await QRCode.toDataURL(orderCode, {
          width: 260,
          margin: 2,
          color: { dark: '#4a2111', light: '#fce1cd' }
        });
      }

      this.ngZone.run(() => {
        order.paymentStatus = paymentStatus || order.paymentStatus || 'PENDING';
        if (checkoutUrl) order.checkoutUrl = checkoutUrl;
        if (isPaid) {
          order.paymentMethod = 'CASHLESS';
          order.status = 'PENDING SCAN';
          order.qrCodeDataUrl = qrCodeDataUrl;
          this.generatedOrderCode = orderCode;
          this.qrCodeDataUrl = qrCodeDataUrl;
          this.qrExpiresAt = this.getQrExpiryTime(order);
          this.qrNow = Date.now();
          this.qrModalTableNumber = order.tableNumber;
          this.selectedPaymentMethod = 'CASHLESS';
          this.qrSaveFeedback = '';
          this.orderItems = [];
          this.orderItemsWereSubmitted = true;
          this.saveCustomerCartState();
          const shouldShowQr = showQrOnPaymentConfirmation ||
            this.autoOpenPaidQrOrderCodes.has(orderCode);
          if (shouldShowQr && !this.dismissedQrOrderCodes.has(orderCode)) {
            this.showMyOrdersModal = false;
            this.showQrModal = true;
          }
          this.autoOpenPaidQrOrderCodes.delete(orderCode);
          this.stopInvoiceStatusPolling(orderCode);
          if (showFeedback) this.paymentReturnMessage = 'Payment confirmed. Show your order QR code to the cashier.';
        } else if (order.paymentStatus === 'EXPIRED') {
          order.status = 'PAYMENT EXPIRED';
          this.stopInvoiceStatusPolling(orderCode);
          if (showFeedback) this.paymentReturnMessage = 'This payment session expired. Please place the order again.';
        } else {
          order.status = 'PAYMENT PENDING';
          if (showFeedback) this.paymentReturnMessage = 'Payment is not confirmed yet. You can check again or continue checkout.';
        }
        this.saveCustomerOrdersHistory();
        this.cdr.detectChanges();
        if (isPaid) void this.loadLoyaltyBalance();
      });
    } catch (error: any) {
      if (showFeedback) {
        this.ngZone.run(() => {
          this.paymentReturnMessage = error?.error?.message || 'Could not check payment status. Please try again.';
          this.cdr.detectChanges();
        });
      }
    } finally {
      this.paymentStatusChecks.delete(orderCode);
    }
  }

  checkHostedPaymentStatus(order: CustomerSavedOrder): void {
    void this.refreshHostedPaymentStatus(order, true, true);
  }

  continueHostedPayment(order: CustomerSavedOrder): void {
    const checkoutUrl = this.getTrustedXenditCheckoutUrl(order.checkoutUrl);
    if (!checkoutUrl) {
      this.paymentReturnMessage = 'The checkout link is unavailable. Please place your order again.';
      return;
    }
    this.refreshCustomerSessionActivity();
    window.location.assign(checkoutUrl);
  }

  retryHostedPayment(order: CustomerSavedOrder): void {
    if (this.isSubmittingOrder) return;
    const createdAt = Date.now();
    const suffix = Math.random().toString(36).slice(2, 8).padEnd(6, '0').toUpperCase();
    const payload = {
      order_code: `ORD-${suffix}`,
      table_number: order.tableNumber,
      items: order.items,
      total_amount: order.totalAmount,
      payment_method: 'CASHLESS'
    };

    this.isSubmittingOrder = true;
    this.paymentReturnMessage = 'Creating a new checkout session...';
    void this.startHostedCheckout(
      payload,
      order.items,
      order.tableNumber,
      createdAt,
      createdAt + QR_CODE_TTL_MS,
      true
    );
  }

  async refreshMyOrdersStatus(): Promise<void> {
    if (this.isLoadingMyOrders) return;
    const sessionToken = this.getCustomerSessionToken();
    if (!sessionToken) return;
    this.isLoadingMyOrders = true;

    try {
      const serverOrders = await firstValueFrom(this.http.get<any[]>(
        `${this.API_URL}/customer/orders`,
        { headers: { Authorization: `Bearer ${sessionToken}` } }
      ));
      this.ngZone.run(() => {
        this.isLoadingMyOrders = false;
        if (Array.isArray(serverOrders)) {
          let newlyAcceptedOrder = false;
          const savedByCode = new Map(
            this.savedOrders.map(order => [order.orderCode.trim().toUpperCase(), order])
          );
          const refreshedOrders = serverOrders.map(live => {
            const code = String(live?.orderCode ?? live?.order_code ?? '').trim().toUpperCase();
            const saved = savedByCode.get(code);
            if (!code) return null;
            const liveStatus = String(live.status || saved?.status || '').trim().toUpperCase();
            if (!this.isConfirmedOrderStatus(saved?.status) && this.isConfirmedOrderStatus(liveStatus)) {
              newlyAcceptedOrder = true;
            }
            const paymentMethod = String(live.paymentMethod || live.payment_method || saved?.paymentMethod || 'CASH').toUpperCase();
            const paymentStatus = String(live.paymentStatus || saved?.paymentStatus || '').trim().toUpperCase();
            const displayStatus = paymentMethod === 'CASHLESS' && liveStatus === 'UNCONFIRMED'
              ? (paymentStatus === 'PAID'
                ? 'PENDING SCAN'
                : paymentStatus === 'EXPIRED'
                  ? 'PAYMENT EXPIRED'
                  : 'PAYMENT PENDING')
              : liveStatus === 'PENDING' || liveStatus === 'UNCONFIRMED'
                ? 'PENDING SCAN'
                : liveStatus;
            return {
              ...saved,
              id: live.id ?? saved?.id,
              orderCode: code,
              tableNumber: Number(live.tableNumber ?? live.table_number ?? saved?.tableNumber ?? 0),
              paymentMethod,
              totalAmount: Number(live.totalAmount ?? live.total_amount ?? saved?.totalAmount ?? 0),
              status: displayStatus,
              createdAt: live.createdAt || live.created_at || saved?.createdAt || new Date().toISOString(),
              paymentStatus: paymentStatus || saved?.paymentStatus,
              checkoutUrl: live.checkoutUrl || saved?.checkoutUrl,
              paymentProvider: live.paymentProvider || saved?.paymentProvider,
              qrCodeDataUrl: ['COMPLETED', 'CANCELLED'].includes(liveStatus)
                ? ''
                : (saved?.qrCodeDataUrl || ''),
              items: Array.isArray(live.items) ? live.items : (saved?.items || [])
            } as CustomerSavedOrder;
          }).filter((order): order is CustomerSavedOrder => order !== null);
          const refreshedCodes = new Set(refreshedOrders.map(order => order.orderCode.toUpperCase()));
          this.savedOrders = [
            ...refreshedOrders,
            ...this.savedOrders.filter(order => !refreshedCodes.has(order.orderCode.toUpperCase()))
          ];
          const activeOrder = this.savedOrders.find(
            order => order.orderCode.toUpperCase() === this.generatedOrderCode.toUpperCase()
          );
          if (activeOrder &&
              ['COMPLETED', 'CANCELLED'].includes(activeOrder.status.trim().toUpperCase())) {
            this.hideCurrentQr();
          }
          this.qrNow = Date.now();
          this.removeUnavailableQrCodes();
          this.saveCustomerOrdersHistory();
          if (newlyAcceptedOrder) void this.loadLoyaltyBalance();
        }
        this.cdr.detectChanges();
      });
    } catch (error) {
      console.error('Could not refresh account orders:', error);
      this.ngZone.run(() => {
        this.isLoadingMyOrders = false;
        this.cdr.detectChanges();
      });
    }
  }

  async openSavedOrderQr(order: CustomerSavedOrder): Promise<void> {
    this.qrNow = Date.now();
    if (!this.isQrAvailable(order)) {
      this.removeUnavailableQrCodes();
      return;
    }

    let qrUrl = order.qrCodeDataUrl;
    if (!qrUrl) {
      qrUrl = await QRCode.toDataURL(order.orderCode, {
        width: 260,
        margin: 2,
        color: { dark: '#4a2111', light: '#fce1cd' }
      });
      order.qrCodeDataUrl = qrUrl;
      this.saveCustomerOrdersHistory();
    }

    this.generatedOrderCode = order.orderCode;
    this.qrExpiresAt = this.getQrExpiryTime(order);
    this.qrNow = Date.now();
    this.qrModalTableNumber = order.tableNumber;
    this.selectedPaymentMethod = (order.paymentMethod as 'CASH' | 'CASHLESS') || 'CASH';
    this.qrCodeDataUrl = qrUrl;
    this.qrSaveFeedback = '';
    this.showQrModal = true;
    this.cdr.detectChanges();
  }

  // ==========================================
  // TOP PICKS & CATEGORIES LOGIC
  // ==========================================
  get topPickItems() {
    const picks = this.menuItems.filter(item => item.isTopPick);
    return picks.length > 0 ? picks : this.menuItems;
  }

  get groupedTopPicks(): { category: string; items: any[] }[] {
    const groups = new Map<string, any[]>();
    for (const item of this.topPickItems) {
      const cat = (item.category || 'OTHERS').toUpperCase();
      if (!groups.has(cat)) {
        groups.set(cat, []);
      }
      groups.get(cat)!.push(item);
    }
    return Array.from(groups.entries()).map(([category, items]) => ({ category, items }));
  }

  selectedCategory: string = 'ALL';
  menuSearchTerm = '';
  menuCategories: string[] = ['ALL', 'CHICKEN WINGS', 'PASTA', 'RICE MEALS', 'DRINKS', 'OTHERS'];

  selectCategory(category: string) {
    this.selectedCategory = category;
  }

  clearMenuSearch(): void {
    this.menuSearchTerm = '';
  }

  get filteredMenuItems(): any[] {
    const query = this.menuSearchTerm.trim().toLowerCase();
    return this.menuItems.filter(item => {
      const matchesCategory = this.selectedCategory === 'ALL' ||
        String(item.category || '').trim().toUpperCase() === this.selectedCategory.toUpperCase();
      const searchableText = [
        item.name,
        item.category,
        item.description
      ].filter(Boolean).join(' ').toLowerCase();

      return matchesCategory && (!query || searchableText.includes(query));
    });
  }

  selectedItemForModal: any = null;

  openItemModal(item: any) {
    if (item.status === 'UNAVAILABLE') {
      return;
    }
    this.selectedItemForModal = item;
  }

  closeItemModal() {
    this.selectedItemForModal = null;
  }

  getModalTitleFontSize(name: string | undefined): string {
    const len = (name || '').trim().length;
    if (len > 42) return '0.72rem';
    if (len > 34) return '0.80rem';
    if (len > 24) return '0.90rem';
    if (len > 16) return '1.00rem';
    return '1.12rem';
  }

  // ==========================================
  // NAVIGATION & UI TOGGLES
  // ==========================================
  constructor(
    private router: Router,
    private http: HttpClient,
    private cdr: ChangeDetectorRef,
    private ngZone: NgZone
  ) {}

  ngOnInit(): void {
    this.refreshStoreOccupancy();
    const savedUser = sessionStorage.getItem('user');
    if (savedUser) {
      try {
        const user = JSON.parse(savedUser);
        this.customerName = user.username || 'CUSTOMER';
        const rawKey = user.id ?? user.user_id ?? user.email ?? user.username ?? 'guest';
        this.userStorageId = String(rawKey).trim().toLowerCase() || 'guest';
      } catch {
        this.customerName = 'CUSTOMER';
        this.userStorageId = 'guest';
      }
    }

    this.restoreCustomerOrdersHistory();
    this.restoreCustomerCartState();
    this.handleHostedPaymentReturn();
    void this.refreshMyOrdersStatus().then(() => this.handleHostedPaymentReturn());
    window.addEventListener('storage', this.storageListener);
    const sharedStatuses = this.getSharedOrderStatuses(localStorage.getItem(SHARED_ORDERS_STATE_KEY));
    this.applySavedOrderStatuses(sharedStatuses);
    this.qrNow = Date.now();
    this.removeUnavailableQrCodes();
    this.refreshPendingHostedPayments();
    if (!this.isGuestMode) void this.loadLoyaltyBalance();
    this.qrExpirationInterval = window.setInterval(() => {
      this.ngZone.run(() => {
        this.qrNow = Date.now();
        this.removeUnavailableQrCodes();
        this.cdr.detectChanges();
      });
    }, 1000);
    this.orderStatusRefreshInterval = window.setInterval(() => {
      this.refreshMyOrdersStatus();
      this.refreshPendingHostedPayments();
    }, 15000);
    this.storeOccupancyRefreshInterval = window.setInterval(() => {
      this.refreshStoreOccupancy();
    }, 2000);

    this.http.get<any>(`${this.API_URL}/menu-data`).subscribe({
      next: (data) => {
        const settings = data?.loyaltySettings;
        if (settings) {
          this.applyLoyaltySettings(settings);
        }
        if (data.items) {
          this.menuItems = data.items;
          this.syncSavedCartWithLiveMenu();
        }
        if (data.categories && data.categories.length > 0) {
          this.menuCategories = ['ALL', ...data.categories];
        } else {
          const uniqueCategories = new Set(this.menuItems.map(item => item.category));
          this.menuCategories = ['ALL', ...Array.from(uniqueCategories)];
        }
        if (data.deals) {
          this.newDeals = data.deals;
        }
        this.cdr.detectChanges();
      },
      error: (err) => {
        console.warn('Could not load live menu from server, using defaults:', err);
      }
    });
  }

  ngOnDestroy(): void {
    window.removeEventListener('storage', this.storageListener);
    if (this.qrExpirationInterval !== null) {
      window.clearInterval(this.qrExpirationInterval);
    }
    if (this.orderStatusRefreshInterval !== null) {
      window.clearInterval(this.orderStatusRefreshInterval);
    }
    if (this.storeOccupancyRefreshInterval !== null) {
      window.clearInterval(this.storeOccupancyRefreshInterval);
    }
    this.invoiceStatusPollingIntervals.forEach(intervalId => window.clearInterval(intervalId));
    this.invoiceStatusPollingIntervals.clear();
  }

  toggleNavMenu(): void {
    this.showNavMenu = !this.showNavMenu;
  }

  toggleOrderListDrawer(): void {
    this.isOrderListDrawerOpen = !this.isOrderListDrawerOpen;
  }

  switchView(view: 'main' | 'menu' | 'cart' | 'checkout'): void {
    if (this.isGuestMode && view !== 'menu') {
      this.activeView = 'menu';
      this.showNavMenu = false;
      return;
    }
    this.saveCustomerCartState();
    this.activeView = view;
    this.showNavMenu = false;
    this.isOrderListDrawerOpen = false;
  }

  goToCheckout(): void {
    this.switchView('checkout');
  }

  returnToLogin(): void {
    sessionStorage.removeItem('guestMode');
    window.location.href = '/';
  }

  toggleSettings(): void {
    this.showSettingsMenu = !this.showSettingsMenu;
  }

  openCustomerProfileModal(): void {
    this.showSettingsMenu = false;
    this.profileError = '';
    this.profileSuccess = '';
    this.profileForm = { username: '', email: '', contact: '', newPassword: '', confirmNewPassword: '' };
    this.profileUserId = null;
    this.profileSessionToken = '';

    try {
      const savedUser = JSON.parse(sessionStorage.getItem('user') || 'null');
      const userId = Number(savedUser?.id ?? savedUser?.user_id);
      this.profileSessionToken = String(savedUser?.sessionToken || '');
      if (!Number.isInteger(userId) || userId <= 0) {
        this.profileError = 'Could not identify your account. Please log out and sign in again.';
      } else {
        this.profileUserId = userId;
        this.profileForm.username = String(savedUser.username || '');
        this.profileForm.email = String(savedUser.email || '');
        this.profileForm.contact = String(savedUser.contact || '');
        if (!this.profileSessionToken) {
          this.profileError = 'Please sign out and sign in again to edit your profile.';
        }
      }
    } catch (error) {
      console.error('Could not load customer profile:', error);
      this.profileError = 'Could not load your profile. Please sign in again.';
    }

    this.showProfileModal = true;
  }

  closeCustomerProfileModal(): void {
    if (this.isSavingProfile) return;
    this.showProfileModal = false;
    this.profileForm.newPassword = '';
    this.profileForm.confirmNewPassword = '';
    this.profileError = '';
  }

  saveCustomerProfile(): void {
    const username = this.profileForm.username.trim();
    const email = this.profileForm.email.trim().toLowerCase();
    const contact = this.profileForm.contact.trim();
    const newPassword = this.profileForm.newPassword;
    const confirmNewPassword = this.profileForm.confirmNewPassword;

    if (!this.profileUserId) {
      this.profileError = 'Could not identify your account. Please log out and sign in again.';
      return;
    }
    if (!this.profileSessionToken) {
      this.profileError = 'Please sign out and sign in again to edit your profile.';
      return;
    }
    if (!username || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      this.profileError = 'Enter a username and valid email address.';
      return;
    }
    if ((newPassword || confirmNewPassword) &&
        (newPassword.length < 6 || newPassword !== confirmNewPassword)) {
      this.profileError = 'New passwords must be at least 6 characters and match.';
      return;
    }

    this.isSavingProfile = true;
    this.profileError = '';
    this.profileSuccess = '';

    this.http.put<any>(
      `${this.API_URL}/users/${this.profileUserId}/profile`,
      { username, email, contact, newPassword },
      { headers: { Authorization: `Bearer ${this.profileSessionToken}` } }
    ).subscribe({
      next: (response) => {
        this.customerName = username;
        this.profileForm.newPassword = '';
        this.profileForm.confirmNewPassword = '';
        this.profileSuccess = response?.passwordChanged
          ? 'Your personal information and password have been updated.'
          : 'Your personal information has been updated.';
        this.isSavingProfile = false;

        try {
          const savedUser = JSON.parse(sessionStorage.getItem('user') || '{}');
          sessionStorage.setItem('user', JSON.stringify({
            ...savedUser,
            ...(response?.user || {}),
            id: this.profileUserId,
            username,
            email,
            contact
          }));
        } catch (error) {
          console.error('Profile saved but local session could not be updated:', error);
          this.profileError = 'Your profile was saved, but this device could not update the local session. Please sign in again.';
        }
        this.cdr.detectChanges();
      },
      error: (error) => {
        this.isSavingProfile = false;
        this.profileError = error?.status === 401
          ? 'Your session has expired. Please sign out and sign in again.'
          : error?.error?.message || 'Could not update your profile. Please try again.';
        this.cdr.detectChanges();
      }
    });
  }

  logout(): void {
    this.saveCustomerCartState();
    this.saveCustomerOrdersHistory();
    sessionStorage.removeItem('user');
    localStorage.removeItem('user');
    window.location.href = '/';
  }

  openHelpModal(): void {
    this.showHelpModal = true;
    this.showSettingsMenu = false;
  }

  closeHelpModal(): void {
    this.showHelpModal = false;
  }
}