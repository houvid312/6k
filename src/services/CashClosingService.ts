import { CashClosing, CashOpening, DenominationCount } from '../domain/entities';
import { ClosingStatus } from '../domain/enums';
import { ICashClosingRepository, ISaleRepository, IExpenseRepository, ICashOpeningRepository, IScheduleRepository, IAttendanceRepository, IWorkerRepository, IStoreRepository } from '../domain/interfaces/repositories';
import { AlertService } from './AlertService';
import { getRrhhDayOfWeek, toColombiaTimestamp } from '../utils/time';

/** Denomination values matching the DenominationCount keys. */
const DENOMINATION_VALUES: Record<keyof DenominationCount, number> = {
  bills100k: 100000,
  bills50k: 50000,
  bills20k: 20000,
  bills10k: 10000,
  bills5k: 5000,
  bills2k: 2000,
  coins: 1,
};

function calculateDiscrepancy(
  actualTotal: number,
  expectedTotal: number,
  expenses: number,
  openingBase: number,
): number {
  return actualTotal - openingBase - (expectedTotal - expenses);
}

export class CashClosingService {
  constructor(
    private cashClosingRepo: ICashClosingRepository,
    private saleRepo: ISaleRepository,
    private expenseRepo: IExpenseRepository,
    private alertService?: AlertService,
    private cashOpeningRepo?: ICashOpeningRepository,
    private scheduleRepo?: IScheduleRepository,
    private attendanceRepo?: IAttendanceRepository,
    private workerRepo?: IWorkerRepository,
    private storeRepo?: IStoreRepository,
  ) {}

  /**
   * Calculates total cash from denomination counts.
   */
  calculateDenominationTotal(denominations: DenominationCount): number {
    let total = 0;
    for (const [key, value] of Object.entries(DENOMINATION_VALUES)) {
      total += (denominations[key as keyof DenominationCount] ?? 0) * value;
    }
    return total;
  }

  /**
   * Creates a cash closing in DRAFT status with auto-calculated discrepancy.
   * Generates alerts immediately so they can be reviewed.
   */
  async createClosing(
    storeId: string,
    date: string,
    denominations: DenominationCount,
    bankTotal: number,
    expenses: number,
  ): Promise<CashClosing> {
    const summary = await this.saleRepo.getDailySummary(storeId, date);
    const effectiveBankTotal = (bankTotal !== undefined && bankTotal !== null) ? bankTotal : summary.totalBankAmount;
    const cashTotal = this.calculateDenominationTotal(denominations);
    const actualTotal = cashTotal + effectiveBankTotal;
    const openingBase = await this.getOpeningBase(storeId, date);

    const expectedTotal = summary.totalAmount;
    const discrepancy = actualTotal - openingBase - (expectedTotal - summary.totalCreditAmount - expenses);

    const closing = await this.cashClosingRepo.create({
      storeId,
      date,
      denominations,
      bankTotal: effectiveBankTotal,
      expectedTotal,
      actualTotal,
      discrepancy,
      expenses,
      status: ClosingStatus.DRAFT,
    } as Omit<CashClosing, 'id'>);

    // Generate alerts for review
    await this.generateAlerts(storeId, date);

    return closing;
  }

  /**
   * Updates a closing (only allowed in DRAFT or CONFIRMED status).
   * Recalculates discrepancy and regenerates alerts.
   */
  async updateClosing(
    id: string,
    storeId: string,
    date: string,
    denominations: DenominationCount,
    bankTotal: number,
    expenses: number,
  ): Promise<CashClosing> {
    const existing = await this.cashClosingRepo.getByDate(storeId, date);
    if (!existing) throw new Error('Cierre no encontrado');
    if (existing.status !== ClosingStatus.DRAFT) {
      throw new Error('Devuelve el cierre a borrador antes de editar el periodo');
    }

    const summary = await this.saleRepo.getDailySummary(storeId, date);
    const effectiveBankTotal = (bankTotal !== undefined && bankTotal !== null) ? bankTotal : summary.totalBankAmount;
    const cashTotal = this.calculateDenominationTotal(denominations);
    const actualTotal = cashTotal + effectiveBankTotal;
    const openingBase = await this.getOpeningBase(storeId, date);

    const expectedTotal = summary.totalAmount;
    const discrepancy = actualTotal - openingBase - (expectedTotal - summary.totalCreditAmount - expenses);

    const closing = await this.cashClosingRepo.update(id, {
      denominations,
      bankTotal: effectiveBankTotal,
      expectedTotal,
      actualTotal,
      discrepancy,
      expenses,
    });

    // Regenerate alerts with updated data
    await this.generateAlerts(storeId, date);

    return closing;
  }

  /**
   * Collaborator confirms the closing.
   */
  async confirmClosing(id: string, workerId: string): Promise<CashClosing> {
    return this.cashClosingRepo.updateStatus(id, ClosingStatus.CONFIRMED, workerId);
  }

  /**
   * Admin returns closing to DRAFT for corrections.
   */
  async returnToDraft(id: string): Promise<CashClosing> {
    return this.cashClosingRepo.updateStatus(id, ClosingStatus.DRAFT);
  }

  /**
   * Admin approves the closing (locks it).
   */
  async approveClosing(id: string, workerId: string): Promise<CashClosing> {
    const closing = await this.cashClosingRepo.updateStatus(id, ClosingStatus.APPROVED, workerId);

    // H3: Auto-load attendance hours after closing approval
    try {
      await this.autoLoadAttendance(closing.storeId, closing.date);
    } catch {
      // Don't fail closing if attendance auto-load fails
    }

    return closing;
  }

