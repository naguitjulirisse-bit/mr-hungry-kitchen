import { ComponentFixture, TestBed } from '@angular/core/testing';
import { SystemAuditComponent } from './system-audit';

describe('SystemAudit', () => {
  let component: SystemAuditComponent;
  let fixture: ComponentFixture<SystemAuditComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [SystemAuditComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(SystemAuditComponent);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });
});
