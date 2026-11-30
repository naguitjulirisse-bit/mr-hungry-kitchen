import { Component, OnInit, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router } from '@angular/router';
import { HttpClient } from '@angular/common/http';

export interface User {
  id: number;
  email: string;
  username: string;
  status: string;
  role: string;
}

@Component({
  selector: 'app-system-audit',
  standalone: true,
  imports: [CommonModule], 
  templateUrl: './system-audit.html',
  styleUrl: './system-audit.css'
})
export class SystemAuditComponent implements OnInit {
  private apiUrl = '/api'; 
  
  users: User[] = [];
  filteredUsers: User[] = [];
  currentFilter: string = 'ALL';
  isPanelMenuOpen = false;
  isLoading: boolean = false;
  loadError: string = '';

  constructor(
    private router: Router, 
    private http: HttpClient,
    private cdr: ChangeDetectorRef
  ) {}

  goToAccountInfo() {
  this.router.navigate(['/account-information']);
}

  ngOnInit(): void {
    this.fetchUsers();
  }

  fetchUsers(): void {
    this.isLoading = true;
    this.loadError = '';
    this.http.get<User[]>(`${this.apiUrl}/users`).subscribe({
      next: (data) => {
        this.users = Array.isArray(data) ? data : [];
        this.isLoading = false;
        this.applyFilter(this.currentFilter);
      },
      error: (err) => {
        console.error('Error fetching users:', err);
        this.isLoading = false;
        this.loadError = err?.status
          ? `Failed to load users (HTTP ${err.status}). Make sure the backend server is running.`
          : 'Failed to load users. Make sure the backend server is running.';
        this.cdr.detectChanges();
      }
    });
  }

  applyFilter(filterType: string): void {
    this.currentFilter = filterType;
    
    if (filterType === 'ALL') {
      this.filteredUsers = [...this.users];
    } else if (filterType === 'STAFF') {
      // Maps the STAFF button to the CASHIER role in the database
      this.filteredUsers = this.users.filter(u => u.role.toUpperCase() === 'CASHIER' || u.role.toUpperCase() === 'STAFF');
    } else {
      // Filters exactly by ADMIN or CUSTOMER
      this.filteredUsers = this.users.filter(u => u.role.toUpperCase() === filterType);
    }
    
    this.cdr.detectChanges(); // Force UI update
  }

  togglePanelMenu(): void {
    this.isPanelMenuOpen = !this.isPanelMenuOpen;
  }

  goToAdminDashboard(): void {
    this.isPanelMenuOpen = false;
    this.router.navigate(['/admin']);
  }

  goToMenuManagement(): void {
    this.isPanelMenuOpen = false;
    this.router.navigate(['/admin-menu-management']);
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
}