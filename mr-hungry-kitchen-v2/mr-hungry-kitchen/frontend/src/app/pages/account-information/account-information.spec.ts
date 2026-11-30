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
    this.http.get<User[]>(`${this.apiUrl}/users`).subscribe({
      next: (data) => {
        this.users = data;
        this.applyFilter(this.currentFilter); 
      },
      error: (err) => console.error('Error fetching users:', err)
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

  selectRole(newRole: string): void {
    this.editingUser.role = newRole;
    this.isRolePanelOpen = false;
  }

  // --- DATABASE ACTIONS ---
  saveUserChanges(): void {
    this.http.put(`${this.apiUrl}/users/${this.editingUser.id}`, this.editingUser).subscribe({
      next: () => {
        this.fetchUsers(); // Refresh the table with new data
        this.closeEditModal();
        alert('User updated successfully!');
      },
      error: (err) => console.error('Failed to update user:', err)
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