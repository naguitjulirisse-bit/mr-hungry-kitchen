import { Component, OnInit, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { HttpClient } from '@angular/common/http';

export interface User {
  id: number;
  email: string;
  username: string;
  status: string;
  role: string;
  password?: string; // Optional for editing
}

@Component({
  selector: 'app-account-information',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './account-information.html',
  styleUrls: ['./account-information.css']
})
export class AccountInformationComponent implements OnInit {
  private apiUrl = '/api'; 
  
  users: User[] = [];
  filteredUsers: User[] = [];
  currentFilter: string = 'ALL';
  isLoading: boolean = false;
  loadError: string = '';

  // --- Modal State Variables ---
  isEditModalOpen: boolean = false;
  isRolePanelOpen: boolean = false;
  editingUser: User = { id: 0, email: '', username: '', status: '', role: '', password: '' };

  constructor(
    private router: Router, 
    private http: HttpClient,
    private cdr: ChangeDetectorRef
  ) {}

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
      this.filteredUsers = this.users.filter(u => u.role.toUpperCase() === 'CASHIER' || u.role.toUpperCase() === 'STAFF');
    } else {
      this.filteredUsers = this.users.filter(u => u.role.toUpperCase() === filterType);
    }
    this.cdr.detectChanges(); 
  }

  // --- MODAL ACTIONS ---
  openEditModal(user: User): void {
    // Clone the user so live table doesn't change until saved, and clear password field
    this.editingUser = { ...user, password: '' };
    this.isEditModalOpen = true;
    this.isRolePanelOpen = false; // Ensure role panel is closed initially
  }

  closeEditModal(): void {
    this.isEditModalOpen = false;
    this.isRolePanelOpen = false;
  }

  toggleStatus(): void {
  this.editingUser.status = this.editingUser.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
} 

  toggleRolePanel(): void {
    this.isRolePanelOpen = !this.isRolePanelOpen;
  }

selectRole(role: string) {
  // Update the editing user's role to exactly what was clicked
  this.editingUser.role = role;
  
  // Close the dropdown after selecting
  this.isRolePanelOpen = false; 
}

  // --- DATABASE ACTIONS ---
saveUserChanges(): void {
  const userToSave = { ...this.editingUser };

  this.http.put(`${this.apiUrl}/users/${userToSave.id}`, userToSave).subscribe({
    next: () => {
      this.closeEditModal();
      this.fetchUsers(); // Refresh the table list live
    },
    error: (err) => {
      console.error('Failed to update user:', err);
      alert(err?.error?.message || 'Failed to update user in the database.');
    }
  });
}

  deleteUser(userId: number, username: string): void {
    if (confirm(`Are you sure you want to delete ${username}'s account?`)) {
      this.http.delete(`${this.apiUrl}/users/${userId}`).subscribe({
        next: () => {
          this.users = this.users.filter(u => u.id !== userId);
          this.applyFilter(this.currentFilter); 
        },
        error: (err) => console.error('Failed to delete user:', err)
      });
    }
  }

  goBack(): void {
    this.router.navigate(['/system-audit']);
  }
}