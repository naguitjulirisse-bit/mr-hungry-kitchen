import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { AdminMenuManagementComponent } from './admin-menu-management';

describe('AdminMenuManagementComponent', () => {
  let component: AdminMenuManagementComponent;
  let fixture: ComponentFixture<AdminMenuManagementComponent>;
  let httpMock: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [AdminMenuManagementComponent],
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([])],
    }).compileComponents();

    httpMock = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(AdminMenuManagementComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
    httpMock.expectOne('/api/menu-data').flush({
      categories: ['RICE MEALS'],
      items: [{
        id: '1',
        name: 'CHICKEN MEAL',
        category: 'RICE MEALS',
        status: 'AVAILABLE',
        price: 100
      }],
      deals: []
    });
    fixture.detectChanges();
  });

  afterEach(() => {
    httpMock.verify();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('renames a category and updates the active filter and its menu items', () => {
    component.setCategory('RICE MEALS');
    fixture.detectChanges();
    const editButton = fixture.nativeElement.querySelector(
      '[aria-label="Edit RICE MEALS category"]'
    ) as HTMLButtonElement;
    editButton.click();
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('EDIT CATEGORY');

    component.editCategoryName = '  LUNCH  ';
    fixture.nativeElement.querySelector('.category-edit-card .btn-apply-edit').click();

    const request = httpMock.expectOne('/api/categories/RICE%20MEALS');
    expect(request.request.method).toBe('PUT');
    expect(request.request.body).toEqual({ name: 'LUNCH' });
    request.flush({ message: 'Category updated.' });

    expect(component.categories).toEqual(['ALL', 'LUNCH']);
    expect(component.activeCategory).toBe('LUNCH');
    expect(component.menuItems[0].category).toBe('LUNCH');
    expect(component.selectedEditCategory).toBeNull();
  });
});