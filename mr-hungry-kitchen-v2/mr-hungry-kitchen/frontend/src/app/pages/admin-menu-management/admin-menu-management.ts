import { Component, OnInit, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { Router } from '@angular/router';
import { FormsModule } from '@angular/forms';

export interface MenuItem {
  id: string;
  name: string;
  category: string;
  status: 'AVAILABLE' | 'UNAVAILABLE';
  price: number;
  image?: string | ArrayBuffer | null;
  isTopPick?: boolean;
  isNewDeal?: boolean;
  isPointsEligible?: boolean;
  pointsCost?: number;
}

export interface DealItem {
  id: string;
  image: string | ArrayBuffer;
}

@Component({
  selector: 'app-admin-menu-management',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './admin-menu-management.html',
  styleUrls: ['./admin-menu-management.css']
})
export class AdminMenuManagementComponent implements OnInit {
  private readonly API_URL = '/api';

  categories: string[] = ['ALL', 'RICE MEALS', 'DRINKS', 'OTHERS'];
  activeCategory: string = 'ALL';
  isPanelMenuOpen = false;

  // --- Modal & Tab States ---
  isAddModalOpen: boolean = false;
  activeTab: 'ITEM' | 'CATEGORY' | 'TOP_PICKS' | 'DEALS' = 'ITEM';
  isCategoryDropdownOpen: boolean = false;

  // --- Form States ---
  newItemName: string = '';
  newItemPrice: number | null = null;
  newItemImage: string | ArrayBuffer | null = null;
  newItemCategory: string = '';
  newItemIsPointsEligible = false;
  newItemPointsCost = 0;
  newCategoryName: string = '';

  // --- View & Edit Item Modal States ---
  selectedEditItem: MenuItem | null = null;
  selectedEditCategory: string | null = null;
  editItemName: string = '';
  editItemPrice: number | null = null;
  editItemCategory: string = '';
  editItemImage: string | ArrayBuffer | null = null;
  editItemIsPointsEligible = false;
  editItemPointsCost = 0;
  editCategoryName = '';

  // --- Top Picks States ---
  topPicksSearchQuery: string = '';
  selectedTopPickItem: MenuItem | null = null;

  // --- New Deals States ---
  newDealImage: string | ArrayBuffer | null = null;
  dealsList: DealItem[] = [];

  menuItems: MenuItem[] = [];

  constructor(
    private router: Router,
    private http: HttpClient,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit(): void {
    this.loadMenuDataFromDB();
  }

  loadMenuDataFromDB(): void {
    this.http.get<any>(`${this.API_URL}/menu-data`).subscribe({
      next: (data) => {
        if (data.categories && data.categories.length > 0) {
          const dbCategories = data.categories.filter((c: string) => c.toUpperCase() !== 'ALL');
          this.categories = ['ALL', ...dbCategories];
          if (!this.categories.includes(this.activeCategory)) {
            this.activeCategory = 'ALL';
          }
        }
        this.menuItems = data.items || [];
        this.dealsList = data.deals || [];
        this.cdr.detectChanges();
      },
      error: (err) => {
        console.error('Failed to load menu data from server:', err);
        alert('Could not connect to the backend server. Please make sure node server.js is running.');
      }
    });
  }

  // Only real categories (excludes 'ALL') for dropdowns
  get assignableCategories(): string[] {
    return this.categories.filter(cat => cat !== 'ALL');
  }

  get filteredItems(): MenuItem[] {
    if (this.activeCategory === 'ALL') {
      return this.menuItems;
    }
    return this.menuItems.filter(item => item.category === this.activeCategory);
  }

  get filteredTopPickItems(): MenuItem[] {
    const query = this.topPicksSearchQuery.trim().toLowerCase();
    if (!query) {
      return this.menuItems;
    }
    return this.menuItems.filter(item =>
      item.name.toLowerCase().includes(query) ||
      item.category.toLowerCase().includes(query)
    );
  }

  setCategory(category: string): void {
    this.activeCategory = category;
  }

  // --- View & Edit Item Operations ---
  openItemDetails(item: MenuItem): void {
    this.selectedEditItem = item;
    this.editItemName = item.name;
    this.editItemPrice = item.price;
    this.editItemCategory = item.category;
    this.editItemImage = item.image || null;
    this.editItemIsPointsEligible = item.isPointsEligible === true;
    this.editItemPointsCost = Number(item.pointsCost) || 0;
  }

  closeItemDetails(): void {
    this.selectedEditItem = null;
    this.editItemName = '';
    this.editItemPrice = null;
    this.editItemCategory = '';
    this.editItemImage = null;
    this.editItemIsPointsEligible = false;
    this.editItemPointsCost = 0;
  }

  onEditImageUpload(event: Event): void {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = () => {
        this.editItemImage = reader.result;
        this.cdr.detectChanges();
      };
      reader.readAsDataURL(file);
    }
  }

  saveItemEdits(): void {
    if (!this.selectedEditItem) return;

    const trimmedName = this.editItemName.trim();
    const parsedPrice = Number(this.editItemPrice);
    const pointsCost = Number(this.editItemPointsCost);

    if (!trimmedName || isNaN(parsedPrice) || parsedPrice < 0 || !this.editItemCategory) {
      alert('Please enter a valid item name, price, and category.');
      return;
    }
    if (!Number.isFinite(pointsCost) || pointsCost < 0 || pointsCost > 100000 ||
        Math.abs(pointsCost * 100 - Math.round(pointsCost * 100)) >= 1e-8) {
      alert('Reward point cost must be between 0 and 100,000, with up to two decimal places.');
      return;
    }

    this.selectedEditItem.name = trimmedName.toUpperCase();
    this.selectedEditItem.price = parsedPrice;
    this.selectedEditItem.category = this.editItemCategory;
    this.selectedEditItem.image = this.editItemImage;
    this.selectedEditItem.isPointsEligible = this.editItemIsPointsEligible;
    this.selectedEditItem.pointsCost = Math.round(pointsCost * 100) / 100;

    this.closeItemDetails();
    this.cdr.detectChanges();
  }

  openCategoryEditor(category: string, event: Event): void {
    event.stopPropagation();
    this.selectedEditCategory = category;
    this.editCategoryName = category;
  }

  closeCategoryEditor(): void {
    this.selectedEditCategory = null;
    this.editCategoryName = '';
  }

  saveCategoryEdit(): void {
    const oldCategory = this.selectedEditCategory;
    const newCategory = this.editCategoryName.trim().toUpperCase();

    if (!oldCategory) return;
    if (!newCategory || newCategory === 'ALL') {
      alert('Please enter a valid category name.');
      return;
    }

    if (newCategory !== oldCategory && this.categories.includes(newCategory)) {
      alert('This category already exists!');
      return;
    }

    this.http.put<any>(`${this.API_URL}/categories/${encodeURIComponent(oldCategory)}`, { name: newCategory }).subscribe({
      next: () => {
        this.categories = this.categories.map(category => category === oldCategory ? newCategory : category);
        this.menuItems.forEach(item => {
          if (item.category === oldCategory) item.category = newCategory;
        });
        if (this.activeCategory === oldCategory) this.activeCategory = newCategory;
        this.closeCategoryEditor();
        this.cdr.detectChanges();
      },
      error: (err) => {
        console.error('Error updating category:', err);
        alert(err.status === 409
          ? 'This category already exists!'
          : 'Failed to update category in the database.');
      }
    });
  }

  toggleItemStatus(item: MenuItem): void {
    const newStatus: 'AVAILABLE' | 'UNAVAILABLE' =
      item.status === 'AVAILABLE' ? 'UNAVAILABLE' : 'AVAILABLE';

    this.http.patch(`${this.API_URL}/products/${item.id}/status`, { status: newStatus }).subscribe({
      next: () => {
        item.status = newStatus;
        this.cdr.detectChanges();
      },
      error: (err) => {
        console.error('Error updating item status:', err);
        alert('Failed to update item availability status.');
      }
    });
  }

  deleteItem(id: string): void {
    this.http.delete(`${this.API_URL}/products/${id}`).subscribe({
      next: () => {
        this.menuItems = this.menuItems.filter(item => item.id !== id);
        this.cdr.detectChanges();
      },
      error: (err) => {
        console.error('Error deleting product:', err);
        alert('Failed to delete product from database.');
      }
    });
  }

  // --- Modal & Tab Operations ---
  addNewItem(): void {
    this.isAddModalOpen = true;
    this.activeTab = 'ITEM';
    this.newItemCategory = this.activeCategory !== 'ALL'
      ? this.activeCategory
      : (this.assignableCategories[0] || '');
  }

  closeModal(): void {
    this.isAddModalOpen = false;
    this.isCategoryDropdownOpen = false;
    this.selectedTopPickItem = null;
    this.topPicksSearchQuery = '';
    this.newItemName = '';
    this.newItemPrice = null;
    this.newItemImage = null;
    this.newItemIsPointsEligible = false;
    this.newItemPointsCost = 0;
    this.newCategoryName = '';
    this.newDealImage = null;
  }

  switchTab(tab: 'ITEM' | 'CATEGORY' | 'TOP_PICKS' | 'DEALS'): void {
    this.activeTab = tab;
    this.isCategoryDropdownOpen = false;
    this.selectedTopPickItem = null;
  }

  // --- Top Picks Preview & Toggle Operations ---
  openTopPickPreview(item: MenuItem): void {
    this.selectedTopPickItem = item;
  }

  closeTopPickPreview(): void {
    this.selectedTopPickItem = null;
  }

  toggleTopPickStatus(item: MenuItem): void {
    const updatedStatus = !item.isTopPick;
    this.http.patch(`${this.API_URL}/products/${item.id}/top-pick`, { isTopPick: updatedStatus }).subscribe({
      next: () => {
        item.isTopPick = updatedStatus;
        this.cdr.detectChanges();
      },
      error: (err) => {
        console.error('Error updating top pick:', err);
        alert('Failed to update Top Pick status.');
      }
    });
  }

  // --- New Deals Operations ---
  onDealImageUpload(event: Event): void {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = () => {
        this.newDealImage = reader.result;
        this.cdr.detectChanges();
      };
      reader.readAsDataURL(file);
    }
  }

  confirmAddDeal(): void {
    if (!this.newDealImage) {
      alert('Please insert a deal picture first.');
      return;
    }

    this.http.post<any>(`${this.API_URL}/deals`, { image: this.newDealImage }).subscribe({
      next: (res) => {
        this.dealsList.unshift({
          id: res.id,
          image: this.newDealImage!
        });
        this.newDealImage = null;
        this.cdr.detectChanges();
        alert('New deal banner saved to database!');
      },
      error: (err) => {
        console.error('Error adding deal:', err);
        alert('Failed to upload deal banner.');
      }
    });
  }

  deleteDeal(id: string): void {
    this.http.delete(`${this.API_URL}/deals/${id}`).subscribe({
      next: () => {
        this.dealsList = this.dealsList.filter(deal => deal.id !== id);
        this.cdr.detectChanges();
      },
      error: (err) => {
        console.error('Error deleting deal:', err);
        alert('Failed to delete deal banner.');
      }
    });
  }

  // --- Category Dropdown Operations ---
  toggleCategoryDropdown(): void {
    this.isCategoryDropdownOpen = !this.isCategoryDropdownOpen;
  }

  selectCategory(category: string, event: Event): void {
    event.stopPropagation();
    this.newItemCategory = category;
    this.isCategoryDropdownOpen = false;
  }

  // --- Image Upload ---
  onImageUpload(event: Event): void {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = () => {
        this.newItemImage = reader.result;
        this.cdr.detectChanges();
      };
      reader.readAsDataURL(file);
    }
  }

  // --- Form Confirmations ---
  confirmAddItem(): void {
    if (!this.newItemName || !this.newItemPrice || !this.newItemCategory || this.newItemCategory === 'ALL') {
      alert('Please fill out the item name, price, and select a valid category.');
      return;
    }
    const newPointsCost = Number(this.newItemPointsCost);
    if (!Number.isFinite(newPointsCost) || newPointsCost < 0 || newPointsCost > 100000 ||
        Math.abs(newPointsCost * 100 - Math.round(newPointsCost * 100)) >= 1e-8) {
      alert('Reward point cost must be between 0 and 100,000, with up to two decimal places.');
      return;
    }

    const payload = {
      name: this.newItemName.toUpperCase(),
      category: this.newItemCategory,
      price: this.newItemPrice,
      image: this.newItemImage,
      isPointsEligible: this.newItemIsPointsEligible,
      pointsCost: Math.round(newPointsCost * 100) / 100
    };

    this.http.post<any>(`${this.API_URL}/products`, payload).subscribe({
      next: (res) => {
        this.menuItems.push({
          id: res.id,
          name: payload.name,
          category: payload.category,
          status: 'AVAILABLE',
          price: payload.price,
          image: payload.image,
          isTopPick: false,
          isPointsEligible: payload.isPointsEligible,
          pointsCost: payload.pointsCost
        });
        this.closeModal();
        this.cdr.detectChanges();
      },
      error: (err) => {
        console.error('Error adding product:', err);
        alert('Failed to save new item to database.');
      }
    });
  }

  confirmAddCategory(): void {
    const newCat = this.newCategoryName.trim().toUpperCase();

    if (!newCat || newCat === 'ALL') {
      alert('Please enter a valid category name.');
      return;
    }

    if (this.categories.includes(newCat)) {
      alert('This category already exists!');
      return;
    }

    this.http.post<any>(`${this.API_URL}/categories`, { name: newCat }).subscribe({
      next: () => {
        this.categories.push(newCat);
        this.closeModal();
        this.setCategory(newCat);
        this.cdr.detectChanges();
      },
      error: (err) => {
        console.error('Error adding category:', err);
        alert('Failed to save category to database.');
      }
    });
  }

  saveChanges(): void {
    this.http.put(`${this.API_URL}/products/bulk`, { items: this.menuItems }).subscribe({
      next: () => {
        this.cdr.detectChanges();
        alert('All menu changes saved to database!');
      },
      error: (err) => {
        console.error('Error bulk updating products:', err);
        alert('Failed to save changes to database.');
      }
    });
  }

  togglePanelMenu(): void {
    this.isPanelMenuOpen = !this.isPanelMenuOpen;
  }

  goToOrders(): void {
    this.isPanelMenuOpen = false;
    this.router.navigate(['/admin'], { queryParams: { view: 'orders' } });
  }

  goToAdminDashboard(): void {
    this.isPanelMenuOpen = false;
    this.router.navigate(['/admin']);
  }

  goToSystemAudit(): void {
    this.isPanelMenuOpen = false;
    this.router.navigate(['/system-audit']);
  }

  logout(): void {
    sessionStorage.removeItem('user');
    localStorage.removeItem('user');
    localStorage.removeItem('token');
    localStorage.removeItem('authToken');
    localStorage.removeItem('role');
    sessionStorage.removeItem('guestMode');
    window.location.href = '/';
  }

  deleteCategory(categoryToDelete: string, event: Event): void {
    event.stopPropagation();
    if (categoryToDelete === 'ALL') return;

    const confirmDelete = confirm(`Are you sure you want to delete the "${categoryToDelete}" category and ALL items inside it?`);

    if (confirmDelete) {
      this.http.delete(`${this.API_URL}/categories/${encodeURIComponent(categoryToDelete)}`).subscribe({
        next: () => {
          this.categories = this.categories.filter(cat => cat !== categoryToDelete);
          this.menuItems = this.menuItems.filter(item => item.category !== categoryToDelete);

          if (this.activeCategory === categoryToDelete) {
            this.activeCategory = 'ALL';
          }
          this.cdr.detectChanges();
        },
        error: (err) => {
          console.error('Error deleting category:', err);
          alert('Failed to delete category from database.');
        }
      });
    }
  }
}