  /**
   * Regenerates alerts for a given store and date.
   * Can be called independently from the validaciones screen.
   */
  async regenerateAlerts(storeId: string, date: string): Promise<void> {
    await this.generateAlerts(storeId, date);
  }

  /**
   * Gets expected totals from daily sales.
   */
  async getDailyExpected(storeId: string, date: string) {
    return this.saleRepo.getDailySummary(storeId, date);
  }

  /**
   * Gets a cash closing by store and date.
   */
  async getClosingByDate(storeId: string, date: string): Promise<CashClosing | null> {
    return this.cashClosingRepo.getByDate(storeId, date);
  }

  /**
   * Gets all closings for a store in a date range.
   */
  async getClosingsByDateRange(
    storeId: string,
    from: string,
    to: string,
  ): Promise<CashClosing[]> {
    return this.cashClosingRepo.getByDateRange(storeId, from, to);
  }

  // --- Cash Opening ---

  /**
   * Creates a cash opening for the day.
   */
  async createOpening(
    storeId: string,
    date: string,
    denominations: DenominationCount,
    openedBy?: string,
  ): Promise<CashOpening> {
    if (!this.cashOpeningRepo) throw new Error('CashOpeningRepository not configured');
    const total = this.calculateDenominationTotal(denominations);
    return this.cashOpeningRepo.create({ storeId, date, denominations, total, openedBy });
  }

  /**
   * Checks if there's already a cash opening for today.
   */
  async hasOpeningForToday(storeId: string, date: string): Promise<boolean> {
    if (!this.cashOpeningRepo) return true; // Skip gate if repo not configured
    const opening = await this.cashOpeningRepo.getByDate(storeId, date);
    return opening !== null;
  }

  /**
   * Gets the opening for a given date (used by closing to calculate discrepancy).
   */
  async getOpeningByDate(storeId: string, date: string): Promise<CashOpening | null> {
    if (!this.cashOpeningRepo) return null;
    return this.cashOpeningRepo.getByDate(storeId, date);
  }

  /**
   * Updates or creates the cash opening base for a given date (Admin power).
   */
  async updateOpeningBase(
    storeId: string,
    date: string,
    newTotal: number,
    updatedBy?: string,
  ): Promise<CashOpening> {
    if (!this.cashOpeningRepo) throw new Error('CashOpeningRepository not configured');
    const existing = await this.cashOpeningRepo.getByDate(storeId, date);
    const denoms = existing?.denominations ?? {
      bills100k: 0, bills50k: 0, bills20k: 0, bills10k: 0, bills5k: 0, bills2k: 0, coins: newTotal
    };
    return this.cashOpeningRepo.upsert({
      storeId,
      date,
      total: newTotal,
      denominations: denoms,
      openedBy: updatedBy ?? existing?.openedBy,
    });
  }

  // --- Private ---

  /**
   * Preloads draft attendance suggestions from schedules after closing approval.
   */
  private async autoLoadAttendance(storeId: string, date: string): Promise<void> {
    if (!this.scheduleRepo || !this.attendanceRepo || !this.workerRepo) return;

    const adjustedDay = getRrhhDayOfWeek(new Date(`${date}T12:00:00-05:00`));
    const schedules = await this.scheduleRepo.getByStore(storeId);
    const daySchedules = schedules.filter((s) => s.dayOfWeek === adjustedDay);
    const existingAttendance = await this.attendanceRepo.getByDate(storeId, date);

    const workers = await this.workerRepo.getByStore(storeId);
    const workerMap = new Map(workers.map((w) => [w.id, w]));
    const existingScheduleIds = new Set(
      existingAttendance
        .filter((attendance) => attendance.scheduleId)
        .map((attendance) => attendance.scheduleId),
    );

    for (const schedule of daySchedules) {
      const worker = workerMap.get(schedule.workerId);
      if (!worker || !worker.isActive) continue;
      if (existingScheduleIds.has(schedule.id)) continue;

      await this.attendanceRepo.create({
        date,
        workerId: schedule.workerId,
        storeId,
        scheduleId: schedule.id,
        scheduledHours: schedule.hours,
        actualHours: 0,
        hourlyRate: worker.hourlyRate,
        subtotal: 0,
        checkIn: toColombiaTimestamp(date, schedule.startTime),
        checkOut: toColombiaTimestamp(date, schedule.endTime),
        notes: 'Precargado desde cierre de caja',
        isUnplanned: false,
        source: 'CLOSING',
        status: 'DRAFT',
      });
    }
  }

  private async generateAlerts(storeId: string, date: string): Promise<void> {
    if (!this.alertService) return;
    try {
      await this.alertService.triggerPostClosingValidation(storeId, date);
    } catch {
      // Don't fail the cash closing if alert generation fails
    }
  }

  private async getOpeningBase(storeId: string, date: string): Promise<number> {
    if (this.cashOpeningRepo) {
      const opening = await this.cashOpeningRepo.getByDate(storeId, date);
      if (opening !== null) return opening.total;
    }
    if (this.storeRepo) {
      const store = await this.storeRepo.getById(storeId);
      return store && !store.isProductionCenter ? (store.initialCashBase ?? 0) : 0;
    }
    return 0;
  }
}
