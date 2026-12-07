import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { View, StyleSheet, Alert, Platform, ScrollView } from 'react-native';
import { Card, Text, Button, Chip, Divider, IconButton, Portal, Modal, TextInput, useTheme } from 'react-native-paper';
import { router, useFocusEffect } from 'expo-router';
import { ScreenContainer } from '../../../src/components/common/ScreenContainer';
import { StoreSelector } from '../../../src/components/common/StoreSelector';
import { KpiCard } from '../../../src/components/common/KpiCard';
import { LoadingIndicator } from '../../../src/components/common/LoadingIndicator';
import { CurrencyInput } from '../../../src/components/common/CurrencyInput';
import { useDI } from '../../../src/di/providers';
import { useAppStore } from '../../../src/stores/useAppStore';
import { Sale, Expense, Purchase, Transfer, CashClosing, CashAuditEntry, DenominationCount, Income, Supply, Product, Store } from '../../../src/domain/entities';
import { AccountingPnL } from '../../../src/domain/interfaces/repositories';
import { DenominationCounter } from '../../../src/components/ventas/DenominationCounter';
import { InventoryLevel, PaymentMethod, ClosingStatus, UserRole } from '../../../src/domain/enums';
import { formatCOP } from '../../../src/utils/currency';
import { formatDate, formatDateTime, toISODate, toISODateTZ, todayColombia } from '../../../src/utils/dates';
import { supabase } from '../../../src/lib/supabase';

function getColombiaDateKey(dateStr: string): string {
  if (!dateStr) return '';
  const d = new Date(dateStr.includes('T') ? dateStr : `${dateStr}T12:00:00-05:00`);
  if (isNaN(d.getTime())) return dateStr.split('T')[0];
  return toISODateTZ(d);
}

interface InventoryValuationRow {
  supplyName: string;
  quantityGrams: number;
  gramsPerBag: number;
  equivalentBags: number;
  unitPriceCop: number;
  totalValueCop: number;
}

interface WriteoffValuationRow {
  date: string;
  supplyName: string;
  quantityGrams: number;
  reason: string;
  notes: string;
  totalValueCop: number;
}

const TREASURY_BANK_DEPOSIT_CAT = 'Consignación a Banco';
const TREASURY_BANK_WITHDRAWAL_CAT = 'Retiro de Banco';

function isAssetSwapIncomeCategory(category?: string): boolean {
  return (
    category === 'Abono Cartera' ||
    category === 'Traslado' ||
    category === TREASURY_BANK_DEPOSIT_CAT ||
    category === TREASURY_BANK_WITHDRAWAL_CAT
  );
}

function getStoreInitialBase(store?: Pick<Store, 'isProductionCenter' | 'initialCashBase'>): number {
  if (!store || store.isProductionCenter) return 0;
  return store.initialCashBase ?? 0;
}

interface CashAuditRow {
  date: string;
  status: CashClosing['status'] | 'AUDIT' | 'DRAFT';
  source: 'CLOSING' | 'MANUAL';
  openingBase: number;
  baseChange?: number;
  expectedTotal: number;
  expenses: number;
  theoreticalTotal: number;
  actualTotal: number;
  discrepancy: number;
  notes: string;
  bills100k: number;
  bills50k: number;
  bills20k: number;
  bills10k: number;
  bills5k: number;
  bills2k: number;
  coins: number;
  bankTotal: number;
  cartera: number;
}

export interface StoreStockValuation {
  storeId: string;
  storeName: string;
  isProductionCenter: boolean;
  itemCount: number;
  totalValueCop: number;
}

export type ContabilidadView = 'general' | 'diaria' | 'rentabilidad' | 'cierres';

type ExcelCell = string | number | null | { value: string | number | null; style?: string };

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function currencyCell(value: number): ExcelCell {
  return { value, style: 'Currency' };
}

function decimalCell(value: number): ExcelCell {
  return { value: Number(value.toFixed(2)), style: 'Decimal' };
}

function buildExcelCell(cell: ExcelCell, isHeader = false): string {
  const normalized = typeof cell === 'object' && cell !== null && 'value' in cell
    ? cell
    : { value: cell, style: undefined };
  const value = normalized.value ?? '';
  const type = typeof value === 'number' ? 'Number' : 'String';
  const style = isHeader ? 'Header' : normalized.style;
  const styleAttr = style ? ` ss:StyleID="${style}"` : '';
  const text = type === 'Number' ? String(value) : escapeXml(String(value));
  return `<Cell${styleAttr}><Data ss:Type="${type}">${text}</Data></Cell>`;
}

function buildExcelWorksheet(name: string, rows: ExcelCell[][]): string {
  const safeName = escapeXml(name.slice(0, 31));
  const xmlRows = rows.map((row, rowIndex) => (
    `<Row>${row.map((cell) => buildExcelCell(cell, rowIndex === 0)).join('')}</Row>`
  )).join('');

  return `
    <Worksheet ss:Name="${safeName}">
      <Table>${xmlRows}</Table>
      <WorksheetOptions xmlns="urn:schemas-microsoft-com:office:excel">
        <FreezePanes/>
        <FrozenNoSplit/>
        <SplitHorizontal>1</SplitHorizontal>
        <TopRowBottomPane>1</TopRowBottomPane>
        <ActivePane>2</ActivePane>
      </WorksheetOptions>
    </Worksheet>
  `;
}

function buildExcelWorkbook(sheets: { name: string; rows: ExcelCell[][] }[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook
  xmlns="urn:schemas-microsoft-com:office:spreadsheet"
  xmlns:o="urn:schemas-microsoft-com:office:office"
  xmlns:x="urn:schemas-microsoft-com:office:excel"
  xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
  <Styles>
    <Style ss:ID="Header">
      <Font ss:Bold="1" ss:Color="#FFFFFF"/>
      <Interior ss:Color="#E63946" ss:Pattern="Solid"/>
    </Style>
    <Style ss:ID="Currency">
      <NumberFormat ss:Format="$#,##0;-$#,##0"/>
    </Style>
    <Style ss:ID="Decimal">
      <NumberFormat ss:Format="#,##0.00"/>
    </Style>
  </Styles>
  ${sheets.map((sheet) => buildExcelWorksheet(sheet.name, sheet.rows)).join('')}
</Workbook>`;
}

function isValidISODate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  return toISODate(new Date(`${value}T12:00:00`)) === value;
}

function getMonthToDateRange() {
  const today = todayColombia();
  const currentDate = new Date(`${today}T12:00:00`);
  return {
    start: toISODate(new Date(currentDate.getFullYear(), currentDate.getMonth(), 1)),
    end: today,
  };
}

function getYearToDateRange() {
  const today = todayColombia();
  const currentDate = new Date(`${today}T12:00:00`);
  return {
    start: `${currentDate.getFullYear()}-01-01`,
    end: today,
  };
}

function getClosingStatusLabel(status: CashClosing['status'] | 'AUDIT' | 'DRAFT'): string {
  if (status === 'AUDIT') return 'Conteo manual';
  if (status === 'APPROVED') return 'Aprobado';
  if (status === 'CONFIRMED') return 'Confirmado';
  return 'Borrador';
}

export default function ContabilidadScreen() {
  const theme = useTheme();
  const {
    saleService,
    expenseRepo,
    saleRepo,
    cashClosingService,
    cashAuditRepo,
    purchaseRepo,
    transferRepo,
    inventoryRepo,
    supplyRepo,
    recipeRepo,
    writeoffRepo,
    productRepo,
    creditRepo,
    incomeRepo,
  } = useDI();
  const { selectedStoreId, stores, userRole, setSelectedStore } = useAppStore();
  const selectedStore = stores.find((s) => s.id === selectedStoreId);
  const isGerente = userRole === UserRole.GERENTE;
  const isAdminLocal = userRole === UserRole.ADMIN_LOCAL;
  const canViewPL = isGerente || isAdminLocal;

  type ContaPeriod = 'hoy' | 'ayer' | 'semana' | 'mes' | 'año' | 'rango';
  const [period, setPeriod] = useState<ContaPeriod>('año');
  const [filterPeriod, setFilterPeriod] = useState<ContaPeriod>('año');
  const [appliedStoreId, setAppliedStoreId] = useState(
    userRole === UserRole.GERENTE ? 'consolidado' : selectedStoreId
  );
  const isConsolidado = appliedStoreId === 'consolidado';
  const appliedStore = isConsolidado ? undefined : (stores.find((s) => s.id === appliedStoreId) ?? selectedStore);
  const isProductionCenter = !isConsolidado && (appliedStore?.isProductionCenter ?? false);
  const foundingInitialBase = useMemo(() => {
    if (isConsolidado) {
      return stores.reduce((sum, s) => sum + getStoreInitialBase(s), 0);
    }
    return getStoreInitialBase(appliedStore);
  }, [isConsolidado, stores, appliedStore]);
  const initialRange = getYearToDateRange();
  const [rangeStartDraft, setRangeStartDraft] = useState(initialRange.start);
  const [rangeEndDraft, setRangeEndDraft] = useState(initialRange.end);
  const [rangeStartDate, setRangeStartDate] = useState(initialRange.start);
  const [rangeEndDate, setRangeEndDate] = useState(initialRange.end);
  const now = new Date();
  const MONTH_NAMES = [
    'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
    'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
  ];
  const [closingMonth, setClosingMonth] = useState(now.getMonth());
  const [closingYear, setClosingYear] = useState(now.getFullYear());

  const goToPreviousClosingMonth = () => {
    if (closingMonth === 0) {
      setClosingMonth(11);
      setClosingYear((y) => y - 1);
    } else {
      setClosingMonth((m) => m - 1);
    }
  };

  const goToNextClosingMonth = () => {
    if (closingMonth === 11) {
      setClosingMonth(0);
      setClosingYear((y) => y + 1);
    } else {
      setClosingMonth((m) => m + 1);
    }
  };

  const isClosingMonthFuture =
    closingYear > now.getFullYear() ||
    (closingYear === now.getFullYear() && closingMonth >= now.getMonth());

  const [activeView, setActiveView] = useState<ContabilidadView>('general');

  const [ingresos, setIngresos] = useState(0);
  const [egresos, setEgresos] = useState(0);
  const [generalIngresos, setGeneralIngresos] = useState(0);
  const [generalEgresos, setGeneralEgresos] = useState(0);
  const [approvedClosingsSalesSum, setApprovedClosingsSalesSum] = useState(0);
  const [approvedClosingsExpensesNetSum, setApprovedClosingsExpensesNetSum] = useState(0);
  const [localStoresIncome, setLocalStoresIncome] = useState(0);
  const [salesIncome, setSalesIncome] = useState(0);
  const [fixedExpenses, setFixedExpenses] = useState(0);
  const [variableExpenses, setVariableExpenses] = useState(0);
  const [internalTransferIncome, setInternalTransferIncome] = useState(0);
  const [operatingExpenses, setOperatingExpenses] = useState(0);
  const [purchaseExpenses, setPurchaseExpenses] = useState(0);
  const [internalTransferExpenses, setInternalTransferExpenses] = useState(0);
  const [inventoryAssetValue, setInventoryAssetValue] = useState(0);
  const [soldInventoryCost, setSoldInventoryCost] = useState(0);
  const [localDirectSuppliesCost, setLocalDirectSuppliesCost] = useState(0);
  const [investmentAndMarketingExpenses, setInvestmentAndMarketingExpenses] = useState(0);
  const [investmentExpensesByCategory, setInvestmentExpensesByCategory] = useState<{ category: string; total: number }[]>([]);
  const [capitalIncomesSum, setCapitalIncomesSum] = useState(0);
  const [operatingReimbursementsSum, setOperatingReimbursementsSum] = useState(0);
  const [operatingReimbursementsList, setOperatingReimbursementsList] = useState<Income[]>([]);
  const [capitalIncomesList, setCapitalIncomesList] = useState<Income[]>([]);
  const [writeoffInventoryCost, setWriteoffInventoryCost] = useState(0);
  const [recentSales, setRecentSales] = useState<Sale[]>([]);
  const [recentExpenses, setRecentExpenses] = useState<Expense[]>([]);
  const [recentPurchases, setRecentPurchases] = useState<Purchase[]>([]);
  const [recentIncomingTransfers, setRecentIncomingTransfers] = useState<Transfer[]>([]);
  const [recentOutgoingTransfers, setRecentOutgoingTransfers] = useState<Transfer[]>([]);
  const [periodLabel, setPeriodLabel] = useState('');
  const [reportSales, setReportSales] = useState<Sale[]>([]);
  const [reportExpenses, setReportExpenses] = useState<Expense[]>([]);
  const [reportIncomes, setReportIncomes] = useState<Income[]>([]);
  const [reportPurchases, setReportPurchases] = useState<Purchase[]>([]);
  const [reportIncomingTransfers, setReportIncomingTransfers] = useState<Transfer[]>([]);
  const [reportOutgoingTransfers, setReportOutgoingTransfers] = useState<Transfer[]>([]);
  const [reportClosings, setReportClosings] = useState<CashClosing[]>([]);
  const [storeStockValuations, setStoreStockValuations] = useState<StoreStockValuation[]>([]);
  const [advancesTotal, setAdvancesTotal] = useState(0);
  const [dividendosTotal, setDividendosTotal] = useState(0);
  const [cashSalesSum, setCashSalesSum] = useState(0);
  const [bankSalesSum, setBankSalesSum] = useState(0);
  const [otherIncomesSum, setOtherIncomesSum] = useState(0);
  const [suppliesExpensesSum, setSuppliesExpensesSum] = useState(0);
  const [payrollExpensesSum, setPayrollExpensesSum] = useState(0);
  const [operationsExpensesSum, setOperationsExpensesSum] = useState(0);
  const [cashFlowExpensesByCategory, setCashFlowExpensesByCategory] = useState<{ category: string; total: number }[]>([]);
  const [operatingExpensesByCategory, setOperatingExpensesByCategory] = useState<{ category: string; total: number }[]>([]);
  const [inventoryValuationRows, setInventoryValuationRows] = useState<InventoryValuationRow[]>([]);
  const [writeoffValuationRows, setWriteoffValuationRows] = useState<WriteoffValuationRow[]>([]);
  const [cashAuditRows, setCashAuditRows] = useState<CashAuditRow[]>([]);
  const [cashAuditYear, setCashAuditYear] = useState('');
  const [loading, setLoading] = useState(false);
  const [hasAppliedFilter, setHasAppliedFilter] = useState(true);

  // C1: Daily audit
  const [openingBase, setOpeningBase] = useState(0);
  const [todayCashSales, setTodayCashSales] = useState(0);
  const [todayCashExpenses, setTodayCashExpenses] = useState(0);
  const [closingActual, setClosingActual] = useState<number | null>(null);

  // Edit expense modal
  const [editModalVisible, setEditModalVisible] = useState(false);
  const [editingExpense, setEditingExpense] = useState<Expense | null>(null);
  const [editDescription, setEditDescription] = useState('');
  const [editAmount, setEditAmount] = useState(0);
  const [deleteExpenseModalVisible, setDeleteExpenseModalVisible] = useState(false);
  const [deletingExpense, setDeletingExpense] = useState<Expense | null>(null);
  const [isDeletingExpense, setIsDeletingExpense] = useState(false);
  const [deleteExpenseError, setDeleteExpenseError] = useState('');
  const [auditModalVisible, setAuditModalVisible] = useState(false);
  const [auditDate, setAuditDate] = useState(todayColombia());
  const [auditActualTotal, setAuditActualTotal] = useState(0);
  const [auditNotes, setAuditNotes] = useState('');
  const [auditSaving, setAuditSaving] = useState(false);
  const [auditError, setAuditError] = useState('');
  const [auditDenominations, setAuditDenominations] = useState<DenominationCount>({
    bills100k: 0,
    bills50k: 0,
    bills20k: 0,
    bills10k: 0,
    bills5k: 0,
    bills2k: 0,
    coins: 0,
  });
  const [auditBankTotal, setAuditBankTotal] = useState(0);
  const [auditCartera, setAuditCartera] = useState(0);
  const [dbCartera, setDbCartera] = useState(0);
  const [dbCuentasPorPagar, setDbCuentasPorPagar] = useState(0);
  const [openingsMap, setOpeningsMap] = useState<Record<string, number>>({});

  // States for general cash breakdown
  const [latestTheoreticalCash, setLatestTheoreticalCash] = useState(0);
  const [latestTheoreticalBank, setLatestTheoreticalBank] = useState(0);
  const [latestTheoreticalCartera, setLatestTheoreticalCartera] = useState(0);
  const [latestTheoreticalBase, setLatestTheoreticalBase] = useState(0);
  const [latestBaseMove, setLatestBaseMove] = useState<{ date: string; delta: number } | null>(null);
  const [globalLatestActualTotal, setGlobalLatestActualTotal] = useState(0);
  const [auditBase, setAuditBase] = useState(0);

  // States for verification and approval modal
  const [approvingClosing, setApprovingClosing] = useState<CashClosing | null>(null);
  const [approvingLoading, setApprovingLoading] = useState(false);
  const [closingDenoms, setClosingDenoms] = useState<DenominationCount>({
    bills100k: 0,
    bills50k: 0,
    bills20k: 0,
    bills10k: 0,
    bills5k: 0,
    bills2k: 0,
    coins: 0,
  });
  const [closingBankTotal, setClosingBankTotal] = useState(0);
  const [closingExpenses, setClosingExpenses] = useState(0);
  const [closingDate, setClosingDate] = useState('');
  const [closingExpected, setClosingExpected] = useState(0);
  const [closingOpeningBase, setClosingOpeningBase] = useState(0);
  const [closingCreditSales, setClosingCreditSales] = useState(0);

  // Helper date function for chronological lists
  const getDatesInRange = (startStr: string, endStr: string) => {
    const dates: string[] = [];
    const curr = new Date(`${startStr}T12:00:00`);
    const end = new Date(`${endStr}T12:00:00`);
    while (curr <= end) {
      const y = curr.getFullYear();
      const m = String(curr.getMonth() + 1).padStart(2, '0');
      const d = String(curr.getDate()).padStart(2, '0');
      dates.push(`${y}-${m}-${d}`);
      curr.setDate(curr.getDate() + 1);
    }
    return dates;
  };

  const loadData = useCallback(async () => {
    if (!hasAppliedFilter || !appliedStoreId) {
      setLoading(false);
      return;
    }

    setLoading(true);
    try {
      const today = todayColombia();
      let startDate: string;
      let endDate: string;

      if (activeView === 'cierres') {
        const firstDay = new Date(closingYear, closingMonth, 1);
        const lastDay = new Date(closingYear, closingMonth + 1, 0);
        startDate = toISODate(firstDay);
        endDate = toISODate(lastDay);
      } else if (period === 'hoy') {
        startDate = today;
        endDate = today;
      } else if (period === 'ayer') {
        const yesterday = new Date(today + 'T12:00:00');
        yesterday.setDate(yesterday.getDate() - 1);
        const yStr = toISODate(yesterday);
        startDate = yStr;
        endDate = yStr;
      } else if (period === 'semana') {
        const weekAgo = new Date(today + 'T12:00:00');
        weekAgo.setDate(weekAgo.getDate() - 7);
        startDate = toISODate(weekAgo);
        endDate = today;
      } else if (period === 'mes') {
        const d = new Date(today + 'T12:00:00');
        startDate = toISODate(new Date(d.getFullYear(), d.getMonth(), 1));
        endDate = today;
      } else if (period === 'año') {
        const d = new Date(today + 'T12:00:00');
        startDate = `${d.getFullYear()}-01-01`;
        endDate = today;
      } else {
        startDate = rangeStartDate;
        endDate = rangeEndDate;
      }

      const endDateTime = `${endDate}T23:59:59`;
      let sales: Sale[] = [];
      let allExpenses: Expense[] = [];
      let allIncomes: Income[] = [];
      let purchases: Purchase[] = [];
      let incomingTransfers: Transfer[] = [];
      let outgoingTransfers: Transfer[] = [];
      let storeInventory: any[] = [];
      let approvedWriteoffs: any[] = [];
      let loadedClosings: CashClosing[] = [];

      let results: any[] = [];
      if (appliedStoreId === 'consolidado') {
        const fetchPromises = stores.map(async (store) => {
          const invPromise = store.isProductionCenter
            ? Promise.all([
                inventoryRepo.getByStore(store.id, InventoryLevel.RAW),
                inventoryRepo.getByStore(store.id, InventoryLevel.PROCESSED),
              ]).then(([r, p]) => [...r, ...p])
            : inventoryRepo.getByStore(store.id, InventoryLevel.STORE);

          const [s, e, p, inc, out, inv, wo, closings, audits, inco, pnl] = await Promise.all([
            saleService.getSalesByDateRange(store.id, startDate, endDateTime, 100),
            expenseRepo.getByDateRange(store.id, startDate, endDateTime),
            purchaseRepo.getByDateRange(startDate, endDateTime, store.id),
            transferRepo.getReceivedByDestination(store.id, startDate, endDate),
            transferRepo.getReceivedByOrigin(store.id, startDate, endDate),
            invPromise,
            writeoffRepo.getApprovedByStoreAndDateRange(store.id, startDate, endDate),
            cashClosingService.getClosingsByDateRange(store.id, startDate, endDate),
            cashAuditRepo.getByDateRange(store.id, startDate, endDate),
            incomeRepo.getByDateRange(store.id, startDate, endDate),
            saleService.getAccountingPnL(store.id, startDate, endDate).catch(() => null),
          ]);
          return { s, e, p, inc, out, inv, wo, closings, audits, inco, pnl, storeIsProd: store.isProductionCenter };
        });
        results = await Promise.all(fetchPromises);
        for (const res of results) {
          sales = [...sales, ...res.s];
          allExpenses = [...allExpenses, ...res.e];
          purchases = [...purchases, ...res.p];
          incomingTransfers = [...incomingTransfers, ...res.inc];
          if (res.storeIsProd) {
            outgoingTransfers = [...outgoingTransfers, ...res.out];
          }
          storeInventory = [...storeInventory, ...res.inv];
          approvedWriteoffs = [...approvedWriteoffs, ...res.wo];
          allIncomes = [...allIncomes, ...res.inco];
          loadedClosings = [...loadedClosings, ...res.closings];
        }
      } else {
        const invPromise = isProductionCenter
          ? Promise.all([
              inventoryRepo.getByStore(appliedStoreId, InventoryLevel.RAW),
              inventoryRepo.getByStore(appliedStoreId, InventoryLevel.PROCESSED),
            ]).then(([r, p]) => [...r, ...p])
          : inventoryRepo.getByStore(appliedStoreId, InventoryLevel.STORE);

        const [s, e, p, inc, out, inv, wo, closings, audits, inco] = await Promise.all([
          saleService.getSalesByDateRange(appliedStoreId, startDate, endDateTime, 100),
          expenseRepo.getByDateRange(appliedStoreId, startDate, endDateTime),
          purchaseRepo.getByDateRange(startDate, endDateTime, appliedStoreId),
          transferRepo.getReceivedByDestination(appliedStoreId, startDate, endDate),
          transferRepo.getReceivedByOrigin(appliedStoreId, startDate, endDate),
          invPromise,
          writeoffRepo.getApprovedByStoreAndDateRange(appliedStoreId, startDate, endDate),
          cashClosingService.getClosingsByDateRange(appliedStoreId, startDate, endDate),
          cashAuditRepo.getByDateRange(appliedStoreId, startDate, endDate),
          incomeRepo.getByDateRange(appliedStoreId, startDate, endDate),
        ]);
        sales = s;
        allExpenses = e;
        purchases = p;
        incomingTransfers = inc;
        outgoingTransfers = out;
        storeInventory = inv;
        approvedWriteoffs = wo;
        allIncomes = inco;
        loadedClosings = closings;
      }

      const rawAllExpenses = [...allExpenses];
      const advancesOnly = rawAllExpenses.filter((exp) => exp.category === 'Adelanto');
      const totalAdv = advancesOnly.reduce((sum, e) => sum + e.amount, 0);
      setAdvancesTotal(totalAdv);

      const dividendosOnly = rawAllExpenses.filter((exp) => exp.category === 'Dividendos');
      const totalDiv = dividendosOnly.reduce((sum, e) => sum + e.amount, 0);
      setDividendosTotal(totalDiv);

      allExpenses = allExpenses.filter((exp) => exp.category !== 'Adelanto');

      const totalIncomingTransfers = incomingTransfers.reduce((sum, t) => sum + (t.totalPriceCop ?? 0), 0);
      const totalOutgoingTransfers = isProductionCenter || appliedStoreId === 'consolidado'
        ? outgoingTransfers.reduce((sum, t) => sum + (t.totalPriceCop ?? 0), 0)
        : 0;

      let pnlMetrics: AccountingPnL | null = null;

      if (appliedStoreId === 'consolidado') {
        let aggNetSales = 0, aggCogsTotal = 0, aggGrossProfit = 0, aggFixedExpenses = 0, aggVariableExpenses = 0, aggPayrollAdvances = 0, aggOperationalProfit = 0, aggCashSales = 0, aggBankSales = 0;
        let internalTransferRevenue = 0;
        
        for (const res of results) {
          if (res.pnl) {
            if (res.storeIsProd) {
              internalTransferRevenue += res.pnl.netSales ?? 0;
              aggCogsTotal += res.pnl.cogsTotal ?? 0;
            } else {
              aggNetSales += res.pnl.netSales ?? 0;
              aggCashSales += res.pnl.cashSales ?? 0;
              aggBankSales += res.pnl.bankSales ?? 0;
              aggCogsTotal += res.pnl.cogsTotal ?? 0;
            }
            aggFixedExpenses += res.pnl.fixedExpenses ?? 0;
            aggVariableExpenses += res.pnl.variableExpenses ?? 0;
            aggPayrollAdvances += res.pnl.payrollAdvances ?? 0;
          }
        }
        
        // Eliminate internal markup from consolidated COGS
        aggCogsTotal = Math.max(0, aggCogsTotal - internalTransferRevenue);
        aggGrossProfit = aggNetSales - aggCogsTotal;
        aggOperationalProfit = aggGrossProfit - (aggFixedExpenses + aggVariableExpenses);

        pnlMetrics = {
          netSales: aggNetSales,
          cogsTotal: aggCogsTotal,
          grossProfit: aggGrossProfit,
          fixedExpenses: aggFixedExpenses,
          variableExpenses: aggVariableExpenses,
          payrollAdvances: aggPayrollAdvances,
          operationalProfit: aggOperationalProfit,
          cashSales: aggCashSales,
          bankSales: aggBankSales,
        };
      }

      const [supplies, recipes, products, singlePnl] = await Promise.all([
        supplyRepo.getAll(false),
        recipeRepo.getAll(),
        productRepo.getAll(),
        appliedStoreId !== 'consolidado' ? saleService.getAccountingPnL(appliedStoreId, startDate, endDate).catch(() => null) : null,
      ]);

      if (appliedStoreId !== 'consolidado') {
        pnlMetrics = singlePnl;
      }
      const suppliesById = new Map<string, Supply>(supplies.map((supply) => [supply.id, supply]));
      const productsById = new Map<string, Product>(products.map((product) => [product.id, product]));
      
      const totalRevenue = pnlMetrics?.netSales ?? sales.reduce((sum, s) => sum + s.totalAmount, 0);
      const totalExpenses = allExpenses.reduce((sum, e) => sum + e.amount, 0);
      const totalPurchases = purchases.reduce((sum, p) => sum + p.priceCOP, 0);
      
      // Store RPC PnL values if available
      if (pnlMetrics) {
        setFixedExpenses(pnlMetrics.fixedExpenses);
        setVariableExpenses(pnlMetrics.variableExpenses);
      }

      const getSupplyUnitPrice = (supply: Supply | undefined, forStoreIsProd: boolean) => {
        if (!supply) return 0;
        if (forStoreIsProd) {
          return supply.productionCostCop > 0 ? supply.productionCostCop : supply.commercialPriceCop;
        }
        return supply.commercialPriceCop > 0 ? supply.commercialPriceCop : supply.productionCostCop;
      };

      const valueQuantityAtStorePrice = (supplyId: string | undefined, quantity: number) => {
        if (!supplyId || quantity <= 0) return 0;
        const supply = suppliesById.get(supplyId);
        if (!supply || supply.gramsPerBag <= 0) return 0;
        const unitPrice = getSupplyUnitPrice(supply, isProductionCenter);
        if (unitPrice <= 0) return 0;
        return (quantity / supply.gramsPerBag) * unitPrice;
      };

      const currentInventoryValue = storeInventory.reduce((sum, item) => {
        const supply = suppliesById.get(item.supplyId);
        if (!supply || supply.gramsPerBag <= 0) return sum;
        const unitPrice = getSupplyUnitPrice(supply, isProductionCenter);
        if (unitPrice <= 0) return sum;
        const equivalentBags = Math.max(item.quantityGrams, 0) / supply.gramsPerBag;
        return sum + equivalentBags * unitPrice;
      }, 0);

      const currentInventoryRows = storeInventory
        .map((item): InventoryValuationRow | null => {
          const supply = suppliesById.get(item.supplyId);
          if (!supply || supply.gramsPerBag <= 0) return null;
          const unitPrice = getSupplyUnitPrice(supply, isProductionCenter);
          if (unitPrice <= 0) return null;
          const positiveGrams = Math.max(item.quantityGrams, 0);
          const equivalentBags = positiveGrams / supply.gramsPerBag;
          return {
            supplyName: supply.name,
            quantityGrams: positiveGrams,
            gramsPerBag: supply.gramsPerBag,
            equivalentBags,
            unitPriceCop: unitPrice,
            totalValueCop: equivalentBags * unitPrice,
          };
        })
        .filter((row): row is InventoryValuationRow => !!row && row.quantityGrams > 0)
        .sort((a, b) => b.totalValueCop - a.totalValueCop);

      const recipesByProductId = new Map(recipes.map((recipe) => [recipe.productId, recipe]));
      
      let salesSoldCost = 0;
      if (pnlMetrics && !isProductionCenter) {
        salesSoldCost = pnlMetrics.cogsTotal;
      } else {
        salesSoldCost = sales.reduce((saleSum, sale) => {
          if ((sale.totalCostCop ?? 0) > 0) {
            return saleSum + (sale.totalCostCop ?? 0);
          }

          const itemCost = sale.items.reduce((itemSum, item) => {
            if ((item.totalCostCop ?? 0) > 0) {
              return itemSum + (item.totalCostCop ?? 0);
            }

            const recipe = recipesByProductId.get(item.productId);
            const recipeCost = (recipe?.ingredients ?? []).reduce(
              (sum, ingredient) => sum + valueQuantityAtStorePrice(
                ingredient.supplyId,
                ingredient.gramsPerPortion * item.portions,
              ),
              0,
            );
            const additionsCost = (item.additions ?? []).reduce(
              (sum, addition) => sum + valueQuantityAtStorePrice(
                addition.supplyId,
                addition.grams * addition.quantity,
              ),
              0,
            );
            const packagingCost = valueQuantityAtStorePrice(item.packagingSupplyId, item.packagingQuantity ?? 0);
            return itemSum + recipeCost + additionsCost + packagingCost;
          }, 0);

          const hasItemPackaging = sale.items.some((item) => !!item.packagingSupplyId);
          const legacyPackagingCost = hasItemPackaging
            ? 0
            : valueQuantityAtStorePrice(sale.packagingSupplyId, sale.packagingSupplyId ? 1 : 0);

          return saleSum + itemCost + legacyPackagingCost;
        }, 0);
      }

      let outgoingTransfersCost = 0;
      if (pnlMetrics && isProductionCenter) {
        outgoingTransfersCost = pnlMetrics.cogsTotal;
      } else {
        outgoingTransfersCost = outgoingTransfers.reduce((sum, t) => {
          if ((t.totalCostCop ?? 0) > 0) return sum + t.totalCostCop!;
          const itemsCost = (t.items ?? []).reduce((iSum, item) => {
            if ((item.totalCostCopSnapshot ?? 0) > 0) return iSum + item.totalCostCopSnapshot!;
            const sup = suppliesById.get(item.supplyId);
            const uCost = (sup?.productionCostCop ?? 0) > 0 ? sup!.productionCostCop : (sup?.commercialPriceCop ?? 0);
            return iSum + (item.bagsToSend * uCost);
          }, 0);
          return sum + itemsCost;
        }, 0);
      }

      const totalSoldInventoryCost = isProductionCenter
        ? outgoingTransfersCost
        : salesSoldCost;

      const cpStore = stores.find((s) => s.isProductionCenter);
      const cpStoreId = cpStore?.id;

      const currentWriteoffRows = (appliedStoreId === 'consolidado' ? approvedWriteoffs.filter(w => w.storeId !== cpStoreId) : approvedWriteoffs)
        .map((writeoff): WriteoffValuationRow => {
          let supplyName = 'Insumo';
          let totalValueCop = 0;

          if (writeoff.productId) {
            const product = productsById.get(writeoff.productId);
            supplyName = product ? `${product.name} (Porciones)` : 'Producto';

            const recipe = recipes.find((r) => r.productId === writeoff.productId);
            if (recipe) {
              totalValueCop = recipe.ingredients.reduce(
                (sum, ingredient) =>
                  sum + valueQuantityAtStorePrice(ingredient.supplyId, ingredient.gramsPerPortion * writeoff.quantityGrams),
                0,
              );
            }
          } else if (writeoff.supplyId) {
            const supply = suppliesById.get(writeoff.supplyId);
            supplyName = supply?.name ?? 'Insumo';
            totalValueCop = valueQuantityAtStorePrice(writeoff.supplyId, writeoff.quantityGrams);
          }

          return {
            date: formatDateTime(writeoff.createdAt),
            supplyName,
            quantityGrams: writeoff.quantityGrams,
            reason: writeoff.reason,
            notes: writeoff.notes,
            totalValueCop,
          };
        })
        .sort((a, b) => b.totalValueCop - a.totalValueCop);

      const totalWriteoffInventoryCost = currentWriteoffRows.reduce(
        (sum, writeoff) => sum + writeoff.totalValueCop,
        0,
      );

      const periodIncome = isProductionCenter
        ? (totalOutgoingTransfers + allIncomes.filter(i => !isAssetSwapIncomeCategory(i.category)).reduce((sum, inc) => sum + inc.amount, 0))
        : (totalRevenue + allIncomes.filter(i => !isAssetSwapIncomeCategory(i.category)).reduce((sum, inc) => sum + inc.amount, 0));

      const periodExpenses = appliedStoreId === 'consolidado'
        ? allExpenses.filter(e => e.category !== 'Traslado').reduce((sum, e) => sum + e.amount, 0) + totalPurchases
        : totalExpenses + totalPurchases;
      const auditYear = String(new Date(`${endDate}T12:00:00`).getFullYear());
      const auditYearStart = `${auditYear}-01-01`;
      let auditRows: CashAuditRow[] = [];
      let cashAuditYearValue = auditYear;

      if (appliedStoreId !== 'consolidado') {
        const anchorDate = '2020-01-01';

        const [credits, closings, audits, openingsRes, ledgerExpenses, ledgerPurchases, creditPaymentsRes, ledgerIncomes, ledgerSalesAggr] = await Promise.all([
          creditRepo.getAll(),
          cashClosingService.getClosingsByDateRange(appliedStoreId, anchorDate, endDate),
          cashAuditRepo.getByDateRange(appliedStoreId, anchorDate, endDate),
          supabase
            .from('cash_openings')
            .select('date,total')
            .eq('store_id', appliedStoreId)
            .gte('date', anchorDate)
            .lte('date', (() => { const p = endDate.split('-'); const d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2])); d.setDate(d.getDate() + 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })()),
          expenseRepo.getByDateRange(appliedStoreId, anchorDate, endDate),
          purchaseRepo.getByDateRange(anchorDate, endDate, appliedStoreId),
          supabase
            .from('credit_payments')
            .select('*, credit_entries(debtor_type, store_id)')
            .gte('date', anchorDate)
            .lte('date', endDate),
          incomeRepo.getByDateRange(appliedStoreId, anchorDate, endDate),
          saleService.getDailyLedgerSales(appliedStoreId, anchorDate, endDate),
        ]);

        const openingsObj: Record<string, number> = {};
        for (const o of (openingsRes.data || []) as any[]) {
          openingsObj[o.date] = o.total;
          openingsObj[`${appliedStoreId}_${o.date}`] = o.total;
        }
        setOpeningsMap(openingsObj);

        const openingsByDate = new Map<string, number>(
          (openingsRes.data || []).map((o: any) => [o.date, o.total])
        );

        const appliedStore = stores.find(s => s.id === appliedStoreId);
        const isProd = appliedStore?.isProductionCenter ?? false;
        const storeInitialBase = getStoreInitialBase(appliedStore);

        const totalCartera = isProd
          ? credits.filter(c => (c.debtorType === 'LOCAL' || c.storeId === appliedStoreId) && c.balance > 0).reduce((sum, c) => sum + c.balance, 0)
          : credits.filter(c => c.storeId === appliedStoreId && c.debtorType !== 'LOCAL' && c.balance > 0).reduce((sum, c) => sum + c.balance, 0);

        const totalCuentasPorPagar = isProd
          ? 0
          : credits.filter(c => c.storeId === appliedStoreId && c.debtorType === 'LOCAL' && c.balance > 0).reduce((sum, c) => sum + c.balance, 0);

        setDbCartera(totalCartera);
        setDbCuentasPorPagar(totalCuentasPorPagar);
        setReportClosings(closings.filter(c => c.date >= startDate));
        let runningBaseLocal = storeInitialBase;
        let prevBaseLocal = storeInitialBase;
        let recentBaseMove: { date: string; delta: number } | null = null;

        const dates = getDatesInRange(anchorDate, endDate);

        const closingsByDate = new Map(closings.map(c => [c.date, c]));
        const auditsByDate = new Map(audits.map(a => [a.date, a]));

        const cashExpensesByDate = new Map<string, number>();
        const bankExpensesByDate = new Map<string, number>();
        const cashAdvancesByDate = new Map<string, number>();
        const bankAdvancesByDate = new Map<string, number>();
        const bankSalesByDate = new Map<string, number>();

        for (const s of (ledgerSalesAggr || [])) {
          if (s.bank_sales > 0) {
            bankSalesByDate.set(s.sales_date, (bankSalesByDate.get(s.sales_date) ?? 0) + s.bank_sales);
          }
        }

        for (const exp of ledgerExpenses) {
          const expDate = getColombiaDateKey(exp.date);
          if (exp.category === 'Adelanto') {
            if (exp.paymentMethod === PaymentMethod.EFECTIVO) {
              cashAdvancesByDate.set(expDate, (cashAdvancesByDate.get(expDate) ?? 0) + exp.amount);
            } else {
              bankAdvancesByDate.set(expDate, (bankAdvancesByDate.get(expDate) ?? 0) + exp.amount);
            }
          } else if (exp.category === 'Compra Turno') {
            // Exclude Compra Turno as it is already included in closing.expenses
          } else {
            if (exp.paymentMethod === PaymentMethod.EFECTIVO) {
              cashExpensesByDate.set(expDate, (cashExpensesByDate.get(expDate) ?? 0) + exp.amount);
            } else {
              bankExpensesByDate.set(expDate, (bankExpensesByDate.get(expDate) ?? 0) + exp.amount);
            }
          }
        }

        const cashPurchasesByDate = new Map<string, number>();
        const bankPurchasesByDate = new Map<string, number>();
        for (const pur of ledgerPurchases) {
          const purDate = getColombiaDateKey(pur.timestamp);
          if (pur.paymentMethod === PaymentMethod.EFECTIVO) {
            cashPurchasesByDate.set(purDate, (cashPurchasesByDate.get(purDate) ?? 0) + pur.priceCOP);
          } else {
            bankPurchasesByDate.set(purDate, (bankPurchasesByDate.get(purDate) ?? 0) + pur.priceCOP);
          }
        }

        // Segment incomes by date and payment method
        const cashIncomesByDate = new Map<string, number>();
        const bankIncomesByDate = new Map<string, number>();
        const revenueCashIncomesByDate = new Map<string, number>();
        const revenueBankIncomesByDate = new Map<string, number>();

        for (const inc of ledgerIncomes) {
          const incDate = getColombiaDateKey(inc.date);
          const isAssetSwap = isAssetSwapIncomeCategory(inc.category);

          if (inc.category === TREASURY_BANK_WITHDRAWAL_CAT) {
            // Permuta Banco -> Efectivo: reduce saldo bancario (Efectivo Tesorería sube automáticamente) sin alterar Debe Haber
            bankIncomesByDate.set(incDate, (bankIncomesByDate.get(incDate) ?? 0) - inc.amount);
            continue;
          }

          if (inc.category === TREASURY_BANK_DEPOSIT_CAT) {
            // Permuta Efectivo -> Banco: sube saldo bancario (Efectivo Tesorería baja automáticamente) sin alterar Debe Haber
            bankIncomesByDate.set(incDate, (bankIncomesByDate.get(incDate) ?? 0) + inc.amount);
            continue;
          }

          if (inc.paymentMethod === PaymentMethod.EFECTIVO) {
            cashIncomesByDate.set(incDate, (cashIncomesByDate.get(incDate) ?? 0) + inc.amount);
            if (!isAssetSwap) {
              revenueCashIncomesByDate.set(incDate, (revenueCashIncomesByDate.get(incDate) ?? 0) + inc.amount);
            }
          } else {
            bankIncomesByDate.set(incDate, (bankIncomesByDate.get(incDate) ?? 0) + inc.amount);
            if (!isAssetSwap) {
              revenueBankIncomesByDate.set(incDate, (revenueBankIncomesByDate.get(incDate) ?? 0) + inc.amount);
            }
          }
        }

        // Segment credit payments (abonos) by date and payment method
        const cashPaymentsByDate = new Map<string, number>();
        const bankPaymentsByDate = new Map<string, number>();
        const totalPaymentsByDate = new Map<string, number>();
        const cpOutflowPaymentsByDate = new Map<string, number>();

        const creditPayments = (creditPaymentsRes.data || []) as any[];
        for (const p of creditPayments) {
          const entry = p.credit_entries;
          if (!entry) continue;

          // Skip non-confirmed payments (pending/rejected)
          const isConfirmed = p.status === 'CONFIRMED';
          if (!isConfirmed) continue;

          const pDate = getColombiaDateKey(p.date);
          const isCpCredit = entry.debtor_type === 'LOCAL';

          if (isProd) {
            if (isCpCredit || entry.store_id === appliedStoreId) {
              // ONLY add to bank/total payments if this payment does NOT have an associated income record AND is not cash
              if (!p.income_id && p.payment_method !== PaymentMethod.EFECTIVO) {
                bankPaymentsByDate.set(pDate, (bankPaymentsByDate.get(pDate) ?? 0) + p.amount);
              }
              totalPaymentsByDate.set(pDate, (totalPaymentsByDate.get(pDate) ?? 0) + p.amount);
            }
          } else {
            if (entry.store_id === appliedStoreId) {
              if (isCpCredit) {
                // El egreso del traslado en el local ya está incluido en ledgerExpenses (generalBankExp/generalCashExp).
                // No se agrega a cpOutflowPaymentsByDate para evitar descontarlo dos veces del banco del local.
              } else {
                // Inflow payment from customer
                totalPaymentsByDate.set(pDate, (totalPaymentsByDate.get(pDate) ?? 0) + p.amount);
                if (!p.income_id && !p.incomeId) {
                  if (p.payment_method === PaymentMethod.EFECTIVO) {
                    cashPaymentsByDate.set(pDate, (cashPaymentsByDate.get(pDate) ?? 0) + p.amount);
                  } else {
                    bankPaymentsByDate.set(pDate, (bankPaymentsByDate.get(pDate) ?? 0) + p.amount);
                  }
                }
              }
            }
          }
        }

        // Segment credits by date
        const creditsByDate = new Map<string, number>();
        const creditSalesByDate = new Map<string, number>();
        for (const c of credits) {
          const cDate = getColombiaDateKey(c.date);
          const isCpCredit = c.debtorType === 'LOCAL';

          if (isProd) {
            if (isCpCredit) {
              creditsByDate.set(cDate, (creditsByDate.get(cDate) ?? 0) + c.amount);
            }
          } else {
            if (c.storeId === appliedStoreId && !isCpCredit) {
              creditsByDate.set(cDate, (creditsByDate.get(cDate) ?? 0) + c.amount);
              creditSalesByDate.set(cDate, (creditSalesByDate.get(cDate) ?? 0) + c.amount);
            }
          }
        }

        const calculatedAudits: CashAuditRow[] = [];
        let sumIngresosGral = 0;
        let sumEgresosGral = 0;
        let sumApprovedClosingSales = 0;
        let sumApprovedClosingExpensesNet = 0;
        let cumInflow = 0;
        let cumOutflow = 0;
        let cumBank = 0;

        for (const date of dates) {
          const closing = closingsByDate.get(date);
          const audit = auditsByDate.get(date);

          const isApproved = closing && (closing.status === ClosingStatus.APPROVED || closing.status === ClosingStatus.CONFIRMED);

          const generalCashExp = (cashExpensesByDate.get(date) ?? 0) + (cashPurchasesByDate.get(date) ?? 0);
          const generalBankExp = (bankExpensesByDate.get(date) ?? 0) + (bankPurchasesByDate.get(date) ?? 0);

          const bankPayToday = bankPaymentsByDate.get(date) ?? 0;
          const cpOutflowPayToday = cpOutflowPaymentsByDate.get(date) ?? 0;

          const effectiveClosingBank = (isApproved && closing && closing.bankTotal > 0) ? closing.bankTotal : 0;
          const salesTransferBank = effectiveClosingBank;

          const registeredOpening = openingsByDate.get(date);
          const baseLocalToday = registeredOpening !== undefined ? registeredOpening : runningBaseLocal;
          const baseChangeToday = baseLocalToday - prevBaseLocal;
          if (baseChangeToday !== 0 && date >= startDate) {
            recentBaseMove = { date, delta: baseChangeToday };
          }

          const generalBankIncomeToday = bankIncomesByDate.get(date) ?? 0;
          const cashAdvancesToday = cashAdvancesByDate.get(date) ?? 0;
          const bankAdvancesToday = bankAdvancesByDate.get(date) ?? 0;
          
          // Exclude asset swaps (Abonos, Traslados) from inflating Theoretical Net Worth
          const revenueCashIncomeToday = revenueCashIncomesByDate.get(date) ?? 0;
          const revenueBankIncomeToday = revenueBankIncomesByDate.get(date) ?? 0;
          
          // For CP: Accrue revenue when the pizzas are sent (Credit is created), not when paid
          const cpCreditsCreatedToday = isProd ? (creditsByDate.get(date) ?? 0) : 0;

          const grossInflowToday = (isApproved ? closing.expectedTotal : 0) + revenueCashIncomeToday + revenueBankIncomeToday + cpCreditsCreatedToday;
          
          // Exclude cash advances from closing.expenses since they are asset swaps, not true expenses
          const fixedClosingExpenses = Math.max(0, (isApproved ? closing.expenses : 0) - cashAdvancesToday);
          
          const grossOutflowToday = fixedClosingExpenses + generalCashExp + generalBankExp + cpOutflowPayToday;

          cumInflow += grossInflowToday;
          cumOutflow += grossOutflowToday;
          cumBank += salesTransferBank + generalBankIncomeToday - generalBankExp - bankAdvancesToday + bankPayToday - cpOutflowPayToday;

          if (date >= startDate) {
            sumIngresosGral += grossInflowToday;
            sumEgresosGral += grossOutflowToday;
            sumApprovedClosingSales += isApproved ? closing.expectedTotal : 0;
            sumApprovedClosingExpensesNet += fixedClosingExpenses;
          }

          // Debe Haber uses the invariant founding base (storeInitialBase); daily base changes shift funds between Base Local and Treasury Cash.
          const theoreticalToday = (cumInflow - cumOutflow) + storeInitialBase;
          prevBaseLocal = baseLocalToday;
          runningBaseLocal = baseLocalToday;

          if (audit && date >= startDate) {
            calculatedAudits.push({
              date,
              status: 'AUDIT',
              source: 'MANUAL',
              openingBase: baseLocalToday,
              baseChange: baseChangeToday,
              expectedTotal: grossInflowToday,
              expenses: grossOutflowToday,
              theoreticalTotal: theoreticalToday,
              actualTotal: audit.actualTotal,
              discrepancy: audit.actualTotal - theoreticalToday,
              notes: audit.notes ?? '',
              bills100k: audit.bills100k ?? 0,
              bills50k: audit.bills50k ?? 0,
              bills20k: audit.bills20k ?? 0,
              bills10k: audit.bills10k ?? 0,
              bills5k: audit.bills5k ?? 0,
              bills2k: audit.bills2k ?? 0,
              coins: audit.coins ?? 0,
              bankTotal: audit.bankTotal,
              cartera: audit.cartera,
            });
          } else if (date >= startDate) {
            calculatedAudits.push({
              date,
              status: closing ? closing.status : 'DRAFT',
              source: 'CLOSING',
              openingBase: baseLocalToday,
              baseChange: baseChangeToday,
              expectedTotal: grossInflowToday,
              expenses: grossOutflowToday,
              theoreticalTotal: theoreticalToday,
              actualTotal: theoreticalToday,
              discrepancy: 0,
              notes: '',
              bills100k: 0,
              bills50k: 0,
              bills20k: 0,
              bills10k: 0,
              bills5k: 0,
              bills2k: 0,
              coins: 0,
              bankTotal: cumBank,
              cartera: totalCartera,
            });
          }

          if (date === dates[dates.length - 1]) {
            const finalTheoretical = (cumInflow - cumOutflow) + storeInitialBase;
            const bankVal = cumBank;
            const carteraVal = totalCartera;
            const baseVal = runningBaseLocal;
            const cashVal = Math.max(0, finalTheoretical - bankVal - carteraVal - baseVal);

            setLatestTheoreticalCash(cashVal);
            setLatestTheoreticalBank(bankVal);
            setLatestTheoreticalCartera(carteraVal);
            setLatestTheoreticalBase(baseVal);
            setLatestBaseMove(recentBaseMove);
          }
        }

        setGeneralIngresos(sumIngresosGral);
        setGeneralEgresos(sumEgresosGral);
        setApprovedClosingsSalesSum(sumApprovedClosingSales);
        setApprovedClosingsExpensesNetSum(sumApprovedClosingExpensesNet);
        if (dates.length === 0) {
          setLatestTheoreticalCash(0);
          setLatestTheoreticalBank(0);
          setLatestTheoreticalCartera(0);
          setLatestTheoreticalBase(storeInitialBase);
          setLatestBaseMove(null);
        }
        auditRows = calculatedAudits;
      } else {
        // Soporte Consolidado Global para Caja General
        const allCredits = await creditRepo.getAll();
        const totalCarteraConsolidada = allCredits.reduce((sum, c) => sum + (c.balance > 0 ? c.balance : 0), 0);
        setDbCartera(totalCarteraConsolidada);
        setDbCuentasPorPagar(0);
        setGeneralIngresos(periodIncome);
        setGeneralEgresos(periodExpenses);
        setApprovedClosingsSalesSum(0);
        setApprovedClosingsExpensesNetSum(0);
        const localIncomesOnly = allIncomes.filter(i => i.storeId !== cpStoreId && !isAssetSwapIncomeCategory(i.category)).reduce((sum, inc) => sum + inc.amount, 0);
        setLocalStoresIncome(totalRevenue + localIncomesOnly);

        const [auditsRes, consolidadoOpeningsRes] = await Promise.all([
          supabase
            .from('cash_audit_entries')
            .select('*')
            .gte('date', startDate)
            .lte('date', endDate)
            .order('date', { ascending: false }),
          supabase
            .from('cash_openings')
            .select('store_id, date, total')
            .gte('date', startDate)
            .lte('date', endDate),
        ]);

        const openingsObj: Record<string, number> = {};
        for (const o of (consolidadoOpeningsRes.data || []) as any[]) {
          openingsObj[`${o.store_id}_${o.date}`] = o.total;
        }
        setOpeningsMap(openingsObj);
        const consolidatedInitialBase = stores.reduce((sum, s) => sum + getStoreInitialBase(s), 0);

        const rawAudits = (auditsRes.data || []) as any[];
        const auditsByDateMap = new Map<string, CashAuditRow>();
        for (const a of rawAudits) {
          const prev = auditsByDateMap.get(a.date);
          if (prev) {
            prev.actualTotal += a.actual_total ?? 0;
            prev.bankTotal += a.bank_total ?? 0;
            prev.cartera += a.cartera ?? 0;
            prev.openingBase += a.opening_base ?? 0;
            prev.expectedTotal += a.expected_total ?? 0;
            prev.expenses += a.expenses ?? 0;
            prev.theoreticalTotal += a.theoretical_total ?? 0;
            prev.discrepancy += a.discrepancy ?? 0;
            prev.bills100k += a.bills_100k ?? 0;
            prev.bills50k += a.bills_50k ?? 0;
            prev.bills20k += a.bills_20k ?? 0;
            prev.bills10k += a.bills_10k ?? 0;
            prev.bills5k += a.bills_5k ?? 0;
            prev.bills2k += a.bills_2k ?? 0;
            prev.coins += a.coins ?? 0;
          } else {
            auditsByDateMap.set(a.date, {
              date: a.date,
              status: 'AUDIT',
              source: 'MANUAL',
              openingBase: a.opening_base ?? 0,
              expectedTotal: a.expected_total ?? 0,
              expenses: a.expenses ?? 0,
              theoreticalTotal: a.theoretical_total ?? 0,
              actualTotal: a.actual_total ?? 0,
              discrepancy: a.discrepancy ?? 0,
              notes: 'Consolidado',
              bills100k: a.bills_100k ?? 0,
              bills50k: a.bills_50k ?? 0,
              bills20k: a.bills_20k ?? 0,
              bills10k: a.bills_10k ?? 0,
              bills5k: a.bills_5k ?? 0,
              bills2k: a.bills_2k ?? 0,
              coins: a.coins ?? 0,
              bankTotal: a.bank_total ?? 0,
              cartera: a.cartera ?? 0,
            });
          }
        }
        auditRows = Array.from(auditsByDateMap.values()).sort((a, b) => a.date.localeCompare(b.date));

          const latestAuditsByStore = new Map<string, any>();
          for (const a of rawAudits) {
            if (!latestAuditsByStore.has(a.store_id)) {
              latestAuditsByStore.set(a.store_id, a);
            }
          }
          
          let aggActualTotal = 0, aggBankTotal = 0, aggCartera = 0, aggOpeningBase = 0;
          for (const a of latestAuditsByStore.values()) {
            aggActualTotal += a.actual_total ?? 0;
            aggBankTotal += a.bank_total ?? 0;
            aggCartera += a.cartera ?? 0;
            aggOpeningBase += a.opening_base ?? 0;
          }

          if (latestAuditsByStore.size > 0) {
            setLatestTheoreticalCash(Math.max(0, aggActualTotal - aggBankTotal - aggCartera));
            setLatestTheoreticalBank(aggBankTotal);
            setLatestTheoreticalCartera(totalCarteraConsolidada);
            setLatestTheoreticalBase(aggOpeningBase);
            setGlobalLatestActualTotal(Math.max(0, aggActualTotal - aggBankTotal - aggCartera) + aggBankTotal + totalCarteraConsolidada);
          } else {
            setLatestTheoreticalCash(Math.max(0, periodIncome - periodExpenses));
            setLatestTheoreticalBank(0);
            setLatestTheoreticalCartera(totalCarteraConsolidada);
            setLatestTheoreticalBase(consolidatedInitialBase);
            setGlobalLatestActualTotal(Math.max(0, periodIncome - periodExpenses) + totalCarteraConsolidada);
          }
          setLatestBaseMove(null);
      }

      // Flujo de Entradas estructurado
      const cashSales = pnlMetrics?.cashSales ?? sales.reduce((sum, s) => sum + (s.cashAmount || (s.paymentMethod === PaymentMethod.EFECTIVO ? s.totalAmount : 0)), 0);
      const bankSales = pnlMetrics?.bankSales ?? sales.reduce((sum, s) => sum + (s.bankAmount || (s.paymentMethod !== PaymentMethod.EFECTIVO ? s.totalAmount : 0)), 0);
      const nonSwapIncomes = allIncomes.filter(
        (inc) => !isAssetSwapIncomeCategory(inc.category)
      );
      const isCapitalOrNonPnlIncome = (inc: Income) => {
        const cat = (inc.category || '').trim().toLowerCase();
        const desc = (inc.description || '').trim().toLowerCase();
        if (cat === 'capital inicial') return true;
        if (desc.includes('capital inicial') || desc.includes('plan implementación') || desc.includes('plan implementacion')) {
          return true;
        }
        return false;
      };
      const capIncomesList = nonSwapIncomes.filter((inc) => isCapitalOrNonPnlIncome(inc));
      const opReimbList = nonSwapIncomes.filter((inc) => !isCapitalOrNonPnlIncome(inc) && (appliedStoreId !== 'consolidado' || inc.storeId !== cpStoreId));
      const otherIncomes = nonSwapIncomes.reduce((sum, inc) => sum + inc.amount, 0);
      const capIncomesTotal = capIncomesList.reduce((sum, inc) => sum + inc.amount, 0);
      const opReimbTotal = opReimbList.reduce((sum, inc) => sum + inc.amount, 0);

      setCashSalesSum(cashSales);
      setBankSalesSum(bankSales);
      setOtherIncomesSum(otherIncomes);
      setCapitalIncomesSum(capIncomesTotal);
      setOperatingReimbursementsSum(opReimbTotal);
      setCapitalIncomesList(capIncomesList);
      setOperatingReimbursementsList(opReimbList);

      // Flujo de Salidas estructurado
      const isPayrollCat = (cat: string) => {
        const c = (cat || '').toLowerCase();
        return c.includes('nómina') || c.includes('nomina') || c.includes('turno') || c.includes('sueldo') || c.includes('salario') || c.includes('propina');
      };
      const isSupplyCat = (cat: string) => {
        const c = (cat || '').toLowerCase();
        return c.includes('insumo') || c.includes('compra') || c.includes('traslado') || c.includes('materia prima') || c.includes('proveedor');
      };

      const supplyExp = appliedStoreId === 'consolidado'
        ? rawAllExpenses.filter(e => isSupplyCat(e.category) && e.category !== 'Traslado' && e.category !== 'Adelanto').reduce((sum, e) => sum + e.amount, 0)
        : rawAllExpenses.filter(e => isSupplyCat(e.category) && e.category !== 'Adelanto').reduce((sum, e) => sum + e.amount, 0);

      const payrollExp = rawAllExpenses.filter(e => isPayrollCat(e.category) && e.category !== 'Adelanto').reduce((sum, e) => sum + e.amount, 0);

      const opsExp = appliedStoreId === 'consolidado'
          ? rawAllExpenses.filter(e => !isSupplyCat(e.category) && !isPayrollCat(e.category) && e.category !== 'Traslado' && e.category !== 'Adelanto' && e.category !== 'Dividendos').reduce((sum, e) => sum + e.amount, 0)
          : rawAllExpenses.filter(e => !isSupplyCat(e.category) && !isPayrollCat(e.category) && e.category !== 'Adelanto' && e.category !== 'Dividendos').reduce((sum, e) => sum + e.amount, 0);

      setSuppliesExpensesSum(supplyExp + totalPurchases);
      setPayrollExpensesSum(payrollExp);
      setOperationsExpensesSum(opsExp);

      const isDirectLocalSupplyCat = (category: string) => {
        const cat = (category || '').trim().toLowerCase();
        return (
          cat === 'insumos' ||
          cat === 'insumo' ||
          cat === 'compra insumo' ||
          cat === 'proveedores'
        );
      };

      const isInvestmentOrNonOpCat = (category: string) => {
        const cat = (category || '').trim().toLowerCase();
        return (
          cat === 'inversión / equipos' ||
          cat === 'inversion / equipos' ||
          cat === 'publicidad / mercadeo' ||
          cat === 'otro' ||
          cat === 'otros'
        );
      };

      const isExcludedFromPnLExpenses = (category: string, forProdCenter: boolean) => {
        const cat = (category || '').trim().toLowerCase();
        if (cat === 'adelanto' || cat === 'dividendos') return true;
        // En tiendas y consolidado, Traslado es el pago de insumos al CP (ya costeado en Recetas COGS).
        // En CP, si se registra un gasto Traslado manual, sí es un egreso operativo.
        if (cat === 'traslado' && !forProdCenter) return true;
        // Las compras de insumos/proveedores se tratan aparte:
        // - En CP: ya están costeadas en el COGS de traslados despachados.
        // - En Locales: son bebidas/salsas/insumos comprados a terceros y se suman al Costo de Ventas (Margen Bruto).
        if (isDirectLocalSupplyCat(category)) return true;
        return false;
      };

      const pnlCandidateExpenses = appliedStoreId === 'consolidado'
        ? allExpenses.filter((e) => e.storeId !== cpStoreId && !isExcludedFromPnLExpenses(e.category, false))
        : allExpenses.filter((e) => !isExcludedFromPnLExpenses(e.category, isProductionCenter));

      // Compras directas locales (Bebidas Postobón, Coca-Cola, Cerveza, salsas compradas por fuera del CP)
      const localDirectSupplyExp = isProductionCenter
        ? 0
        : (appliedStoreId === 'consolidado'
            ? allExpenses.filter((e) => e.storeId !== cpStoreId && isDirectLocalSupplyCat(e.category)).reduce((sum, e) => sum + e.amount, 0)
              + purchases.filter((p) => p.storeId !== cpStoreId).reduce((sum, p) => sum + p.priceCOP, 0)
            : allExpenses.filter((e) => isDirectLocalSupplyCat(e.category)).reduce((sum, e) => sum + e.amount, 0)
              + totalPurchases);
      setLocalDirectSuppliesCost(localDirectSupplyExp);

      const operationalExpensesList = pnlCandidateExpenses.filter((e) => !isInvestmentOrNonOpCat(e.category));
      const investmentAndNonOpList = pnlCandidateExpenses.filter((e) => isInvestmentOrNonOpCat(e.category));

      const fixed = operationalExpensesList.filter((e) => e.isFixed).reduce((sum, e) => sum + e.amount, 0);
      const variable = operationalExpensesList.filter((e) => !e.isFixed).reduce((sum, e) => sum + e.amount, 0);
      const invAndMktTotal = investmentAndNonOpList.reduce((sum, e) => sum + e.amount, 0);

      setFixedExpenses(fixed);
      setVariableExpenses(variable);
      setInvestmentAndMarketingExpenses(invAndMktTotal);

      // Desglose de todos los egresos para la vista Cierres
      const cashFlowCatMap: Record<string, number> = {};
      for (const e of rawAllExpenses.filter((e) => e.category !== 'Adelanto')) {
        cashFlowCatMap[e.category] = (cashFlowCatMap[e.category] || 0) + e.amount;
      }
      const sortedCashFlowCats = Object.entries(cashFlowCatMap)
        .map(([category, total]) => ({ category, total }))
        .sort((a, b) => b.total - a.total);
      setCashFlowExpensesByCategory(sortedCashFlowCats);

      // Desglose de gastos operativos del día a día (OPEX) para la vista Rentabilidad
      const opCatMap: Record<string, number> = {};
      for (const e of operationalExpensesList) {
        opCatMap[e.category] = (opCatMap[e.category] || 0) + e.amount;
      }
      const sortedOpCats = Object.entries(opCatMap)
        .map(([category, total]) => ({ category, total }))
        .sort((a, b) => b.total - a.total);
      setOperatingExpensesByCategory(sortedOpCats);

      // Desglose de Inversiones, Mercadeo y Otros no operativos para la vista Rentabilidad
      const invCatMap: Record<string, number> = {};
      for (const e of investmentAndNonOpList) {
        invCatMap[e.category] = (invCatMap[e.category] || 0) + e.amount;
      }
      const sortedInvCats = Object.entries(invCatMap)
        .map(([category, total]) => ({ category, total }))
        .sort((a, b) => b.total - a.total);
      setInvestmentExpensesByCategory(sortedInvCats);

      // Valorización de inventario para todas las sedes (Vista Balances & Stock)
      try {
        const allInventoryItems = await inventoryRepo.getAll();
        const valuationsMap: Record<string, { count: number; total: number }> = {};
        for (const invItem of allInventoryItems) {
          if (!valuationsMap[invItem.storeId]) {
            valuationsMap[invItem.storeId] = { count: 0, total: 0 };
          }
          const sup = suppliesById.get(invItem.supplyId);
          if (sup && sup.isActive !== false && sup.gramsPerBag > 0 && invItem.quantityGrams > 0) {
            const isCP = stores.find((st) => st.id === invItem.storeId)?.isProductionCenter ?? false;
            const uPrice = getSupplyUnitPrice(sup, isCP);
            if (uPrice > 0) {
              valuationsMap[invItem.storeId].count += 1;
              valuationsMap[invItem.storeId].total += (invItem.quantityGrams / sup.gramsPerBag) * uPrice;
            }
          }
        }

        const allStoreStockList: StoreStockValuation[] = stores
          .filter((st) => st.isActive)
          .map((st) => ({
            storeId: st.id,
            storeName: st.name,
            isProductionCenter: st.isProductionCenter,
            itemCount: valuationsMap[st.id]?.count ?? 0,
            totalValueCop: Math.round(valuationsMap[st.id]?.total ?? 0),
          }))
          .sort((a, b) => (b.isProductionCenter ? 1 : 0) - (a.isProductionCenter ? 1 : 0));

        setStoreStockValuations(allStoreStockList);
      } catch (err) {
        console.warn('Error calculando valorización de todas las sedes:', err);
      }

      setSalesIncome(totalRevenue);
      setInternalTransferIncome(totalOutgoingTransfers);
      setOperatingExpenses(fixed + variable);
      setPurchaseExpenses(totalPurchases);
      setInternalTransferExpenses(totalIncomingTransfers);
      setInventoryAssetValue(Math.round(currentInventoryValue));
      setSoldInventoryCost(Math.round(totalSoldInventoryCost));
      setWriteoffInventoryCost(Math.round(totalWriteoffInventoryCost));
      setIngresos(periodIncome);
      setEgresos(periodExpenses);
      setPeriodLabel(startDate === endDate ? startDate : `${startDate} a ${endDate}`);
      setReportSales(sales);
      setReportExpenses(allExpenses);
      setReportIncomes(allIncomes);
      setReportPurchases(purchases);
      setReportIncomingTransfers(incomingTransfers);
      setReportOutgoingTransfers(isProductionCenter || appliedStoreId === 'consolidado' ? outgoingTransfers : []);
      setReportClosings(loadedClosings.sort((a: CashClosing, b: CashClosing) => b.date.localeCompare(a.date)));
      setInventoryValuationRows(currentInventoryRows);
      setWriteoffValuationRows(currentWriteoffRows);
      setCashAuditRows([...auditRows].reverse());
      setCashAuditYear(cashAuditYearValue);

      // Transacciones del periodo (últimas 10)
      setRecentSales(sales.slice(0, 10));
      setRecentExpenses(allExpenses.slice(0, 10));
      setRecentPurchases(purchases.slice(0, 10));
      setRecentIncomingTransfers(incomingTransfers.slice(0, 10));
      setRecentOutgoingTransfers(isProductionCenter || appliedStoreId === 'consolidado' ? outgoingTransfers.slice(0, 10) : []);

      // C1: Daily audit data (solo para hoy)
      if (period === 'hoy' && appliedStoreId !== 'consolidado') {
        try {
          const opening = await cashClosingService.getOpeningByDate(appliedStoreId, today);
          setOpeningBase(opening?.total ?? getStoreInitialBase(appliedStore));

          const dailySales = await saleService.getDailySummary(appliedStoreId, today);
          setTodayCashSales(dailySales.totalCashAmount ?? dailySales.totalAmount ?? 0);

          const dailyExpenses = allExpenses.reduce((sum, e) => sum + e.amount, 0)
            + purchases
              .filter((p) => p.paymentMethod === PaymentMethod.EFECTIVO)
              .reduce((sum, p) => sum + p.priceCOP, 0);
          setTodayCashExpenses(dailyExpenses);

          const closing = await cashClosingService.getClosingByDate(appliedStoreId, today);
          setClosingActual(closing?.actualTotal ?? null);
        } catch { /* ignore */ }
      }
    } catch (err) {
      console.error('Error loading contabilidad data:', err);
      if (Platform.OS === 'web') {
        window.alert(`Error fatal cargando Contabilidad: ${err instanceof Error ? err.message : JSON.stringify(err)}`);
      }
    } finally {
      setLoading(false);
    }
  }, [
    appliedStoreId,
    isProductionCenter,
    stores,
    productRepo,
    saleService,
    expenseRepo,
    cashClosingService,
    cashAuditRepo,
    purchaseRepo,
    transferRepo,
    inventoryRepo,
    supplyRepo,
    recipeRepo,
    writeoffRepo,
    hasAppliedFilter,
    period,
    rangeStartDate,
    rangeEndDate,
    closingMonth,
    closingYear,
    activeView,
  ]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useFocusEffect(
    useCallback(() => {
      loadData();
    }, [loadData])
  );

  useEffect(() => {
    if (!isGerente && appliedStoreId === 'consolidado') {
      setAppliedStoreId(selectedStoreId || stores[0]?.id || '');
    } else if (selectedStoreId && appliedStoreId !== 'consolidado' && selectedStoreId !== appliedStoreId) {
      setAppliedStoreId(selectedStoreId);
    }
  }, [selectedStoreId, appliedStoreId, isGerente, stores]);

  useEffect(() => {
    if (!canViewPL && activeView === 'rentabilidad') {
      setActiveView('general');
    }
  }, [activeView, canViewPL]);

  const utilidad = ingresos - egresos;
  const flujoConInventario = utilidad + inventoryAssetValue;
  
  const totalIncomeForMargin = isProductionCenter ? internalTransferIncome : salesIncome;

  // Costo Total de Ventas (COGS): Insumos de Recetas/Masas/Empaques + Compras directas locales (Bebidas, salsas, etc.)
  const totalCogsWithLocalSupplies = soldInventoryCost + localDirectSuppliesCost;

  // Margen bruto: Ventas a clientes - Costo total de ventas
  const margenBruto = totalIncomeForMargin - totalCogsWithLocalSupplies;
  const margenBrutoPct = totalIncomeForMargin > 0
    ? Math.round((margenBruto / totalIncomeForMargin) * 100)
    : 0;

  // Total Gastos Operacionales del Día a Día (OPEX Recurrente): Fijos + Variables (incl. Compra Turno) + Mermas
  const totalOpex = fixedExpenses + variableExpenses + writeoffInventoryCost;

  // Utilidad Operacional (EBITDA): Margen Bruto - OPEX Recurrente
  const utilidadOperacionalEbitda = margenBruto - totalOpex;
  const margenEbitdaPct = totalIncomeForMargin > 0
    ? Math.round((utilidadOperacionalEbitda / totalIncomeForMargin) * 100)
    : 0;

  // Utilidad Neta Final del Periodo: Utilidad Operacional + Reembolsos/Aportes a gastos (ej. servicios) - Inversiones / Mercadeo / Otros
  const resultadoOperativo = utilidadOperacionalEbitda + operatingReimbursementsSum - investmentAndMarketingExpenses;
  const margenOperativoPct = totalIncomeForMargin > 0
    ? Math.round((resultadoOperativo / totalIncomeForMargin) * 100)
    : 0;
  const latestCashAudit = cashAuditRows[0];
  const latestCashAuditTheoretical = appliedStoreId !== 'consolidado' && latestCashAudit
    ? latestCashAudit.theoreticalTotal
    : (generalIngresos - generalEgresos) + foundingInitialBase;
  const latestCashAuditActual = appliedStoreId === 'consolidado' ? globalLatestActualTotal : (latestCashAudit?.actualTotal ?? latestCashAuditTheoretical);
  const latestCashAuditDiscrepancy = (appliedStoreId === 'consolidado' && latestCashAudit)
    ? latestCashAuditActual - latestCashAuditTheoretical
    : (latestCashAudit ? latestCashAuditActual - latestCashAuditTheoretical : 0);
  const maxCashAuditDiscrepancy = cashAuditRows.reduce(
    (max, row) => Math.max(max, Math.abs(row.discrepancy)),
    0,
  );
  const hasPendingRangeDraft = filterPeriod === 'rango' && (rangeStartDraft !== rangeStartDate || rangeEndDraft !== rangeEndDate);

  const handleDeleteSale = useCallback((sale: Sale) => {
    const confirmMsg = `¿Seguro que deseas eliminar esta venta de ${formatCOP(sale.totalAmount)}?`;
    const doDelete = async () => {
      try {
        await saleRepo.delete(sale.id);
        loadData();
      } catch (err: any) {
        if (Platform.OS === 'web') {
          window.alert(`Error: ${err?.message || 'No se pudo eliminar la venta'}`);
        } else {
          Alert.alert('Error', err?.message || 'No se pudo eliminar la venta');
        }
      }
    };

    if (Platform.OS === 'web') {
      if (window.confirm(confirmMsg)) doDelete();
    } else {
      Alert.alert('Eliminar venta', confirmMsg, [
        { text: 'Cancelar', style: 'cancel' },
        { text: 'Eliminar', style: 'destructive', onPress: doDelete },
      ]);
    }
  }, [saleRepo, loadData]);

  const handleDeleteExpense = useCallback((expense: Expense) => {
    if (Platform.OS === 'web') {
      const confirmMsg = `¿Estás seguro de eliminar este egreso (${expense.category}: ${formatCOP(expense.amount)})?`;
      if (window.confirm(confirmMsg)) {
        expenseRepo.delete(expense.id)
          .then(() => {
            loadData();
          })
          .catch((err) => {
            window.alert(`Error al eliminar egreso: ${err?.message || 'Revisa permisos'}`);
          });
      }
      return;
    }
    setDeletingExpense(expense);
    setDeleteExpenseError('');
    setDeleteExpenseModalVisible(true);
  }, [expenseRepo, loadData]);

  const handleConfirmDeleteExpense = useCallback(async () => {
    if (!deletingExpense) return;

    setIsDeletingExpense(true);
    setDeleteExpenseError('');
    try {
      await expenseRepo.delete(deletingExpense.id);
      setDeleteExpenseModalVisible(false);
      setDeletingExpense(null);
      loadData();
    } catch (error) {
      setDeleteExpenseError(
        error instanceof Error
          ? error.message
          : 'No se pudo eliminar el gasto. Revisa permisos e intenta de nuevo.',
      );
    } finally {
      setIsDeletingExpense(false);
    }
  }, [deletingExpense, expenseRepo, loadData]);

  const handleDeletePurchase = useCallback((purchase: Purchase) => {
    const confirmMsg = `¿Seguro que deseas eliminar esta compra de ${formatCOP(purchase.priceCOP)}?`;
    const doDelete = async () => {
      try {
        await purchaseRepo.delete(purchase.id);
        loadData();
      } catch (err: any) {
        if (Platform.OS === 'web') {
          window.alert(`Error: ${err?.message || 'No se pudo eliminar la compra'}`);
        } else {
          Alert.alert('Error', err?.message || 'No se pudo eliminar la compra');
        }
      }
    };

    if (Platform.OS === 'web') {
      if (window.confirm(confirmMsg)) doDelete();
    } else {
      Alert.alert('Eliminar compra', confirmMsg, [
        { text: 'Cancelar', style: 'cancel' },
        { text: 'Eliminar', style: 'destructive', onPress: doDelete },
      ]);
    }
  }, [purchaseRepo, loadData]);

  const handleEditExpense = useCallback((expense: Expense) => {
    setEditingExpense(expense);
    setEditDescription(expense.description);
    setEditAmount(expense.amount);
    setEditModalVisible(true);
  }, []);

  const handleSaveEdit = useCallback(async () => {
    if (!editingExpense) return;
    try {
      await expenseRepo.update(editingExpense.id, {
        description: editDescription,
        amount: editAmount,
      });
      setEditModalVisible(false);
      setEditingExpense(null);
      loadData();
    } catch {
      Alert.alert('Error', 'No se pudo actualizar el gasto');
    }
  }, [editingExpense, editDescription, editAmount, expenseRepo, loadData]);

  const handleOpenAuditModal = useCallback(async () => {
    const defaultDate = todayColombia();
    const existingAudit = cashAuditRows.find((row) => row.date === defaultDate);
    setAuditDate(defaultDate);
    setAuditNotes(existingAudit?.notes ?? '');
    setAuditDenominations({
      bills100k: existingAudit?.bills100k ?? 0,
      bills50k: existingAudit?.bills50k ?? 0,
      bills20k: existingAudit?.bills20k ?? 0,
      bills10k: existingAudit?.bills10k ?? 0,
      bills5k: existingAudit?.bills5k ?? 0,
      bills2k: existingAudit?.bills2k ?? 0,
      coins: existingAudit?.coins ?? 0,
    });
    setAuditBankTotal(latestTheoreticalBank);
    // Pre-fill base from the real cash_opening for today; fall back to theoretical if none registered
    setAuditBase(latestTheoreticalBase);
    setAuditError('');
    setAuditCartera(latestTheoreticalCartera);
    setAuditModalVisible(true);

    try {
      const [freshCredits, todayOpening] = await Promise.all([
        creditRepo.getAll(),
        cashClosingService.getOpeningByDate(appliedStoreId, defaultDate),
      ]);
      const appliedStore = stores.find((s) => s.id === appliedStoreId);
      const isProd = appliedStore?.isProductionCenter ?? false;
      const freshTotal = isProd
        ? freshCredits.filter(c => (c.debtorType === 'LOCAL' || c.storeId === appliedStoreId) && c.balance > 0).reduce((sum, c) => sum + c.balance, 0)
        : freshCredits.filter(c => c.storeId === appliedStoreId && c.debtorType !== 'LOCAL' && c.balance > 0).reduce((sum, c) => sum + c.balance, 0);
      setAuditCartera(freshTotal);
      // Override base with the actual registered opening for today if it exists
      if (todayOpening !== null) {
        setAuditBase(todayOpening.total);
      }
    } catch (err) {
      console.warn('Error reloading fresh data for audit:', err);
    }
  }, [cashAuditRows, latestTheoreticalBank, latestTheoreticalCartera, latestTheoreticalBase, creditRepo, cashClosingService, appliedStoreId, stores]);

  const calculateLiveTheoreticalTotal = useCallback(async (storeId: string, targetDate: string): Promise<number> => {
    try {
      const anchorDate = '2020-01-01';

      const [closings, ledgerExpenses, ledgerPurchases, ledgerIncomes, creditPaymentsRes] = await Promise.all([
        cashClosingService.getClosingsByDateRange(storeId, anchorDate, targetDate),
        expenseRepo.getByDateRange(storeId, anchorDate, targetDate),
        purchaseRepo.getByDateRange(anchorDate, targetDate, storeId),
        incomeRepo.getByDateRange(storeId, anchorDate, targetDate),
        supabase
          .from('credit_payments')
          .select('*, credit_entries(debtor_type, store_id)')
          .gte('date', anchorDate)
          .lte('date', targetDate),
      ]);

      const targetStore = stores.find((s) => s.id === storeId);
      const isProd = targetStore?.isProductionCenter ?? false;

      const approvedClosings = closings.filter(c => c.status === ClosingStatus.APPROVED || c.status === ClosingStatus.CONFIRMED);
      const salesInflow = approvedClosings.reduce((sum, c) => sum + c.expectedTotal, 0);
      
      const revenueIncomes = ledgerIncomes
        .filter(inc => !isAssetSwapIncomeCategory(inc.category))
        .reduce((sum, inc) => sum + inc.amount, 0);

      let cpCreditsCreated = 0;
      if (isProd) {
        const credits = await creditRepo.getAll();
        cpCreditsCreated = credits
          .filter((c: any) => c.debtorType === 'LOCAL' && c.date >= anchorDate && c.date <= targetDate)
          .reduce((sum: number, c: any) => sum + c.amount, 0);
      }

      const totalInflow = salesInflow + revenueIncomes + cpCreditsCreated;

      const cashAdvances = ledgerExpenses
        .filter(exp => exp.category === 'Adelanto' && exp.paymentMethod === PaymentMethod.EFECTIVO)
        .reduce((sum, exp) => sum + exp.amount, 0);
        
      const fixedClosingExpenses = Math.max(0, approvedClosings.reduce((sum, c) => sum + c.expenses, 0) - cashAdvances);
      
      const filteredExpenses = ledgerExpenses
        .filter(exp => exp.category !== 'Adelanto' && exp.category !== 'Compra Turno')
        .reduce((sum, exp) => sum + exp.amount, 0);
      
      const directPurchases = ledgerPurchases.reduce((sum, p) => sum + p.priceCOP, 0);

      const totalOutflow = fixedClosingExpenses + filteredExpenses + directPurchases;
      // Debe Haber always anchors to the invariant founding base of the store
      const baseValue = getStoreInitialBase(targetStore);

      return (totalInflow - totalOutflow) + baseValue;
    } catch (err) {
      console.error('Error calculating theoretical total:', err);
      return 0;
    }
  }, [cashClosingService, expenseRepo, purchaseRepo, incomeRepo, creditRepo, stores]);

  const handleSaveCashAudit = useCallback(async () => {
    if (!appliedStoreId) return;
    if (!isValidISODate(auditDate)) {
      setAuditError('Usa una fecha valida con formato YYYY-MM-DD.');
      return;
    }

    // ── Advertencia: verificar que el día tenga cierre aprobado ──────────────
    try {
      const closingForDate = await cashClosingService.getClosingByDate(appliedStoreId, auditDate);
      const isClosingApproved =
        closingForDate?.status === ClosingStatus.APPROVED ||
        closingForDate?.status === ClosingStatus.CONFIRMED;

      if (!isClosingApproved) {
        if (Platform.OS === 'web') {
          const confirmed = window.confirm(
            `⚠️ Cierre pendiente\n\nEl día ${auditDate} no tiene un cierre de caja aprobado.\n\nRegistrar el conteo antes del cierre puede generar descuadres. Se recomienda aprobar el cierre primero.\n\n¿Deseas continuar de todas formas?`
          );
          if (!confirmed) return;
        } else {
          await new Promise<void>((resolve, reject) => {
            Alert.alert(
              '⚠️ Cierre pendiente',
              `El día ${auditDate} no tiene un cierre de caja aprobado.\n\nRegistrar el conteo antes del cierre puede generar descuadres. Se recomienda aprobar el cierre primero.\n\n¿Deseas continuar de todas formas?`,
              [
                { text: 'Cancelar', style: 'cancel', onPress: () => reject(new Error('CANCEL')) },
                { text: 'Continuar', style: 'destructive', onPress: () => resolve() },
              ],
              { cancelable: false }
            );
          });
        }
      }
    } catch (err: any) {
      if (err?.message === 'CANCEL') return; // User chose to go back
      // If the closing check itself fails (network), allow proceeding with a console warning
      console.warn('No se pudo verificar el cierre antes del arqueo:', err);
    }
    // ─────────────────────────────────────────────────────────────────────────

    setAuditSaving(true);
    setAuditError('');
    try {
      const [opening, dailySales, dayExpenses, dayPurchases] = await Promise.all([
        cashClosingService.getOpeningByDate(appliedStoreId, auditDate),

        saleService.getDailySummary(appliedStoreId, auditDate),
        expenseRepo.getByDateRange(appliedStoreId, auditDate, `${auditDate}T23:59:59`),
        purchaseRepo.getByDateRange(auditDate, `${auditDate}T23:59:59`, appliedStoreId),
      ]);
      const openingBaseValue = opening?.total ?? 0;
      const cashSales = dailySales.totalCashAmount ?? dailySales.totalAmount ?? 0;
      const cashExpenses = dayExpenses.reduce((sum, expense) => sum + expense.amount, 0)
        + dayPurchases
          .filter((purchase) => purchase.paymentMethod === PaymentMethod.EFECTIVO)
          .reduce((sum, purchase) => sum + purchase.priceCOP, 0);

      const cashTotal =
        (auditDenominations.bills100k * 100000) +
        (auditDenominations.bills50k * 50000) +
        (auditDenominations.bills20k * 20000) +
        (auditDenominations.bills10k * 10000) +
        (auditDenominations.bills5k * 5000) +
        (auditDenominations.bills2k * 2000) +
        auditDenominations.coins;
      const actualTotalComputed = cashTotal + auditBankTotal + auditCartera + auditBase;

      const expectedTheoretical = await calculateLiveTheoreticalTotal(appliedStoreId, auditDate);
      const discrepancyComputed = actualTotalComputed - expectedTheoretical;

      const entry: Omit<CashAuditEntry, 'id' | 'createdAt' | 'updatedAt'> = {
        storeId: appliedStoreId,
        date: auditDate,
        openingBase: auditBase,
        cashSales,
        cashExpenses,
        theoreticalTotal: expectedTheoretical,
        actualTotal: actualTotalComputed,
        discrepancy: discrepancyComputed,
        notes: auditNotes.trim(),
        bills100k: auditDenominations.bills100k,
        bills50k: auditDenominations.bills50k,
        bills20k: auditDenominations.bills20k,
        bills10k: auditDenominations.bills10k,
        bills5k: auditDenominations.bills5k,
        bills2k: auditDenominations.bills2k,
        coins: auditDenominations.coins,
        bankTotal: auditBankTotal,
        cartera: auditCartera,
      };

      await cashAuditRepo.upsert(entry);
      setAuditModalVisible(false);
      loadData();
    } catch (error: any) {
      const msg = error?.message || '';
      if (msg.includes('row-level security') || msg.includes('JWT') || msg.includes('401') || msg.includes('42501')) {
        setAuditError('Tu sesión ha expirado o no tiene permisos. Por favor cierra sesión y vuelve a ingresar con tu PIN.');
      } else {
        setAuditError(
          error instanceof Error
            ? error.message
            : 'No se pudo guardar el conteo real de caja.',
        );
      }
    } finally {
      setAuditSaving(false);
    }
  }, [
    appliedStoreId,
    auditDate,
    auditDenominations,
    auditBankTotal,
    auditCartera,
    auditBase,
    auditNotes,
    cashClosingService,
    saleService,
    expenseRepo,
    purchaseRepo,
    cashAuditRepo,
    calculateLiveTheoreticalTotal,
    loadData,
  ]);

  const handleOpenApproveModal = useCallback(async (closing: CashClosing) => {
    setApprovingClosing(closing);
    setClosingDenoms(closing.denominations);
    setClosingBankTotal(closing.bankTotal);
    setClosingExpenses(closing.expenses);
    setClosingDate(closing.date);
    setClosingExpected(closing.expectedTotal);
    const closingStore = stores.find((s) => s.id === closing.storeId);
    setClosingOpeningBase(getStoreInitialBase(closingStore));
    setClosingCreditSales(0);
    try {
      const [opening, dailySales] = await Promise.all([
        cashClosingService.getOpeningByDate(closing.storeId, closing.date),
        saleService.getDailySummary(closing.storeId, closing.date),
      ]);
      if (opening) {
        setClosingOpeningBase(opening.total);
      }
      if (dailySales) {
        setClosingCreditSales(dailySales.totalCreditAmount ?? 0);
      }
    } catch (err) {
      console.warn('Error fetching opening base/credits for closing approval:', err);
    }
  }, [cashClosingService, saleService, stores]);

  const handleSaveAndApproveClosing = useCallback(async () => {
    if (!approvingClosing) return;
    setApprovingLoading(true);
    try {
      if (approvingClosing.status === ClosingStatus.CONFIRMED) {
        await cashClosingService.returnToDraft(approvingClosing.id);
      }
      await cashClosingService.updateClosing(
        approvingClosing.id,
        approvingClosing.storeId,
        closingDate,
        closingDenoms,
        closingBankTotal,
        closingExpenses
      );
      await cashClosingService.approveClosing(approvingClosing.id, '');
      
      if (Platform.OS === 'web') {
        window.alert('Cierre de caja verificado y aprobado correctamente.');
      } else {
        Alert.alert('Éxito', 'Cierre de caja verificado y aprobado correctamente.');
      }
      setApprovingClosing(null);
      loadData();
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'No se pudo guardar e ingresar el cierre.';
      if (Platform.OS === 'web') {
        window.alert(errMsg);
      } else {
        Alert.alert('Error', errMsg);
      }
    } finally {
      setApprovingLoading(false);
    }
  }, [approvingClosing, closingDate, closingDenoms, closingBankTotal, closingExpenses, cashClosingService, loadData]);

  const handlePeriodPress = useCallback((nextPeriod: ContaPeriod) => {
    setFilterPeriod(nextPeriod);

    if (nextPeriod === 'rango') {
      const monthToDate = getMonthToDateRange();
      setRangeStartDraft(period === 'rango' ? rangeStartDate : monthToDate.start);
      setRangeEndDraft(period === 'rango' ? rangeEndDate : monthToDate.end);
      return;
    }

    setPeriod(nextPeriod);
    setHasAppliedFilter(true);
  }, [period, rangeStartDate, rangeEndDate]);

  const handleApplyFilter = useCallback(() => {
    if (filterPeriod === 'rango') {
      if (!isValidISODate(rangeStartDraft) || !isValidISODate(rangeEndDraft)) {
        Alert.alert('Rango invalido', 'Usa fechas con formato YYYY-MM-DD.');
        return;
      }
      if (rangeStartDraft > rangeEndDraft) {
        Alert.alert('Rango invalido', 'La fecha inicial no puede ser mayor que la fecha final.');
        return;
      }
      setRangeStartDate(rangeStartDraft);
      setRangeEndDate(rangeEndDraft);
    }

    setHasAppliedFilter(true);
    setPeriod(filterPeriod);
  }, [filterPeriod, rangeStartDraft, rangeEndDraft]);

  const getStoreName = useCallback((storeId: string) => {
    return stores.find((s) => s.id === storeId)?.name ?? 'Local';
  }, [stores]);

  const formatTransferDate = useCallback((transfer: Transfer) => {
    return transfer.receivedAt ? formatDateTime(transfer.receivedAt) : formatDate(transfer.orderDate);
  }, []);

  const handleExportExcel = useCallback(() => {
    if (Platform.OS !== 'web') {
      Alert.alert('Exportacion no disponible', 'Por ahora el reporte de Excel se descarga desde la version web.');
      return;
    }

    const storeName = appliedStoreId === 'consolidado' ? 'Consolidado Global' : (appliedStore?.name ?? 'Local');
    const generatedAt = new Date().toISOString();
    const transferDescription = (transfer: Transfer) => {
      const itemCount = transfer.items.length;
      const bags = transfer.items.reduce((sum, item) => sum + item.bagsToSend, 0);
      return `Traslado ${transfer.id.slice(0, 6)} · ${itemCount} insumo(s) · ${bags} bolsa(s)`;
    };

    const summaryRows: ExcelCell[][] = [
      ['Campo', 'Valor', 'Descripcion'],
      ['Tienda', storeName, 'Centro de costo seleccionado en contabilidad.'],
      ['Periodo', periodLabel || period, 'Rango de fechas incluido en el reporte.'],
      ['Generado', formatDateTime(generatedAt), 'Fecha y hora de generacion del archivo.'],
      ['Ingresos', currencyCell(ingresos), 'Ventas a clientes mas facturacion interna cuando aplica.'],
      ['Egresos', currencyCell(egresos), 'Gastos, compras y cargos internos del periodo.'],
      ['Flujo neto', currencyCell(utilidad), 'Ingresos menos egresos. Es lectura de flujo, no margen.'],
      ['Inventario valorizado', currencyCell(inventoryAssetValue), 'Stock actual valorizado al precio de traslado.'],
      ['Flujo + inventario', currencyCell(flujoConInventario), 'Flujo neto mas inventario actual como activo.'],
      ['Margen bruto', currencyCell(margenBruto), 'Ventas totales menos costos variables de inventario y compras directas.'],
      ['Margen operativo', currencyCell(resultadoOperativo), 'Margen bruto menos mermas aprobadas y gastos operativos. Es lectura de rentabilidad.'],
    ];

    const marginRows: ExcelCell[][] = [
      ['Concepto', 'Valor', 'Descripcion'],
      ['Ventas a clientes', currencyCell(salesIncome), 'Total vendido a clientes en el periodo seleccionado.'],
      ['Ventas internas (Centro Prod.)', currencyCell(internalTransferIncome), 'Facturacion interna al enviar insumos a locales.'],
      ['Costo vendido por recetas', currencyCell(-soldInventoryCost), 'Inventario consumido por ventas a precio de traslado.'],
      ['Compras directas locales (Bebidas e insumos)', currencyCell(-localDirectSuppliesCost), 'Bebidas, salsas e insumos comprados directamente por el local.'],
      ['Margen bruto', currencyCell(margenBruto), 'Ventas totales menos costos de recetas y compras directas de bebidas/insumos.'],
      ...operatingExpensesByCategory.map((item): ExcelCell[] => [
        `OPEX: ${item.category}`,
        currencyCell(-item.total),
        'Gasto operativo recurrente del dia a dia.',
      ]),
      ['Bajas y mermas aprobadas', currencyCell(-writeoffInventoryCost), 'Inventario descontado por bajas aprobadas en el periodo.'],
      ['Utilidad Operacional (EBITDA)', currencyCell(utilidadOperacionalEbitda), 'Margen bruto menos gastos operativos recurrentes y mermas.'],
      ['Reembolsos / Aportes a gastos operativos', currencyCell(operatingReimbursementsSum), 'Aportes externos para cubrir gastos operativos como servicios.'],
      ...investmentExpensesByCategory.map((item): ExcelCell[] => [
        `Inversion / No Operativo: ${item.category}`,
        currencyCell(-item.total),
        'Inversion en equipos, publicidad/mercadeo u otros no recurrentes.',
      ]),
      ['Utilidad Neta Final (P&L)', currencyCell(resultadoOperativo), 'Utilidad operacional mas reembolsos menos inversiones, mercadeo y otros.'],
      ['Inventario actual como activo', currencyCell(inventoryAssetValue), 'Stock que queda en el local valorizado al precio de compra.'],
    ];

    const transactionRows: ExcelCell[][] = [
      ['Fecha', 'Tipo', 'Descripcion', 'Tercero / centro de costo', 'Valor'],
      ...reportSales.map((sale): ExcelCell[] => [
        formatDateTime(sale.timestamp),
        'Venta',
        `${sale.totalPortions} porcion(es)`,
        storeName,
        currencyCell(sale.totalAmount),
      ]),
      ...reportExpenses.map((expense): ExcelCell[] => [
        formatDate(expense.date),
        'Gasto operativo',
        `${expense.category} · ${expense.description}`,
        storeName,
        currencyCell(-expense.amount),
      ]),
      ...reportPurchases.map((purchase): ExcelCell[] => [
        formatDateTime(purchase.timestamp),
        'Compra de insumos',
        `${purchase.quantityGrams}g`,
        purchase.supplier,
        currencyCell(-purchase.priceCOP),
      ]),
      ...reportIncomingTransfers.map((transfer): ExcelCell[] => [
        formatTransferDate(transfer),
        'Traslado recibido',
        transferDescription(transfer),
        getStoreName(transfer.fromStoreId),
        currencyCell(-(transfer.totalPriceCop ?? 0)),
      ]),
      ...reportOutgoingTransfers.map((transfer): ExcelCell[] => [
        formatTransferDate(transfer),
        'Traslado facturado',
        transferDescription(transfer),
        getStoreName(transfer.toStoreId),
        currencyCell(transfer.totalPriceCop ?? 0),
      ]),
    ];

    const inventoryRows: ExcelCell[][] = [
      ['Insumo', 'Gramos actuales', 'Gramos por bolsa', 'Bolsas equivalentes', 'Precio traslado', 'Valor total'],
      ...inventoryValuationRows.map((row): ExcelCell[] => [
        row.supplyName,
        decimalCell(row.quantityGrams),
        decimalCell(row.gramsPerBag),
        decimalCell(row.equivalentBags),
        currencyCell(row.unitPriceCop),
        currencyCell(Math.round(row.totalValueCop)),
      ]),
    ];

    const writeoffRows: ExcelCell[][] = [
      ['Fecha', 'Insumo', 'Cantidad gramos', 'Razon', 'Notas', 'Valor a precio traslado'],
      ...writeoffValuationRows.map((row): ExcelCell[] => [
        row.date,
        row.supplyName,
        decimalCell(row.quantityGrams),
        row.reason,
        row.notes,
        currencyCell(Math.round(row.totalValueCop)),
      ]),
    ];

    const cashAuditExcelRows: ExcelCell[][] = [
      ['Fecha', 'Origen', 'Estado', 'Base apertura', 'Ventas efectivo', 'Egresos efectivo', 'Saldo teorico', 'Real contado', 'Descuadre', 'Notas'],
      ...[...cashAuditRows].reverse().map((row): ExcelCell[] => [
        row.date,
        row.source === 'MANUAL' ? 'Conteo manual' : 'Cierre de caja',
        getClosingStatusLabel(row.status),
        currencyCell(row.openingBase),
        currencyCell(row.expectedTotal),
        currencyCell(row.expenses),
        currencyCell(row.theoreticalTotal),
        currencyCell(row.actualTotal),
        currencyCell(row.discrepancy),
        row.notes,
      ]),
    ];

    const workbookXml = buildExcelWorkbook([
      { name: 'Resumen', rows: summaryRows },
      { name: 'Informe de margen', rows: marginRows },
      { name: 'Transacciones', rows: transactionRows },
      { name: 'Arqueo caja', rows: cashAuditExcelRows },
      { name: 'Inventario valorizado', rows: inventoryRows },
      { name: 'Mermas', rows: writeoffRows },
    ]);

    const blob = new Blob([workbookXml], { type: 'application/vnd.ms-excel;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const safeStoreName = storeName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
    const safePeriod = (periodLabel || period).replace(/[^0-9a-zA-Z]+/g, '-').replace(/(^-|-$)/g, '');
    link.href = url;
    link.download = `reporte-contabilidad-${safeStoreName || 'local'}-${safePeriod}.xls`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, [
    appliedStore?.name,
    periodLabel,
    period,
    ingresos,
    egresos,
    utilidad,
    inventoryAssetValue,
    flujoConInventario,
    margenBruto,
    resultadoOperativo,
    salesIncome,
    soldInventoryCost,
    writeoffInventoryCost,
    operatingExpenses,
    reportSales,
    reportExpenses,
    reportPurchases,
    reportIncomingTransfers,
    reportOutgoingTransfers,
    inventoryValuationRows,
    writeoffValuationRows,
    cashAuditRows,
    formatTransferDate,
    getStoreName,
  ]);

  if (loading) {
    return <LoadingIndicator message="Cargando datos contables..." />;
  }

  return (
    <ScreenContainer>
      <View style={styles.header}>
        {isGerente ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.tabsContainer}
          >
            <Chip
              selected={appliedStoreId === 'consolidado'}
              onPress={() => {
                setAppliedStoreId('consolidado');
              }}
              mode={appliedStoreId === 'consolidado' ? 'flat' : 'outlined'}
              icon="earth"
              style={[
                styles.tabChip,
                appliedStoreId === 'consolidado' ? { backgroundColor: theme.colors.primaryContainer } : undefined,
              ]}
            >
              Consolidado Global
            </Chip>
            {stores.map((store) => (
              <Chip
                key={store.id}
                selected={appliedStoreId === store.id}
                onPress={() => {
                  setAppliedStoreId(store.id);
                  setSelectedStore(store.id);
                }}
                mode={appliedStoreId === store.id ? 'flat' : 'outlined'}
                icon={store.isProductionCenter ? 'factory' : 'storefront'}
                style={[
                  styles.tabChip,
                  appliedStoreId === store.id ? { backgroundColor: theme.colors.primaryContainer } : undefined,
                ]}
              >
                {store.name}
              </Chip>
            ))}
          </ScrollView>
        ) : (
          <StoreSelector />
        )}
      </View>

      {/* Nav buttons — permanently visible below the store selector */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={{ marginVertical: 8, paddingHorizontal: 16, maxHeight: 40 }}
      >
        <Button
          mode="outlined"
          compact
          icon="wallet"
          style={{ marginRight: 8, height: 32 }}
          labelStyle={{ fontSize: 12, marginVertical: 4 }}
          onPress={() => router.push('/(tabs)/contabilidad/gastos')}
        >
          Gastos
        </Button>
        <Button
          mode="outlined"
          compact
          icon="wallet-giftcard"
          style={{ marginRight: 8, height: 32 }}
          labelStyle={{ fontSize: 12, marginVertical: 4 }}
          onPress={() => router.push('/(tabs)/contabilidad/ingresos')}
        >
          Ingresos
        </Button>
        <Button
          mode="outlined"
          compact
          icon="bank"
          style={{ marginRight: 8, height: 32 }}
          labelStyle={{ fontSize: 12, marginVertical: 4 }}
          onPress={() => router.push('/(tabs)/contabilidad/bancos')}
        >
          Bancos
        </Button>
      </ScrollView>

      {/* Period filter */}
      <View style={styles.periodRow}>
        {(['hoy', 'ayer', 'semana', 'mes', 'año', 'rango'] as const).map((p) => (
          <Chip
            key={p}
            selected={filterPeriod === p}
            onPress={() => handlePeriodPress(p)}
            mode={filterPeriod === p ? 'flat' : 'outlined'}
            style={filterPeriod === p ? { backgroundColor: theme.colors.primaryContainer } : undefined}
          >
            {p === 'hoy' ? 'Hoy' : p === 'ayer' ? 'Ayer' : p === 'semana' ? 'Semana' : p === 'mes' ? 'Mes' : p === 'año' ? 'Año' : 'Rango'}
          </Chip>
        ))}
      </View>
      {filterPeriod === 'rango' && (
        <View style={styles.rangeFilter}>
          <TextInput
            label="Desde"
            value={rangeStartDraft}
            onChangeText={setRangeStartDraft}
            mode="outlined"
            dense
            placeholder="YYYY-MM-DD"
            style={styles.rangeInput}
          />
          <TextInput
            label="Hasta"
            value={rangeEndDraft}
            onChangeText={setRangeEndDraft}
            mode="outlined"
            dense
            placeholder="YYYY-MM-DD"
            style={styles.rangeInput}
          />
          <Button
            mode="contained"
            compact
            onPress={handleApplyFilter}
            style={styles.rangeButton}
          >
            Aplicar
          </Button>
          {hasPendingRangeDraft && (
            <Text variant="bodySmall" style={styles.rangeHint}>
              Presiona Aplicar para recalcular el rango seleccionado.
            </Text>
          )}
        </View>
      )}

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={{ marginVertical: 8, paddingHorizontal: 16, maxHeight: 40 }}
        contentContainerStyle={{ gap: 8 }}
      >
            <Chip
              selected={activeView === 'general'}
              onPress={() => setActiveView('general')}
              mode={activeView === 'general' ? 'flat' : 'outlined'}
              icon="cash-register"
              style={activeView === 'general' ? { backgroundColor: theme.colors.primaryContainer } : undefined}
            >
              Caja General
            </Chip>
            <Chip
              selected={activeView === 'diaria'}
              onPress={() => setActiveView('diaria')}
              mode={activeView === 'diaria' ? 'flat' : 'outlined'}
              icon="cash"
              style={activeView === 'diaria' ? { backgroundColor: theme.colors.primaryContainer } : undefined}
            >
              Caja Diaria
            </Chip>
            {canViewPL && (
              <Chip
                selected={activeView === 'rentabilidad'}
                onPress={() => setActiveView('rentabilidad')}
                mode={activeView === 'rentabilidad' ? 'flat' : 'outlined'}
                icon="chart-line"
                style={activeView === 'rentabilidad' ? { backgroundColor: theme.colors.primaryContainer } : undefined}
              >
                Rentabilidad (P&L) & Stock
              </Chip>
            )}
            <Chip
              selected={activeView === 'cierres'}
              onPress={() => setActiveView('cierres')}
              mode={activeView === 'cierres' ? 'flat' : 'outlined'}
              icon="calendar-check"
              style={activeView === 'cierres' ? { backgroundColor: theme.colors.primaryContainer } : undefined}
            >
              Cierres Mensuales (Flujo de Caja)
            </Chip>
          </ScrollView>

          {activeView === 'general' ? (
            <>
              <View style={styles.kpiRow}>
                <KpiCard
                  icon="arrow-down-circle"
                  label="Total Ingresos"
                  value={formatCOP(generalIngresos)}
                  color="#388E3C"
                />
                <KpiCard
                  icon="arrow-up-circle"
                  label="Total Egresos"
                  value={formatCOP(generalEgresos)}
                  color="#D32F2F"
                />
              </View>
              {appliedStoreId === 'consolidado' && (
                <View style={styles.kpiRow}>
                  <KpiCard
                    icon="store"
                    label="Ventas Locales (Público)"
                    value={formatCOP(salesIncome)}
                    color="#00897B"
                  />
                  <KpiCard
                    icon="cash-multiple"
                    label="Total Ingresos Locales"
                    value={formatCOP(localStoresIncome)}
                    color="#43A047"
                  />
                </View>
              )}
              {appliedStoreId !== 'consolidado' && (
                <>
                  <View style={styles.kpiRow}>
                    <KpiCard
                      icon="calculator"
                      label="Debe Haber (Teórico)"
                      value={formatCOP(latestCashAuditTheoretical)}
                      color="#6A5ACD"
                    />
                    <KpiCard
                      icon="cash-check"
                      label="Conteo Real (HAY)"
                      value={formatCOP(latestCashAuditActual)}
                      color="#1976D2"
                    />
                  </View>
                  <View style={styles.kpiRow}>
                    <KpiCard
                      icon="scale-balance"
                      label="Descuadre"
                      value={formatCOP(latestCashAuditDiscrepancy)}
                      color={latestCashAuditDiscrepancy >= 0 ? '#388E3C' : '#D32F2F'}
                    />
                  </View>

                  <Card style={[styles.txCard, { marginTop: 4 }]} mode="outlined">
                    <Card.Content style={{ paddingVertical: 10 }}>
                      <Text variant="titleSmall" style={{ fontWeight: '600', marginBottom: 6 }}>
                        Distribución Teórica (Debe Haber)
                      </Text>
                      <View style={{ flexDirection: 'row', justifyContent: 'space-between', flexWrap: 'wrap' }}>
                        <Text variant="bodySmall" style={{ color: '#aaa', marginRight: 8 }}>
                          Efectivo (Tesorería): <Text style={{ color: '#FFF', fontWeight: 'bold' }}>{formatCOP(latestTheoreticalCash)}</Text>
                        </Text>
                        <Text variant="bodySmall" style={{ color: '#aaa', marginRight: 8 }}>
                          Bancos: <Text style={{ color: '#388E3C', fontWeight: 'bold' }}>{formatCOP(latestTheoreticalBank)}</Text>
                        </Text>
                        <Text variant="bodySmall" style={{ color: '#aaa', marginRight: 8 }}>
                          Cartera: <Text style={{ color: '#1976D2', fontWeight: 'bold' }}>{formatCOP(latestTheoreticalCartera)}</Text>
                        </Text>
                        {!isProductionCenter && (
                          <Text variant="bodySmall" style={{ color: '#aaa', marginRight: 8 }}>
                            Base Local: <Text style={{ color: '#E2B13C', fontWeight: 'bold' }}>{formatCOP(latestTheoreticalBase)}</Text>
                          </Text>
                        )}
                        {!isProductionCenter && (
                          <Text variant="bodySmall" style={{ color: '#aaa' }}>
                            Cuentas por Pagar (CP): <Text style={{ color: '#D32F2F', fontWeight: 'bold' }}>{formatCOP(dbCuentasPorPagar)}</Text>
                          </Text>
                        )}
                      </View>
                      {!isProductionCenter && (latestTheoreticalBase !== foundingInitialBase || (latestBaseMove !== null && latestBaseMove.delta !== 0)) && (
                        <View style={{ marginTop: 8, paddingTop: 6, borderTopWidth: 1, borderTopColor: '#2C2C2C' }}>
                          {latestTheoreticalBase !== foundingInitialBase && (
                            <Text variant="bodySmall" style={{ color: '#90CAF9', fontSize: 11 }}>
                              🏦 Base inicial fija en Debe Haber: {formatCOP(foundingInitialBase)} · Cajón hoy: {formatCOP(latestTheoreticalBase)} (
                              {latestTheoreticalBase < foundingInitialBase
                                ? `${formatCOP(foundingInitialBase - latestTheoreticalBase)} consignado en Efectivo/Tesorería`
                                : `${formatCOP(latestTheoreticalBase - foundingInitialBase)} tomado de Efectivo/Tesorería`}
                              )
                            </Text>
                          )}
                          {latestBaseMove !== null && latestBaseMove.delta !== 0 && (
                            <Text variant="bodySmall" style={{ color: '#B0BEC5', fontSize: 11, marginTop: 2 }}>
                              {latestBaseMove.delta < 0
                                ? `📤 Último ajuste (${formatDate(latestBaseMove.date)}): se consignaron ${formatCOP(Math.abs(latestBaseMove.delta))} del cajón a Tesorería.`
                                : `📥 Último ajuste (${formatDate(latestBaseMove.date)}): se tomaron ${formatCOP(latestBaseMove.delta)} de Tesorería para reforzar cajón.`}
                            </Text>
                          )}
                        </View>
                      )}
                    </Card.Content>
                  </Card>
                </>
              )}
              {appliedStoreId !== 'consolidado' && (
                <Card style={styles.txCard} mode="elevated">
                  <Card.Content>
                    <Text variant="titleSmall" style={{ fontWeight: '600', marginBottom: 8 }}>
                      Caja General (Fuerte + Cuenta + Cartera)
                    </Text>
                    <Text variant="bodySmall" style={styles.txInfoText}>
                      Libro diario acumulativo. La base inicial de la sede permanece fija en el Debe Haber; los ajustes de base diarios solo trasladan efectivo entre el cajón y Tesorería.
                    </Text>
                    <View style={styles.txRow}>
                      <Text variant="bodySmall">Base Local (Cajón del día)</Text>
                      <Text variant="bodySmall" style={{ fontWeight: '600' }}>
                        {latestCashAudit ? formatCOP(latestCashAudit.openingBase) : formatCOP(foundingInitialBase)}
                      </Text>
                    </View>
                    <View style={styles.txRow}>
                      <Text variant="bodySmall">Ingresos</Text>
                      <Text variant="bodySmall" style={{ fontWeight: '600', color: '#388E3C' }}>
                        +{latestCashAudit ? formatCOP(latestCashAudit.expectedTotal) : '$0'}
                      </Text>
                    </View>
                    <View style={styles.txRow}>
                      <Text variant="bodySmall">Egresos (Gastos + Compras)</Text>
                      <Text variant="bodySmall" style={{ fontWeight: '600', color: '#D32F2F' }}>
                        -{latestCashAudit ? formatCOP(latestCashAudit.expenses) : '$0'}
                      </Text>
                    </View>
                    <View style={styles.txRow}>
                      <Text variant="bodySmall">Esperado Teórico</Text>
                      <Text variant="bodySmall" style={{ fontWeight: '600', color: '#6A5ACD' }}>
                        {formatCOP(latestCashAuditTheoretical)}
                      </Text>
                    </View>
                    <Divider style={{ marginVertical: 8 }} />
                    <View style={styles.txRow}>
                      <Text variant="bodyMedium" style={{ fontWeight: 'bold' }}>Diferencia Descuadre</Text>
                      <Text
                        variant="bodyMedium"
                        style={{ fontWeight: 'bold', color: latestCashAuditDiscrepancy >= 0 ? '#388E3C' : '#D32F2F' }}
                      >
                        {formatCOP(latestCashAuditDiscrepancy)}
                      </Text>
                    </View>
                  </Card.Content>
                </Card>
              )}

              <View style={styles.navRow}>
                <Button
                  mode="contained"
                  icon="cash-plus"
                  buttonColor="#E63946"
                  textColor="#FFFFFF"
                  onPress={handleOpenAuditModal}
                >
                  Registrar conteo
                </Button>
                <Button
                  mode="contained"
                  icon="file-excel"
                  buttonColor="#2E7D32"
                  textColor="#FFFFFF"
                  onPress={handleExportExcel}
                >
                  Exportar Excel
                </Button>
              </View>

              {appliedStoreId !== 'consolidado' && (
                <>
                  <Text variant="titleMedium" style={[styles.sectionTitle, { fontWeight: '600' }]}>
                    Detalle diario (Caja General)
                  </Text>

                  {cashAuditRows.length === 0 ? (
                    <Card style={styles.txCard} mode="elevated">
                      <Card.Content>
                        <Text variant="titleSmall" style={{ fontWeight: '600', marginBottom: 4 }}>
                          Sin conteos registrados
                        </Text>
                        <Text variant="bodySmall" style={styles.txInfoText}>
                          No hay registros de arqueo para el local o periodo seleccionado.
                        </Text>
                      </Card.Content>
                    </Card>
                  ) : cashAuditRows.map((row) => (
                    <Card key={row.date} style={styles.txCard} mode="elevated">
                      <Card.Content>
                        <View style={styles.txRow}>
                          <View style={{ flex: 1, marginRight: 8 }}>
                            <Text variant="bodyMedium" style={{ fontWeight: '600' }}>{formatDate(row.date)}</Text>
                            <Text variant="bodySmall" style={{ color: '#999', marginTop: 2 }}>
                              Efectivo: {formatCOP(row.actualTotal - row.bankTotal - row.cartera)} | Cuenta: {formatCOP(row.bankTotal)} | Cartera: {formatCOP(row.cartera)}
                            </Text>
                            <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, marginTop: 2 }}>
                              Total Conteo (HAY): {formatCOP(row.actualTotal)}
                            </Text>
                            {row.baseChange !== undefined && row.baseChange !== 0 ? (
                              <Text variant="bodySmall" style={{ color: row.baseChange < 0 ? '#81C784' : '#FFB74D', fontSize: 11, marginTop: 3 }}>
                                {row.baseChange < 0
                                  ? `📤 Base local bajó ${formatCOP(Math.abs(row.baseChange))} → consignado a Tesorería`
                                  : `📥 Base local subió ${formatCOP(row.baseChange)} ← refuerzo desde Tesorería`}
                              </Text>
                            ) : null}
                            {row.notes ? (
                              <Text variant="bodySmall" style={{ color: '#DDBB99', fontStyle: 'italic', marginTop: 4 }}>
                                Nota: {row.notes}
                              </Text>
                            ) : null}
                          </View>
                          <View style={{ alignItems: 'flex-end' }}>
                            <Text
                              variant="bodyMedium"
                              style={{ fontWeight: '700', color: row.discrepancy >= 0 ? '#388E3C' : '#D32F2F' }}
                            >
                              {row.discrepancy > 0 ? '+' : ''}{formatCOP(row.discrepancy)}
                            </Text>
                            <Text variant="bodySmall" style={{ color: '#777', fontSize: 10 }}>
                              Descuadre
                            </Text>
                          </View>
                        </View>
                      </Card.Content>
                    </Card>
                  ))}
                </>
              )}
            </>
          ) : activeView === 'diaria' ? (
            <>
              <Text variant="titleMedium" style={[styles.sectionTitle, { fontWeight: '600', marginBottom: 12 }]}>
                Cierre Caja Diaria (Ventas)
              </Text>
              {reportClosings.length === 0 ? (
                <Card style={styles.txCard} mode="elevated">
                  <Card.Content>
                    <Text variant="titleSmall" style={{ fontWeight: '600', marginBottom: 4 }}>
                      Sin cierres de ventas
                    </Text>
                    <Text variant="bodySmall" style={styles.txInfoText}>
                      No hay registros de cierre en este periodo.
                    </Text>
                  </Card.Content>
                </Card>
              ) : reportClosings.map((closing) => {
                const statusColor = closing.status === ClosingStatus.APPROVED ? '#388E3C' : (closing.status === ClosingStatus.CONFIRMED ? '#1976D2' : '#F57C00');
                const statusText = closing.status === ClosingStatus.APPROVED ? 'Aprobado' : (closing.status === ClosingStatus.CONFIRMED ? 'Pendiente' : 'Borrador');
                const closingStore = stores.find((s) => s.id === closing.storeId);
                const closingOpeningBase = openingsMap[`${closing.storeId}_${closing.date}`] ?? openingsMap[closing.date] ?? getStoreInitialBase(closingStore);
                return (
                  <Card key={closing.id} style={styles.txCard} mode="elevated">
                    <Card.Content>
                      <View style={styles.txRow}>
                        <View style={{ flex: 1, marginRight: 8 }}>
                          <Text variant="bodyMedium" style={{ fontWeight: '600' }}>
                            {appliedStoreId === 'consolidado' ? `${getStoreName(closing.storeId)} · ` : ''}{formatDate(closing.date)}
                          </Text>
                          <Text variant="bodySmall" style={{ color: '#999', marginTop: 2 }}>
                            Base: {formatCOP(closingOpeningBase)} | Ventas: {formatCOP(closing.expectedTotal)}
                          </Text>
                          <Text variant="bodySmall" style={{ color: '#999' }}>
                            Egresos: {formatCOP(closing.expenses)} | Reportado (HAY): {formatCOP(closing.actualTotal)}
                          </Text>
                          <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, marginTop: 4 }}>
                            Estado: <Text style={{ color: statusColor, fontWeight: 'bold' }}>{statusText}</Text>
                          </Text>
                        </View>
                        <View style={{ alignItems: 'flex-end', justifyContent: 'center' }}>
                          <Text
                            variant="bodyMedium"
                            style={{ fontWeight: '700', color: closing.discrepancy >= 0 ? '#388E3C' : '#D32F2F' }}
                          >
                            {closing.discrepancy > 0 ? '+' : ''}{formatCOP(closing.discrepancy)}
                          </Text>
                          <Text variant="bodySmall" style={{ color: '#777', fontSize: 10, marginBottom: 8 }}>
                            Descuadre
                          </Text>
                          {closing.status !== ClosingStatus.APPROVED && (
                            <Button
                              mode="contained"
                              compact
                              buttonColor="#388E3C"
                              textColor="#FFFFFF"
                              style={{ height: 28, justifyContent: 'center' }}
                              onPress={() => handleOpenApproveModal(closing)}
                            >
                              Aprobar
                            </Button>
                          )}
                        </View>
                      </View>
                    </Card.Content>
                  </Card>
                );
              })}
            </>
          ) : activeView === 'rentabilidad' ? (
            <>
          {/* KPI Cards de Rentabilidad P&L */}
          <Text variant="titleSmall" style={styles.kpiSectionTitle}>
            Indicadores de Rentabilidad (P&L)
          </Text>
          <View style={styles.kpiRow}>
            <KpiCard
              icon="currency-usd"
              label="Ventas Netas"
              value={formatCOP(totalIncomeForMargin)}
              color="#388E3C"
            />
            <KpiCard
              icon="food-variant"
              label="Costo Ventas (COGS + Bebidas)"
              value={formatCOP(totalCogsWithLocalSupplies)}
              color="#D32F2F"
            />
          </View>
          <View style={styles.kpiRow}>
            <KpiCard
              icon="chart-line"
              label="Margen Bruto"
              value={`${formatCOP(margenBruto)} (${margenBrutoPct}%)`}
              color={margenBruto >= 0 ? '#388E3C' : '#D32F2F'}
            />
            <KpiCard
              icon="briefcase-outline"
              label="Gastos Operación (OPEX)"
              value={formatCOP(totalOpex)}
              color="#D32F2F"
            />
          </View>
          <View style={styles.kpiRow}>
            <KpiCard
              icon="trending-up"
              label="Utilidad Operacional (EBITDA)"
              value={`${formatCOP(utilidadOperacionalEbitda)} (${margenEbitdaPct}%)`}
              color={utilidadOperacionalEbitda >= 0 ? '#388E3C' : '#D32F2F'}
            />
            <KpiCard
              icon="scale-balance"
              label="Utilidad Neta Final (P&L)"
              value={`${formatCOP(resultadoOperativo)} (${margenOperativoPct}%)`}
              color={resultadoOperativo >= 0 ? '#388E3C' : '#D32F2F'}
            />
          </View>
          <Text variant="bodySmall" style={[styles.txInfoText, styles.kpiHelperText]}>
            Mide la rentabilidad real del negocio: ventas menos recetas, bebidas/insumos locales, gastos del día a día e inversiones en equipos o mercadeo.
          </Text>

          {/* Estado de Resultados en Cascada */}
          {appliedStoreId === 'consolidado' && (
            <Card style={[styles.txCard, { backgroundColor: '#1A222D', borderColor: '#1976D2', borderWidth: 1, marginBottom: 10 }]} mode="outlined">
              <Card.Content style={{ paddingVertical: 10 }}>
                <Text variant="bodySmall" style={{ color: '#90CAF9', lineHeight: 18 }}>
                  ℹ️ <Text style={{ fontWeight: 'bold' }}>Consolidación de Puntos de Venta (Ventas a Clientes Externos):</Text> Esta vista computa la rentabilidad comercial de todos los locales ({formatCOP(salesIncome)}), valorizando los insumos consumidos a precios de tienda y descontando todas las categorías de gasto de los locales. La operación, facturación interna y costos del <Text style={{ fontWeight: 'bold' }}>Centro de Producción</Text> se consultan en su filtro individual.
                </Text>
              </Card.Content>
            </Card>
          )}

          <Card style={styles.txCard} mode="elevated">
            <Card.Content>
              <Text variant="titleSmall" style={{ fontWeight: '600', marginBottom: 4 }}>
                Estado de Resultados Detallado (P&L)
              </Text>
              <Text variant="bodySmall" style={styles.txInfoText}>
                Informe económico en cascada por rubro. Muestra el margen comercial, los gastos recurrentes del día a día, reembolsos de gastos e inversiones no operativas.
              </Text>

              {/* BLOQUE 1: INGRESOS Y COSTO DE VENTAS */}
              <Text variant="labelSmall" style={{ color: '#90CAF9', fontWeight: '700', marginTop: 10, marginBottom: 4 }}>
                1. INGRESOS Y COSTO DE MERCANCÍA VENDIDA
              </Text>

              {isProductionCenter ? (
                <View style={styles.txRow}>
                  <Text variant="bodySmall">(+) Facturación interna por traslados a locales</Text>
                  <Text variant="bodySmall" style={{ fontWeight: '600', color: '#388E3C' }}>
                    +{formatCOP(internalTransferIncome)}
                  </Text>
                </View>
              ) : (
                <View style={styles.txRow}>
                  <Text variant="bodySmall">(+) Ventas a clientes</Text>
                  <Text variant="bodySmall" style={{ fontWeight: '600', color: '#388E3C' }}>
                    +{formatCOP(salesIncome)}
                  </Text>
                </View>
              )}

              <View style={styles.txRow}>
                <Text variant="bodySmall">
                  {isProductionCenter
                    ? '(-) Costo de materia prima de traslados despachados'
                    : '(-) Costo de insumos consumidos (Recetas + Masas + Empaques)'}
                </Text>
                <Text variant="bodySmall" style={{ fontWeight: '600', color: '#D32F2F' }}>
                  -{formatCOP(soldInventoryCost)}
                </Text>
              </View>

              {!isProductionCenter && localDirectSuppliesCost > 0 && (
                <View style={styles.txRow}>
                  <Text variant="bodySmall">
                    (-) Compras directas locales (Bebidas, salsas e insumos externos)
                  </Text>
                  <Text variant="bodySmall" style={{ fontWeight: '600', color: '#D32F2F' }}>
                    -{formatCOP(localDirectSuppliesCost)}
                  </Text>
                </View>
              )}

              <Divider style={{ marginVertical: 8 }} />

              <View style={[styles.txRow, styles.txSubtotalRow]}>
                <Text variant="bodyMedium" style={{ fontWeight: 'bold' }}>
                  (=) MARGEN BRUTO ({margenBrutoPct}%)
                </Text>
                <Text
                  variant="bodyMedium"
                  style={{ fontWeight: 'bold', color: margenBruto >= 0 ? '#388E3C' : '#D32F2F' }}
                >
                  {formatCOP(margenBruto)}
                </Text>
              </View>

              <Divider style={{ marginVertical: 8 }} />

              {/* BLOQUE 2: GASTOS OPERATIVOS DEL DÍA A DÍA (OPEX) */}
              <Text variant="labelSmall" style={{ color: '#FFB74D', fontWeight: '700', marginBottom: 4 }}>
                2. GASTOS OPERATIVOS DEL DÍA A DÍA (OPEX: -{formatCOP(totalOpex)})
              </Text>

              {operatingExpensesByCategory.map((item) => (
                <View key={item.category} style={styles.txRow}>
                  <Text variant="bodySmall">
                    (-) {item.category === 'Compra Turno' ? 'Compra Turno (Vegetales frescos, aseo diario, imprevistos)' : item.category}
                  </Text>
                  <Text variant="bodySmall" style={{ fontWeight: '600', color: '#D32F2F' }}>
                    -{formatCOP(item.total)}
                  </Text>
                </View>
              ))}

              {writeoffInventoryCost > 0 && (
                <View style={styles.txRow}>
                  <Text variant="bodySmall">(-) Bajas y mermas de insumos aprobadas</Text>
                  <Text variant="bodySmall" style={{ fontWeight: '600', color: '#D32F2F' }}>
                    -{formatCOP(writeoffInventoryCost)}
                  </Text>
                </View>
              )}

              {operatingExpensesByCategory.length === 0 && writeoffInventoryCost === 0 && (
                <View style={styles.txRow}>
                  <Text variant="bodySmall" style={{ color: '#888' }}>Sin gastos operativos registrados en este periodo</Text>
                  <Text variant="bodySmall" style={{ color: '#888' }}>{formatCOP(0)}</Text>
                </View>
              )}

              <Divider style={{ marginVertical: 8 }} />

              <View style={[styles.txRow, styles.txSubtotalRow]}>
                <Text variant="bodyMedium" style={{ fontWeight: 'bold' }}>
                  (=) UTILIDAD OPERACIONAL / EBITDA ({margenEbitdaPct}%)
                </Text>
                <Text
                  variant="bodyMedium"
                  style={{ fontWeight: 'bold', color: utilidadOperacionalEbitda >= 0 ? '#388E3C' : '#D32F2F' }}
                >
                  {formatCOP(utilidadOperacionalEbitda)}
                </Text>
              </View>

              {/* BLOQUE 3: REEMBOLSOS OPERATIVOS, INVERSIONES, MERCADEO Y OTROS */}
              {(operatingReimbursementsSum > 0 || investmentExpensesByCategory.length > 0) && (
                <>
                  <Divider style={{ marginVertical: 8 }} />
                  <Text variant="labelSmall" style={{ color: '#CE93D8', fontWeight: '700', marginBottom: 4 }}>
                    3. REEMBOLSOS DE GASTOS, INVERSIONES Y MERCADEO
                  </Text>
                  {operatingReimbursementsSum > 0 && (
                    <View style={styles.txRow}>
                      <Text variant="bodySmall" style={{ flex: 1, paddingRight: 8 }}>
                        (+) Aportes / Reembolsos a gastos operativos ({operatingReimbursementsList.map((i) => i.description).join(' · ')})
                      </Text>
                      <Text variant="bodySmall" style={{ fontWeight: '600', color: '#388E3C' }}>
                        +{formatCOP(operatingReimbursementsSum)}
                      </Text>
                    </View>
                  )}
                  {investmentExpensesByCategory.map((item) => (
                    <View key={item.category} style={styles.txRow}>
                      <Text variant="bodySmall">(-) {item.category}</Text>
                      <Text variant="bodySmall" style={{ fontWeight: '600', color: '#D32F2F' }}>
                        -{formatCOP(item.total)}
                      </Text>
                    </View>
                  ))}
                </>
              )}

              <Divider style={{ marginVertical: 8 }} />

              <View style={[styles.txRow, styles.txSubtotalRow]}>
                <Text variant="titleSmall" style={{ fontWeight: 'bold' }}>
                  (=) UTILIDAD NETA FINAL ({margenOperativoPct}%)
                </Text>
                <Text
                  variant="titleSmall"
                  style={{ fontWeight: 'bold', color: resultadoOperativo >= 0 ? '#388E3C' : '#D32F2F' }}
                >
                  {formatCOP(resultadoOperativo)}
                </Text>
              </View>
            </Card.Content>
          </Card>

          {/* Tarjeta de Conciliación Patrimonial: Origen de Recursos vs Ubicación Actual (Caja + Stock) */}
          <Card style={[styles.txCard, { borderColor: '#E63946', borderWidth: 1 }]} mode="elevated">
            <Card.Content>
              <Text variant="titleSmall" style={{ fontWeight: '700', color: '#F5F0EB', marginBottom: 4 }}>
                🔍 Conciliación Patrimonial: Utilidad (P&L) vs. Caja General + Inventario
              </Text>
              <Text variant="bodySmall" style={styles.txInfoText}>
                Muestra cuánto valor total ha acumulado la sede (Paso 1) y en dónde se encuentra guardado hoy ese valor entre Stock en Bodega y Caja General (Paso 2):
              </Text>

              {(() => {
                const netCashFlow = generalIngresos - generalEgresos;
                const baseVigente = foundingInitialBase;
                const debeHaberCajaGeneral = netCashFlow + baseVigente;
                const totalPatrimonioCajaMasStock = debeHaberCajaGeneral + inventoryAssetValue;
                const cpStoreIdForBridge = stores.find((s) => s.isProductionCenter)?.id;

                const isSupplyExpenseCat = (category: string) => {
                  const c = (category || '').trim().toLowerCase();
                  return c === 'insumos' || c === 'insumo' || c === 'compra insumo' || c === 'proveedores';
                };

                const cpTransferPaymentsInPeriod = isProductionCenter || appliedStoreId === 'consolidado'
                  ? 0
                  : reportExpenses
                      .filter((e) => e.category === 'Traslado')
                      .reduce((sum, e) => sum + e.amount, 0);

                // En el Centro de Producción (y en Consolidado), la materia prima comprada en caja suma
                // las compras del CP más los gastos registrados bajo categoría 'Insumos'/'Proveedores' en el CP
                const cpPurchasesInPeriod = isProductionCenter
                  ? purchaseExpenses
                  : appliedStoreId === 'consolidado'
                    ? reportPurchases
                        .filter((p) => p.storeId === cpStoreIdForBridge)
                        .reduce((sum, p) => sum + p.priceCOP, 0)
                    : 0;

                const cpInsumosExpensesInPeriod = isProductionCenter
                  ? reportExpenses
                      .filter((e) => isSupplyExpenseCat(e.category))
                      .reduce((sum, e) => sum + e.amount, 0)
                  : appliedStoreId === 'consolidado'
                    ? reportExpenses
                        .filter((e) => e.storeId === cpStoreIdForBridge && isSupplyExpenseCat(e.category))
                        .reduce((sum, e) => sum + e.amount, 0)
                    : 0;
                const cpTotalRawMaterialPaid = cpPurchasesInPeriod + cpInsumosExpensesInPeriod;

                // En Consolidado Global, el P&L comercial excluye los gastos operativos del CP, pero Caja General sí los descuenta
                const cpOperatingExpensesInConsolidated = appliedStoreId === 'consolidado'
                  ? reportExpenses
                      .filter((e) => {
                        if (e.storeId !== cpStoreIdForBridge) return false;
                        const c = (e.category || '').trim().toLowerCase();
                        if (c === 'adelanto' || c === 'traslado' || c === 'dividendos') return false;
                        if (isSupplyExpenseCat(e.category)) return false;
                        return true;
                      })
                      .reduce((sum, e) => sum + e.amount, 0)
                  : 0;

                // Diferencia entre lo cobrado en recetas/traslados (P&L) y lo desembolsado por inventario en Caja
                const inventoryTimingDiff = isProductionCenter || appliedStoreId === 'consolidado'
                  ? (soldInventoryCost - cpTotalRawMaterialPaid)
                  : (soldInventoryCost - cpTransferPaymentsInPeriod);

                // Diferencia entre el cambio en inventario pagado y el stock físico actual en bodega
                // Incluye writeoffInventoryCost para no descontar dos veces las mermas ya aprobadas en el P&L
                const stockVsPaidDiff = inventoryAssetValue + inventoryTimingDiff + writeoffInventoryCost;

                // Ingresos de capital en la sede (excluyendo los reembolsos que ya entraron al P&L)
                const capitalInflowForBridge = otherIncomesSum - operatingReimbursementsSum;

                // Partidas explícitas de cruce Caja General vs. P&L en sedes locales (sin ocultar desfases en un residual genérico)
                const isLocalStoreView = !isProductionCenter && appliedStoreId !== 'consolidado';
                const pendingClosingSalesDiff = isLocalStoreView
                  ? (approvedClosingsSalesSum - salesIncome)
                  : 0;
                const compraTurnoInPeriod = isLocalStoreView
                  ? reportExpenses
                      .filter((e) => e.category === 'Compra Turno')
                      .reduce((sum, e) => sum + e.amount, 0)
                  : 0;
                const shiftExpensesSupportDiff = isLocalStoreView
                  ? (compraTurnoInPeriod - approvedClosingsExpensesNetSum)
                  : 0;

                // Las mermas aprobadas (writeoffInventoryCost) restan en P&L como gasto no monetario,
                // pero su impacto físico ya está reflejado dentro de inventoryAssetValue (Stock Físico).
                // Por ello se suman de vuelta al cruzar P&L contra Caja + Stock para no restarlas dos veces.
                const otherReconcilingDiff = netCashFlow - (
                  resultadoOperativo +
                  writeoffInventoryCost +
                  inventoryTimingDiff +
                  capitalInflowForBridge -
                  dividendosTotal -
                  cpOperatingExpensesInConsolidated +
                  pendingClosingSalesDiff +
                  shiftExpensesSupportDiff
                );

                const carteraActiva = latestTheoreticalCartera || dbCartera;
                const dineroLiquidoReal = Math.max(0, debeHaberCajaGeneral - carteraActiva);

                return (
                  <>
                    {/* PASO 1: ORIGEN DEL PATRIMONIO ACUMULADO */}
                    <Text variant="labelSmall" style={{ color: '#FFB74D', fontWeight: '700', marginTop: 12, marginBottom: 6 }}>
                      PASO 1: ¿DE DÓNDE VIENE EL VALOR ACUMULADO EN LA SEDE?
                    </Text>

                    <View style={[styles.txRow, { paddingLeft: 8 }]}>
                      <Text variant="bodySmall" style={{ fontWeight: '700', color: '#E8F5E9' }}>
                        1. (+) Utilidad Neta Final del Negocio (P&L del periodo):
                      </Text>
                      <Text variant="bodySmall" style={{ fontWeight: '700', color: resultadoOperativo >= 0 ? '#66BB6A' : '#EF5350' }}>
                        {resultadoOperativo >= 0 ? '+' : ''}{formatCOP(resultadoOperativo)}
                      </Text>
                    </View>

                    {capitalInflowForBridge > 0 && (
                      <View style={[styles.txRow, { paddingLeft: 8 }]}>
                        <Text variant="bodySmall" style={{ color: '#ccc', flex: 1, paddingRight: 8 }}>
                          2. (+) Capital Inicial inyectado ({capitalIncomesList.map((i) => i.description).slice(0, 2).join(' · ')}):
                        </Text>
                        <Text variant="bodySmall" style={{ fontWeight: '600', color: '#81C784' }}>
                          +{formatCOP(capitalInflowForBridge)}
                        </Text>
                      </View>
                    )}

                    {baseVigente > 0 && (
                      <View style={[styles.txRow, { paddingLeft: 8 }]}>
                        <Text variant="bodySmall" style={{ color: '#ccc' }}>
                          {`3. (+) Base Inicial de Caja ${appliedStoreId === 'consolidado' ? 'de las sedes' : 'fundacional'} (sumada en el Debe Haber):`}
                        </Text>
                        <Text variant="bodySmall" style={{ fontWeight: '600', color: '#81C784' }}>
                          +{formatCOP(baseVigente)}
                        </Text>
                      </View>
                    )}

                    {dividendosTotal > 0 && (
                      <View style={[styles.txRow, { paddingLeft: 8 }]}>
                        <Text variant="bodySmall" style={{ color: '#ccc' }}>
                          (-) Retiro de Utilidades / Dividendos entregados a Socios:
                        </Text>
                        <Text variant="bodySmall" style={{ fontWeight: '600', color: '#EF5350' }}>
                          -{formatCOP(dividendosTotal)}
                        </Text>
                      </View>
                    )}

                    {appliedStoreId === 'consolidado' && cpOperatingExpensesInConsolidated > 0 && (
                      <View style={[styles.txRow, { paddingLeft: 8 }]}>
                        <Text variant="bodySmall" style={{ color: '#ccc', flex: 1, paddingRight: 8 }}>
                          (-) Gastos operativos e inversiones del Centro de Producción (excluidos del P&L comercial):
                        </Text>
                        <Text variant="bodySmall" style={{ fontWeight: '600', color: '#EF5350' }}>
                          -{formatCOP(cpOperatingExpensesInConsolidated)}
                        </Text>
                      </View>
                    )}

                    {!isProductionCenter && appliedStoreId !== 'consolidado' && (
                      <View style={{ backgroundColor: '#1A1E24', borderRadius: 8, padding: 10, marginTop: 6, marginBottom: 4, marginLeft: 8, borderLeftWidth: 3, borderLeftColor: '#FFB74D' }}>
                        <View style={styles.txRow}>
                          <Text variant="bodySmall" style={{ color: '#FFE0B2', fontWeight: '600', flex: 1, paddingRight: 8 }}>
                            4. (+/-) Variación de Stock / Mermas no registradas / Ajustes de conteo:
                          </Text>
                          <Text variant="bodySmall" style={{ fontWeight: '700', color: stockVsPaidDiff >= 0 ? '#66BB6A' : '#FFB74D' }}>
                            {stockVsPaidDiff >= 0 ? '+' : ''}{formatCOP(stockVsPaidDiff)}
                          </Text>
                        </View>
                        <Text variant="bodySmall" style={{ color: '#90A4AE', fontSize: 11, marginTop: 2 }}>
                          Detalle: Se pagaron {formatCOP(cpTransferPaymentsInPeriod)} al CP y se consumieron {formatCOP(soldInventoryCost)} en recetas (quedaron {formatCOP(Math.max(0, -inventoryTimingDiff))} pagados para stock). Como hoy hay {formatCOP(inventoryAssetValue)} en stock físico, la diferencia acumulada por conteos/mermas es {formatCOP(stockVsPaidDiff)}.
                        </Text>
                      </View>
                    )}

                    {appliedStoreId === 'consolidado' && (
                      <View style={{ backgroundColor: '#1A1E24', borderRadius: 8, padding: 10, marginTop: 6, marginBottom: 4, marginLeft: 8, borderLeftWidth: 3, borderLeftColor: '#FFB74D' }}>
                        <View style={styles.txRow}>
                          <Text variant="bodySmall" style={{ color: '#FFE0B2', fontWeight: '600', flex: 1, paddingRight: 8 }}>
                            4. (+/-) Variación de Stock Consolidado y Compras de Materia Prima CP vs. Costo de Ventas:
                          </Text>
                          <Text variant="bodySmall" style={{ fontWeight: '700', color: stockVsPaidDiff >= 0 ? '#66BB6A' : '#FFB74D' }}>
                            {stockVsPaidDiff >= 0 ? '+' : ''}{formatCOP(stockVsPaidDiff)}
                          </Text>
                        </View>
                        <Text variant="bodySmall" style={{ color: '#90A4AE', fontSize: 11, marginTop: 2 }}>
                          Detalle: El CP desembolsó {formatCOP(cpTotalRawMaterialPaid)} en materia prima ({formatCOP(cpPurchasesInPeriod)} en Compras + {formatCOP(cpInsumosExpensesInPeriod)} en Insumos/Proveedores), se descargaron {formatCOP(soldInventoryCost)} en el costo consolidado de ventas y hoy existen {formatCOP(inventoryAssetValue)} en stock físico total.
                        </Text>
                      </View>
                    )}

                    {isProductionCenter && (
                      <View style={{ backgroundColor: '#1A1E24', borderRadius: 8, padding: 10, marginTop: 6, marginBottom: 4, marginLeft: 8, borderLeftWidth: 3, borderLeftColor: '#FFB74D' }}>
                        <View style={styles.txRow}>
                          <Text variant="bodySmall" style={{ color: '#FFE0B2', fontWeight: '600', flex: 1, paddingRight: 8 }}>
                            4. (+/-) Superávit de Producción y Valorización de Stock en Bodega CP:
                          </Text>
                          <Text variant="bodySmall" style={{ fontWeight: '700', color: stockVsPaidDiff >= 0 ? '#66BB6A' : '#FFB74D' }}>
                            {stockVsPaidDiff >= 0 ? '+' : ''}{formatCOP(stockVsPaidDiff)}
                          </Text>
                        </View>
                        <Text variant="bodySmall" style={{ color: '#90A4AE', fontSize: 11, marginTop: 2 }}>
                          Detalle: Se compraron {formatCOP(cpTotalRawMaterialPaid)} en materia prima ({formatCOP(purchaseExpenses)} por Compras + {formatCOP(cpInsumosExpensesInPeriod)} por Gastos Insumos) y aún quedan {formatCOP(inventoryAssetValue)} en stock en bodega (consumo real de compras: {formatCOP(Math.max(0, cpTotalRawMaterialPaid - inventoryAssetValue))}), frente a {formatCOP(soldInventoryCost)} descargados a costo estándar en traslados del P&L.
                        </Text>
                      </View>
                    )}

                    {Math.abs(pendingClosingSalesDiff) > 100 && (
                      <View style={[styles.txRow, { paddingLeft: 8, marginTop: 4 }]}>
                        <Text variant="bodySmall" style={{ color: '#ccc', flex: 1, paddingRight: 8 }}>
                          (+/-) Ventas en P&L con cierre de caja pendiente de aprobar / turno abierto:
                        </Text>
                        <Text variant="bodySmall" style={{ fontWeight: '600', color: pendingClosingSalesDiff >= 0 ? '#66BB6A' : '#FFB74D' }}>
                          {pendingClosingSalesDiff >= 0 ? '+' : ''}{formatCOP(pendingClosingSalesDiff)}
                        </Text>
                      </View>
                    )}

                    {Math.abs(shiftExpensesSupportDiff) > 100 && (
                      <View style={[styles.txRow, { paddingLeft: 8, marginTop: 4 }]}>
                        <Text variant="bodySmall" style={{ color: '#ccc', flex: 1, paddingRight: 8 }}>
                          (+/-) Diferencia entre soportes Compra Turno y gastos reportados en cierres:
                        </Text>
                        <Text variant="bodySmall" style={{ fontWeight: '600', color: shiftExpensesSupportDiff >= 0 ? '#66BB6A' : '#FFB74D' }}>
                          {shiftExpensesSupportDiff >= 0 ? '+' : ''}{formatCOP(shiftExpensesSupportDiff)}
                        </Text>
                      </View>
                    )}

                    {Math.abs(otherReconcilingDiff) > 100 && (
                      <View style={[styles.txRow, { paddingLeft: 8, marginTop: 4 }]}>
                        <Text variant="bodySmall" style={{ color: '#ccc', flex: 1, paddingRight: 8 }}>
                          {isProductionCenter
                            ? '(+/-) Diferencia por fecha de corte entre orden de despacho y recepción de traslados en tiendas:'
                            : '(+/-) Diferencia residual por fecha de corte (revisar registros):'}
                        </Text>
                        <Text variant="bodySmall" style={{ fontWeight: '600', color: otherReconcilingDiff >= 0 ? '#66BB6A' : '#FFB74D' }}>
                          {otherReconcilingDiff >= 0 ? '+' : ''}{formatCOP(otherReconcilingDiff)}
                        </Text>
                      </View>
                    )}

                    <View style={[styles.txRow, styles.txSubtotalRow, { marginTop: 8, backgroundColor: '#1E2A22', paddingHorizontal: 10, borderRadius: 8 }]}>
                      <Text variant="bodyMedium" style={{ fontWeight: 'bold', color: '#E8F5E9' }}>
                        (=) TOTAL PATRIMONIO ACUMULADO (CAJA GENERAL + STOCK):
                      </Text>
                      <Text variant="bodyMedium" style={{ fontWeight: 'bold', color: '#66BB6A' }}>
                        {formatCOP(totalPatrimonioCajaMasStock)}
                      </Text>
                    </View>

                    {/* PASO 2: DÓNDE ESTÁN HOY ESOS RECURSOS */}
                    <Divider style={{ marginVertical: 12 }} />
                    <Text variant="labelSmall" style={{ color: '#80DEEA', fontWeight: '700', marginBottom: 6 }}>
                      PASO 2: ¿DÓNDE ESTÁN GUARDADOS HOY ESOS {formatCOP(totalPatrimonioCajaMasStock)}?
                    </Text>

                    <View style={[styles.txRow, { paddingLeft: 8 }]}>
                      <Text variant="bodySmall" style={{ fontWeight: '700', color: '#A5D6A7' }}>
                        1. 📦 En Stock Físico en Bodega / Neveras hoy (Mercancía lista para vender):
                      </Text>
                      <Text variant="bodySmall" style={{ fontWeight: '700', color: '#66BB6A' }}>
                        {formatCOP(inventoryAssetValue)}
                      </Text>
                    </View>

                    <View style={[styles.txRow, { paddingLeft: 8, marginTop: 4 }]}>
                      <Text variant="bodySmall" style={{ fontWeight: '700', color: '#80DEEA' }}>
                        2. 🏦 En el Debe Haber de Caja General (Flujo Neto {formatCOP(netCashFlow)}{baseVigente > 0 ? ` + Base ${formatCOP(baseVigente)}` : ''}):
                      </Text>
                      <Text variant="bodySmall" style={{ fontWeight: '700', color: '#26C6DA' }}>
                        {formatCOP(debeHaberCajaGeneral)}
                      </Text>
                    </View>

                    {appliedStoreId !== 'consolidado' && (
                      <View style={{ backgroundColor: '#1A1E24', borderRadius: 8, padding: 10, marginTop: 6, marginLeft: 16, borderLeftWidth: 3, borderLeftColor: '#26C6DA' }}>
                        <Text variant="labelSmall" style={{ color: '#B0BEC5', fontWeight: '700', marginBottom: 4 }}>
                          Desglose de los {formatCOP(debeHaberCajaGeneral)} del Debe Haber en Caja General:
                        </Text>
                        <View style={styles.txRow}>
                          <Text variant="bodySmall" style={{ color: '#FFF59D', flex: 1, paddingRight: 8 }}>
                            🤝 En Cuentas por Cobrar / Cartera (Ventas fiadas y adelantos pendientes):
                          </Text>
                          <Text variant="bodySmall" style={{ fontWeight: '700', color: '#FFD54F' }}>
                            {formatCOP(carteraActiva)}
                          </Text>
                        </View>
                        <View style={styles.txRow}>
                          <Text variant="bodySmall" style={{ color: '#80CBC4', flex: 1, paddingRight: 8 }}>
                            💵 Dinero Líquido Teórico Disponible (Tesorería + Bancos + Base Local):
                          </Text>
                          <Text variant="bodySmall" style={{ fontWeight: '700', color: '#4DD0E1' }}>
                            {formatCOP(dineroLiquidoReal)}
                          </Text>
                        </View>
                      </View>
                    )}

                    <View style={[styles.txRow, styles.txSubtotalRow, { marginTop: 10, backgroundColor: '#16222A', paddingHorizontal: 10, borderRadius: 8 }]}>
                      <Text variant="bodyMedium" style={{ fontWeight: 'bold', color: '#80DEEA' }}>
                        (=) SUMA TOTAL (STOCK EN BODEGA + DEBE HABER CAJA GENERAL):
                      </Text>
                      <Text variant="bodyMedium" style={{ fontWeight: 'bold', color: '#26C6DA' }}>
                        {formatCOP(totalPatrimonioCajaMasStock)}
                      </Text>
                    </View>

                    {dbCuentasPorPagar > 0 && (
                      <View style={[styles.txRow, { marginTop: 8, paddingHorizontal: 8 }]}>
                        <Text variant="bodySmall" style={{ color: '#FFCC80' }}>
                          📌 Nota informativa — Cuentas por Pagar actuales al Centro de Producción:
                        </Text>
                        <Text variant="bodySmall" style={{ fontWeight: '700', color: '#FFA726' }}>
                          {formatCOP(dbCuentasPorPagar)}
                        </Text>
                      </View>
                    )}
                  </>
                );
              })()}
            </Card.Content>
          </Card>

          {/* Tarjeta de Stock Valorizado */}
          <Card style={styles.txCard} mode="elevated">
            <Card.Content>
              <Text variant="titleSmall" style={{ fontWeight: '700', color: '#F5F0EB', marginBottom: 4 }}>
                📦 {appliedStoreId === 'consolidado' ? 'Stock Valorizado por Sede' : `Stock Valorizado (${appliedStore?.name ?? 'Sede'})`}
              </Text>
              <Text variant="bodySmall" style={[styles.txInfoText, { marginBottom: 12 }]}>
                Valor monetario real de los insumos y materias primas disponibles en bodega:
              </Text>

              {appliedStoreId === 'consolidado' ? (
                <>
                  {storeStockValuations.map((st) => (
                    <View key={st.storeId} style={[styles.txRow, { paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: '#2A2A2A' }]}>
                      <View style={{ flex: 1 }}>
                        <Text variant="bodyMedium" style={{ fontWeight: '600', color: '#F5F0EB' }}>
                          {st.isProductionCenter ? '🏭' : '🍕'} {st.storeName}
                        </Text>
                        <Text variant="bodySmall" style={{ color: '#888' }}>
                          {st.itemCount} insumos registrados
                        </Text>
                      </View>
                      <Text variant="titleSmall" style={{ fontWeight: '700', color: '#4CAF50' }}>
                        {formatCOP(st.totalValueCop)}
                      </Text>
                    </View>
                  ))}
                  <Divider style={{ marginVertical: 8 }} />
                  <View style={[styles.txRow, styles.txSubtotalRow]}>
                    <Text variant="bodyMedium" style={{ fontWeight: 'bold' }}>
                      Total Inventario Empresa
                    </Text>
                    <Text variant="bodyMedium" style={{ fontWeight: 'bold', color: '#4CAF50' }}>
                      {formatCOP(storeStockValuations.reduce((sum, s) => sum + s.totalValueCop, 0))}
                    </Text>
                  </View>
                </>
              ) : (
                <View style={[styles.txRow, styles.txSubtotalRow]}>
                  <View style={{ flex: 1 }}>
                    <Text variant="bodyMedium" style={{ fontWeight: '600' }}>Stock Físico en Bodega</Text>
                    <Text variant="bodySmall" style={{ color: '#888' }}>
                      {inventoryValuationRows.length} insumos con existencias activas
                    </Text>
                  </View>
                  <Text variant="titleMedium" style={{ fontWeight: 'bold', color: '#4CAF50' }}>
                    {formatCOP(inventoryAssetValue)}
                  </Text>
                </View>
              )}
            </Card.Content>
          </Card>

      {/* Nav buttons */}
      <View style={styles.navRow}>
        <Button
          mode="contained"
          icon="file-excel"
          buttonColor="#2E7D32"
          textColor="#FFFFFF"
          onPress={handleExportExcel}
          style={{ flex: 1 }}
        >
          Exportar Excel
        </Button>
      </View>

      {/* C1: Daily Audit / Arqueo Diario — solo para Hoy */}
      {period === 'hoy' && <Card style={styles.txCard} mode="elevated">
        <Card.Content>
          <Text variant="titleSmall" style={{ fontWeight: '600', marginBottom: 8 }}>
            Arqueo Diario
          </Text>
          <View style={styles.txRow}>
            <Text variant="bodySmall">Apertura</Text>
            <Text variant="bodySmall" style={{ fontWeight: '600' }}>{formatCOP(openingBase)}</Text>
          </View>
          <View style={styles.txRow}>
            <Text variant="bodySmall">+ Ventas Efectivo</Text>
            <Text variant="bodySmall" style={{ fontWeight: '600', color: '#388E3C' }}>{formatCOP(todayCashSales)}</Text>
          </View>
          <View style={styles.txRow}>
            <Text variant="bodySmall">- Egresos Efectivo</Text>
            <Text variant="bodySmall" style={{ fontWeight: '600', color: '#D32F2F' }}>{formatCOP(todayCashExpenses)}</Text>
          </View>
          <Divider style={{ marginVertical: 8 }} />
          <View style={[styles.txRow, styles.txSubtotalRow]}>
            <Text variant="bodyMedium" style={{ fontWeight: 'bold' }}>Esperado en Caja</Text>
            <Text variant="bodyMedium" style={{ fontWeight: 'bold', color: '#1976D2' }}>
              {formatCOP(openingBase + todayCashSales - todayCashExpenses)}
            </Text>
          </View>
          {closingActual !== null && (
            <>
              <View style={styles.txRow}>
                <Text variant="bodySmall">Real (Cierre)</Text>
                <Text variant="bodySmall" style={{ fontWeight: '600' }}>{formatCOP(closingActual)}</Text>
              </View>
              <View style={[styles.txRow, styles.txSubtotalRow]}>
                <Text variant="bodyMedium" style={{ fontWeight: 'bold' }}>Diferencia</Text>
                <Text
                  variant="bodyMedium"
                  style={{
                    fontWeight: 'bold',
                    color: (closingActual - (openingBase + todayCashSales - todayCashExpenses)) === 0 ? '#388E3C' : '#D32F2F',
                  }}
                >
                  {formatCOP(closingActual - (openingBase + todayCashSales - todayCashExpenses))}
                </Text>
              </View>
            </>
          )}
        </Card.Content>
      </Card>}

      {/* Recent transactions */}
      <Text variant="titleSmall" style={[styles.kpiSectionTitle, { marginTop: 16 }]}>
        Transacciones Recientes
      </Text>

      {recentSales.map((sale) => (
        <Card key={sale.id} style={styles.txCard} mode="elevated">
          <Card.Content style={styles.txRow}>
            <View style={{ flex: 1, marginRight: 8 }}>
              <Text variant="bodyMedium" style={{ fontWeight: '600' }}>
                {sale.customerNote ? `Venta: ${sale.customerNote}` : (sale.debtorName ? `Venta crédito: ${sale.debtorName}` : 'Venta general')}
              </Text>
              <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }} numberOfLines={2}>
                {formatDateTime(sale.timestamp)} · {sale.paymentMethod}
              </Text>
            </View>
            <Text variant="bodyMedium" style={{ fontWeight: '600', color: '#388E3C', flexShrink: 0, marginRight: 4 }}>
              +{formatCOP(sale.totalAmount)}
            </Text>
            <IconButton
              icon="delete-outline"
              size={18}
              iconColor="#D32F2F"
              onPress={() => handleDeleteSale(sale)}
              style={{ margin: 0 }}
            />
          </Card.Content>
        </Card>
      ))}

      {recentExpenses.map((expense) => (
        <Card key={expense.id} style={styles.txCard} mode="elevated">
          <Card.Content style={styles.txRow}>
            <View style={{ flex: 1, marginRight: 8 }}>
              <Text variant="bodyMedium" style={{ fontWeight: '600' }}>{expense.category}</Text>
              <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }} numberOfLines={2}>
                {expense.description}
              </Text>
            </View>
            <Text variant="bodyMedium" style={{ fontWeight: '600', color: '#D32F2F', flexShrink: 0, marginRight: 4 }}>
              -{formatCOP(expense.amount)}
            </Text>
            <IconButton
              icon="pencil-outline"
              size={18}
              iconColor="#FF9800"
              onPress={() => handleEditExpense(expense)}
              style={{ margin: 0 }}
            />
            <IconButton
              icon="delete-outline"
              size={18}
              iconColor="#D32F2F"
              onPress={() => handleDeleteExpense(expense)}
              style={{ margin: 0 }}
            />
          </Card.Content>
        </Card>
      ))}

      {recentPurchases.map((purchase) => (
        <Card key={purchase.id} style={styles.txCard} mode="elevated">
          <Card.Content style={styles.txRow}>
            <View style={{ flex: 1, marginRight: 8 }}>
              <Text variant="bodyMedium" style={{ fontWeight: '600' }}>Compra de insumos</Text>
              <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }} numberOfLines={2}>
                {formatDateTime(purchase.timestamp)} · {purchase.supplier}
              </Text>
            </View>
            <Text variant="bodyMedium" style={{ fontWeight: '600', color: '#D32F2F', flexShrink: 0, marginRight: 4 }}>
              -{formatCOP(purchase.priceCOP)}
            </Text>
            <IconButton
              icon="delete-outline"
              size={18}
              iconColor="#D32F2F"
              onPress={() => handleDeletePurchase(purchase)}
              style={{ margin: 0 }}
            />
          </Card.Content>
        </Card>
      ))}

      {recentIncomingTransfers.map((transfer) => (
        <Card key={transfer.id} style={styles.txCard} mode="elevated">
          <Card.Content style={styles.txRow}>
            <View style={{ flex: 1, marginRight: 8 }}>
              <Text variant="bodyMedium" style={{ fontWeight: '600' }}>Traslado recibido</Text>
              <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }} numberOfLines={2}>
                {formatTransferDate(transfer)} · {getStoreName(transfer.fromStoreId)}
              </Text>
            </View>
            <Text variant="bodyMedium" style={{ fontWeight: '600', color: '#D32F2F', flexShrink: 0, marginRight: 4 }}>
              -{formatCOP(transfer.totalPriceCop ?? 0)}
            </Text>
          </Card.Content>
        </Card>
      ))}

      {recentOutgoingTransfers.map((transfer) => (
        <Card key={transfer.id} style={styles.txCard} mode="elevated">
          <Card.Content style={styles.txRow}>
            <View style={{ flex: 1, marginRight: 8 }}>
              <Text variant="bodyMedium" style={{ fontWeight: '600' }}>Traslado facturado</Text>
              <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }} numberOfLines={2}>
                {formatTransferDate(transfer)} · {getStoreName(transfer.toStoreId)}
              </Text>
            </View>
            <Text variant="bodyMedium" style={{ fontWeight: '600', color: '#388E3C', flexShrink: 0, marginRight: 4 }}>
              +{formatCOP(transfer.totalPriceCop ?? 0)}
            </Text>
          </Card.Content>
        </Card>
      ))}
            </>
          ) : (
            <>
              {/* Selector de Mes para Cierres Mensuales */}
              <View style={[styles.txRow, { justifyContent: 'center', alignItems: 'center', marginVertical: 8 }]}>
                <IconButton icon="chevron-left" onPress={goToPreviousClosingMonth} />
                <Text variant="titleLarge" style={{ fontWeight: 'bold', color: '#F5F0EB', marginHorizontal: 8 }}>
                  {MONTH_NAMES[closingMonth]} {closingYear}
                </Text>
                <IconButton
                  icon="chevron-right"
                  onPress={goToNextClosingMonth}
                  disabled={isClosingMonthFuture}
                />
              </View>

              {/* Cierres Mensuales: Estado de Flujo de Efectivo */}
              <Text variant="titleSmall" style={styles.kpiSectionTitle}>
                Estado de Flujo de Efectivo Mensual ({MONTH_NAMES[closingMonth]} {closingYear})
              </Text>

              {appliedStoreId === 'consolidado' && (
                <Card style={[styles.txCard, { backgroundColor: '#1A2A3A', borderColor: '#1976D2', borderWidth: 1, marginBottom: 12 }]} mode="elevated">
                  <Card.Content>
                    <Text variant="bodySmall" style={{ color: '#90CAF9', lineHeight: 18 }}>
                      ℹ️ <Text style={{ fontWeight: 'bold', color: '#90CAF9' }}>Flujo de Caja Consolidado:</Text> Muestra la liquidez neta real transaccionada con terceros (clientes, proveedores, nóminas y arrendadores). Los pagos inter-sede de insumos han sido neteados para evitar duplicidades contables.
                    </Text>
                  </Card.Content>
                </Card>
              )}
              <View style={styles.kpiRow}>
                <KpiCard
                  icon="cash-plus"
                  label="Total Entradas"
                  value={formatCOP(cashSalesSum + bankSalesSum + otherIncomesSum)}
                  color="#388E3C"
                />
                <KpiCard
                  icon="cash-minus"
                  label="Total Salidas"
                  value={formatCOP(suppliesExpensesSum + payrollExpensesSum + operationsExpensesSum)}
                  color="#D32F2F"
                />
              </View>
              <View style={styles.kpiRow}>
                <KpiCard
                  icon="scale-balance"
                  label="Flujo Neto de Caja"
                  value={formatCOP((cashSalesSum + bankSalesSum + otherIncomesSum) - (suppliesExpensesSum + payrollExpensesSum + operationsExpensesSum))}
                  color={((cashSalesSum + bankSalesSum + otherIncomesSum) - (suppliesExpensesSum + payrollExpensesSum + operationsExpensesSum)) >= 0 ? '#388E3C' : '#D32F2F'}
                />
                {advancesTotal > 0 && (
                  <KpiCard
                    icon="account-cash"
                    label="Adelantos (Cartera)"
                    value={formatCOP(advancesTotal)}
                    color="#F57C00"
                  />
                )}
              </View>

              {/* Tarjeta 1: Entradas de Dinero */}
              <Card style={styles.txCard} mode="elevated">
                <Card.Content>
                  <Text variant="titleSmall" style={{ fontWeight: '700', color: '#388E3C', marginBottom: 8 }}>
                    📥 Flujo de Entradas de Dinero (Cobros del Período)
                  </Text>
                  <View style={styles.txRow}>
                    <Text variant="bodySmall">Ventas en Efectivo</Text>
                    <Text variant="bodySmall" style={{ fontWeight: '600', color: '#388E3C' }}>
                      +{formatCOP(cashSalesSum)}
                    </Text>
                  </View>
                  <View style={styles.txRow}>
                    <Text variant="bodySmall">Ventas por Banco / Transferencias / Datáfono</Text>
                    <Text variant="bodySmall" style={{ fontWeight: '600', color: '#1976D2' }}>
                      +{formatCOP(bankSalesSum)}
                    </Text>
                  </View>
                  {otherIncomesSum > 0 && (
                    <View style={styles.txRow}>
                      <Text variant="bodySmall">Otros Ingresos Registrados</Text>
                      <Text variant="bodySmall" style={{ fontWeight: '600', color: '#388E3C' }}>
                        +{formatCOP(otherIncomesSum)}
                      </Text>
                    </View>
                  )}
                  <Divider style={{ marginVertical: 8 }} />
                  <View style={[styles.txRow, styles.txSubtotalRow]}>
                    <Text variant="bodyMedium" style={{ fontWeight: 'bold' }}>Total Dinero Ingresado</Text>
                    <Text variant="bodyMedium" style={{ fontWeight: 'bold', color: '#388E3C' }}>
                      +{formatCOP(cashSalesSum + bankSalesSum + otherIncomesSum)}
                    </Text>
                  </View>
                </Card.Content>
              </Card>

              {/* Tarjeta 2: Salidas de Dinero */}
              <Card style={styles.txCard} mode="elevated">
                <Card.Content>
                  <Text variant="titleSmall" style={{ fontWeight: '700', color: '#D32F2F', marginBottom: 8 }}>
                    📤 Flujo de Salidas de Dinero (Pagos Efectuados)
                  </Text>
                  <View style={styles.txRow}>
                    <Text variant="bodySmall">Insumos, Compras y Traslados</Text>
                    <Text variant="bodySmall" style={{ fontWeight: '600', color: '#D32F2F' }}>
                      -{formatCOP(suppliesExpensesSum)}
                    </Text>
                  </View>
                  <View style={styles.txRow}>
                    <Text variant="bodySmall">Nómina y Turnos de Personal</Text>
                    <Text variant="bodySmall" style={{ fontWeight: '600', color: '#D32F2F' }}>
                      -{formatCOP(payrollExpensesSum)}
                    </Text>
                  </View>
                  <View style={styles.txRow}>
                    <Text variant="bodySmall">Gastos Operativos (Arriendos, Servicios, Aseo, Mantenimiento)</Text>
                    <Text variant="bodySmall" style={{ fontWeight: '600', color: '#D32F2F' }}>
                      -{formatCOP(operationsExpensesSum)}
                    </Text>
                  </View>
                  <Divider style={{ marginVertical: 8 }} />
                  <View style={[styles.txRow, styles.txSubtotalRow]}>
                    <Text variant="bodyMedium" style={{ fontWeight: 'bold' }}>Total Dinero Egresado</Text>
                    <Text variant="bodyMedium" style={{ fontWeight: 'bold', color: '#D32F2F' }}>
                      -{formatCOP(suppliesExpensesSum + payrollExpensesSum + operationsExpensesSum)}
                    </Text>
                  </View>
                </Card.Content>
              </Card>

              {/* Tarjeta 3: Resultado de Liquidez */}
              <Card style={[styles.txCard, { borderColor: '#1976D2', borderWidth: 1 }]} mode="elevated">
                <Card.Content>
                  <View style={styles.txRow}>
                    <Text variant="titleMedium" style={{ fontWeight: 'bold' }}>
                      Flujo Neto de Caja del Mes
                    </Text>
                    <Text
                      variant="titleMedium"
                      style={{
                        fontWeight: 'bold',
                        color: ((cashSalesSum + bankSalesSum + otherIncomesSum) - (suppliesExpensesSum + payrollExpensesSum + operationsExpensesSum)) >= 0 ? '#388E3C' : '#D32F2F',
                      }}
                    >
                      {formatCOP((cashSalesSum + bankSalesSum + otherIncomesSum) - (suppliesExpensesSum + payrollExpensesSum + operationsExpensesSum))}
                    </Text>
                  </View>
                  <Text variant="bodySmall" style={{ color: '#aaa', fontStyle: 'italic', marginTop: 4 }}>
                    {((cashSalesSum + bankSalesSum + otherIncomesSum) - (suppliesExpensesSum + payrollExpensesSum + operationsExpensesSum)) >= 0
                      ? '💡 Superávit de efectivo: En este período ingresó más dinero líquido a caja y bancos del que se gastó.'
                      : '💡 Déficit de efectivo: En este período los egresos pagados superaron los ingresos cobrados (por compras extraordinarias de insumos o reinversión en inventario).'}
                  </Text>
                </Card.Content>
              </Card>

              {/* Tarjeta 4: Cartera / Adelantos */}
              {advancesTotal > 0 && (
                <Card style={styles.txCard} mode="outlined">
                  <Card.Content>
                    <View style={styles.txRow}>
                      <View style={{ flex: 1 }}>
                        <Text variant="bodyMedium" style={{ fontWeight: '600', color: '#F57C00' }}>
                          Adelantos a Personal (Bolsillo Cartera)
                        </Text>
                        <Text variant="bodySmall" style={{ color: '#aaa' }}>
                          Dinero entregado a trabajadores pendiente de descuento en nómina (activo circulante, no gasto).
                        </Text>
                      </View>
                      <Text variant="titleSmall" style={{ fontWeight: '700', color: '#F57C00' }}>
                        {formatCOP(advancesTotal)}
                      </Text>
                    </View>
                  </Card.Content>
                </Card>
              )}

              {/* Tarjeta 5: Historial de Cierres Diarios */}
              {reportClosings.length > 0 && (
                <Card style={styles.txCard} mode="elevated">
                  <Card.Content>
                    <Text variant="titleSmall" style={{ fontWeight: '600', marginBottom: 12 }}>
                      Historial de Cierres Diarios de Caja ({reportClosings.length})
                    </Text>
                    {reportClosings.map((closing) => {
                      const statusColor = closing.status === ClosingStatus.APPROVED ? '#388E3C'
                        : closing.status === ClosingStatus.CONFIRMED ? '#1976D2' : '#F57C00';
                      const statusLabel = closing.status === ClosingStatus.APPROVED ? 'Aprobado'
                        : closing.status === ClosingStatus.CONFIRMED ? 'Confirmado' : 'Borrador';
                      const discColor = Math.abs(closing.discrepancy) < 1000 ? '#388E3C' : '#D32F2F';

                      return (
                        <View key={closing.id} style={{ borderBottomWidth: 1, borderBottomColor: '#333', paddingVertical: 8 }}>
                          <View style={styles.txRow}>
                            <Text variant="bodyMedium" style={{ color: '#F5F0EB', fontWeight: '600' }}>
                              {appliedStoreId === 'consolidado' ? `${getStoreName(closing.storeId)} · ` : ''}{formatDate(closing.date)}
                            </Text>
                            <Text variant="labelSmall" style={{ color: statusColor, fontWeight: '700' }}>
                              {statusLabel}
                            </Text>
                          </View>
                          <View style={styles.txRow}>
                            <Text variant="bodySmall" style={{ color: '#999' }}>Esperado en Caja:</Text>
                            <Text variant="bodySmall" style={{ color: '#F5F0EB' }}>{formatCOP(closing.expectedTotal)}</Text>
                          </View>
                          <View style={styles.txRow}>
                            <Text variant="bodySmall" style={{ color: '#999' }}>Real en Caja:</Text>
                            <Text variant="bodySmall" style={{ color: '#F5F0EB' }}>{formatCOP(closing.actualTotal)}</Text>
                          </View>
                          <View style={styles.txRow}>
                            <Text variant="bodySmall" style={{ color: '#999' }}>Diferencia:</Text>
                            <Text variant="bodySmall" style={{ color: discColor, fontWeight: '700' }}>
                              {formatCOP(closing.discrepancy)}
                            </Text>
                          </View>
                        </View>
                      );
                    })}
                  </Card.Content>
                </Card>
              )}
            </>
          )}

      <View style={{ height: 100 }} />

      {/* Cash Audit Modal */}
      <Portal>
        <Modal
          visible={auditModalVisible}
          onDismiss={() => {
            if (!auditSaving) {
              setAuditModalVisible(false);
              setAuditError('');
            }
          }}
          contentContainerStyle={[styles.modal, { backgroundColor: theme.colors.surface }]}
        >
          <Text variant="titleLarge" style={{ fontWeight: 'bold', marginBottom: 4 }}>
            Registrar conteo real
          </Text>
          <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, marginBottom: 16 }}>
            Guarda el saldo real de caja para el centro de costo aplicado. Si la fecha ya existe, se actualiza.
          </Text>
          <ScrollView style={{ maxHeight: 420 }} showsVerticalScrollIndicator={true}>
            <TextInput
              label="Fecha"
              value={auditDate}
              onChangeText={setAuditDate}
              mode="outlined"
              dense
              placeholder="YYYY-MM-DD"
              style={{ marginBottom: 12 }}
            />
            
            <Text variant="titleSmall" style={{ fontWeight: '600', marginVertical: 8 }}>
              Efectivo en Caja (Billetes / Monedas)
            </Text>
            
            <DenominationCounter
              denominations={auditDenominations}
              onChange={(key, count) => setAuditDenominations((p) => ({ ...p, [key]: count }))}
              total={
                (auditDenominations.bills100k * 100000) +
                (auditDenominations.bills50k * 50000) +
                (auditDenominations.bills20k * 20000) +
                (auditDenominations.bills10k * 10000) +
                (auditDenominations.bills5k * 5000) +
                (auditDenominations.bills2k * 2000) +
                auditDenominations.coins
              }
            />

            <View style={{ marginVertical: 12 }}>
              <CurrencyInput
                value={auditBankTotal}
                onChangeValue={(val) => setAuditBankTotal(val ?? 0)}
                label="Valor en Cuenta Bancaria (CUENTA)"
              />
            </View>

             <View style={{ marginVertical: 12 }}>
              <CurrencyInput
                value={auditCartera}
                onChangeValue={(val) => setAuditCartera(val ?? 0)}
                label="Valor de Cartera (Cuentas por Cobrar)"
              />
            </View>

            <View style={{ marginVertical: 12 }}>
              <CurrencyInput
                value={auditBase}
                onChangeValue={(val) => setAuditBase(val ?? 0)}
                label="Base en Local (Dinero en caja de ventas)"
              />
            </View>

            <Divider style={{ marginVertical: 12 }} />

            <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginBottom: 12 }}>
              <Text variant="bodyMedium" style={{ fontWeight: 'bold' }}>Total General Conteo (HAY):</Text>
              <Text variant="bodyMedium" style={{ fontWeight: 'bold', color: theme.colors.primary }}>
                {formatCOP(
                  (auditDenominations.bills100k * 100000) +
                  (auditDenominations.bills50k * 50000) +
                  (auditDenominations.bills20k * 20000) +
                  (auditDenominations.bills10k * 10000) +
                  (auditDenominations.bills5k * 5000) +
                  (auditDenominations.bills2k * 2000) +
                  auditDenominations.coins +
                  auditBankTotal +
                  auditCartera +
                  auditBase
                )}
              </Text>
            </View>

            <TextInput
              label="Notas"
              value={auditNotes}
              onChangeText={setAuditNotes}
              mode="outlined"
              multiline
              numberOfLines={3}
              style={{ marginTop: 4 }}
            />
          </ScrollView>
          {!!auditError && (
            <Text variant="bodySmall" style={{ color: '#D32F2F', marginTop: 12 }}>
              {auditError}
            </Text>
          )}
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 16 }}>
            <Button
              mode="text"
              disabled={auditSaving}
              onPress={() => {
                setAuditModalVisible(false);
                setAuditError('');
              }}
            >
              Cancelar
            </Button>
            <Button
              mode="contained"
              buttonColor="#E63946"
              textColor="#FFFFFF"
              loading={auditSaving}
              disabled={auditSaving}
              onPress={handleSaveCashAudit}
            >
              Guardar
            </Button>
          </View>
        </Modal>
      </Portal>

      {/* Verify and Approve Closing Modal */}
      <Portal>
        <Modal
          visible={!!approvingClosing}
          onDismiss={() => setApprovingClosing(null)}
          contentContainerStyle={[styles.modal, { backgroundColor: theme.colors.surface }]}
        >
          <Text variant="titleLarge" style={{ fontWeight: 'bold', marginBottom: 4 }}>
            Verificar y Aprobar Cierre
          </Text>
          <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, marginBottom: 16 }}>
            Fecha: {closingDate ? formatDate(closingDate) : ''} | Revisa las denominaciones del cajero y aprueba para ingresar a la Caja General.
          </Text>
          <ScrollView style={{ maxHeight: 420 }} showsVerticalScrollIndicator={true}>
            <DenominationCounter
              denominations={closingDenoms}
              onChange={(key, count) => setClosingDenoms((p) => ({ ...p, [key]: count }))}
              total={
                (closingDenoms.bills100k * 100000) +
                (closingDenoms.bills50k * 50000) +
                (closingDenoms.bills20k * 20000) +
                (closingDenoms.bills10k * 10000) +
                (closingDenoms.bills5k * 5000) +
                (closingDenoms.bills2k * 2000) +
                closingDenoms.coins
              }
            />

            <View style={{ marginVertical: 12 }}>
              <CurrencyInput
                value={closingBankTotal}
                onChangeValue={(val) => setClosingBankTotal(val ?? 0)}
                label="Valor en Cuenta Bancaria (CUENTA)"
              />
            </View>

            <View style={{ marginVertical: 12 }}>
              <CurrencyInput
                value={closingExpenses}
                onChangeValue={(val) => setClosingExpenses(val ?? 0)}
                label="Gastos de Caja (Turno)"
              />
            </View>

            <Divider style={{ marginVertical: 12 }} />

            <Text variant="titleSmall" style={{ fontWeight: 'bold', marginBottom: 8, color: theme.colors.primary }}>
              Resumen de Jornada (Verificación)
            </Text>

            {/* Base */}
            <View style={styles.txRow}>
              <Text variant="bodySmall">Base del día (Apertura)</Text>
              <Text variant="bodySmall" style={{ fontWeight: '600', color: '#E2B13C' }}>
                {formatCOP(closingOpeningBase)}
              </Text>
            </View>

            <Divider style={{ marginVertical: 6 }} />

            {/* Ventas */}
            <View style={styles.txRow}>
              <Text variant="bodySmall" style={{ fontWeight: 'bold' }}>Total Ventas</Text>
              <Text variant="bodySmall" style={{ fontWeight: 'bold' }}>
                {formatCOP(closingExpected)}
              </Text>
            </View>
            <View style={[styles.txRow, { paddingLeft: 12 }]}>
              <Text variant="bodySmall" style={{ color: '#aaa' }}>└ Efectivo Esperado (Ventas)</Text>
              <Text variant="bodySmall" style={{ color: '#F5F0EB' }}>
                {formatCOP(closingExpected - closingBankTotal - closingCreditSales)}
              </Text>
            </View>
            <View style={[styles.txRow, { paddingLeft: 12 }]}>
              <Text variant="bodySmall" style={{ color: '#aaa' }}>└ Transferencias (Bancos)</Text>
              <Text variant="bodySmall" style={{ color: '#388E3C' }}>
                {formatCOP(closingBankTotal)}
              </Text>
            </View>
            <View style={[styles.txRow, { paddingLeft: 12 }]}>
              <Text variant="bodySmall" style={{ color: '#aaa' }}>└ Fiados (Cartera)</Text>
              <Text variant="bodySmall" style={{ color: '#1976D2' }}>
                {formatCOP(closingCreditSales)}
              </Text>
            </View>

            <Divider style={{ marginVertical: 6 }} />

            {/* Egresos */}
            <View style={styles.txRow}>
              <Text variant="bodySmall" style={{ fontWeight: 'bold' }}>Total Egresos (Gastos)</Text>
              <Text variant="bodySmall" style={{ fontWeight: 'bold', color: '#D32F2F' }}>
                -{formatCOP(closingExpenses)}
              </Text>
            </View>

            <Divider style={{ marginVertical: 6 }} />

            {/* Efectivo con y sin base */}
            <View style={styles.txRow}>
              <Text variant="bodySmall">Efectivo esperado (Sin Base)</Text>
              <Text variant="bodySmall" style={{ fontWeight: '600' }}>
                {formatCOP(closingExpected - closingBankTotal - closingCreditSales - closingExpenses)}
              </Text>
            </View>
            <View style={styles.txRow}>
              <Text variant="bodySmall" style={{ fontWeight: 'bold' }}>Efectivo esperado (Con Base)</Text>
              <Text variant="bodySmall" style={{ fontWeight: 'bold', color: theme.colors.primary }}>
                {formatCOP(closingOpeningBase + closingExpected - closingBankTotal - closingCreditSales - closingExpenses)}
              </Text>
            </View>

            <Divider style={{ marginVertical: 6 }} />

            {/* Físico contado vs discrepancia */}
            {(() => {
              const cashCounted = 
                (closingDenoms.bills100k * 100000) +
                (closingDenoms.bills50k * 50000) +
                (closingDenoms.bills20k * 20000) +
                (closingDenoms.bills10k * 10000) +
                (closingDenoms.bills5k * 5000) +
                (closingDenoms.bills2k * 2000) +
                closingDenoms.coins;
              const disc = cashCounted - closingOpeningBase - (closingExpected - closingBankTotal - closingCreditSales - closingExpenses);
              return (
                <>
                  <View style={styles.txRow}>
                    <Text variant="bodySmall">Efectivo Contado (Físico en Caja)</Text>
                    <Text variant="bodySmall" style={{ fontWeight: 'bold', color: '#FFF' }}>
                      {formatCOP(cashCounted)}
                    </Text>
                  </View>
                  <View style={[styles.txRow, { marginTop: 4 }]}>
                    <Text variant="bodyMedium" style={{ fontWeight: 'bold' }}>Discrepancia (Diferencia)</Text>
                    <Text
                      variant="bodyMedium"
                      style={{
                        fontWeight: 'bold',
                        color: Math.abs(disc) < 1000 ? '#388E3C' : '#D32F2F',
                      }}
                    >
                      {formatCOP(disc)}
                    </Text>
                  </View>
                </>
              );
            })()}
          </ScrollView>

          <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 16 }}>
            <Button
              mode="text"
              onPress={() => setApprovingClosing(null)}
            >
              Cancelar
            </Button>
            <Button
              mode="contained"
              buttonColor="#388E3C"
              textColor="#FFFFFF"
              onPress={handleSaveAndApproveClosing}
              loading={approvingLoading}
              disabled={approvingLoading}
            >
              Aprobar Cierre
            </Button>
          </View>
        </Modal>
      </Portal>

      {/* Edit Expense Modal */}
      <Portal>
        <Modal
          visible={editModalVisible}
          onDismiss={() => setEditModalVisible(false)}
          contentContainerStyle={[styles.modal, { backgroundColor: theme.colors.surface }]}
        >
          <Text variant="titleLarge" style={{ fontWeight: 'bold', marginBottom: 4 }}>
            Editar Gasto
          </Text>
          <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, marginBottom: 16 }}>
            {editingExpense?.category}
          </Text>
          <TextInput
            label="Descripcion"
            value={editDescription}
            onChangeText={setEditDescription}
            mode="outlined"
            style={{ marginBottom: 12 }}
          />
          <CurrencyInput
            value={editAmount}
            onChangeValue={setEditAmount}
            label="Monto"
          />
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 16 }}>
            <Button mode="text" onPress={() => setEditModalVisible(false)}>
              Cancelar
            </Button>
            <Button
              mode="contained"
              buttonColor="#E63946"
              textColor="#FFFFFF"
              onPress={handleSaveEdit}
            >
              Guardar
            </Button>
          </View>
        </Modal>
      </Portal>

      {/* Delete Expense Modal */}
      <Portal>
        <Modal
          visible={deleteExpenseModalVisible}
          onDismiss={() => {
            if (!isDeletingExpense) {
              setDeleteExpenseModalVisible(false);
              setDeletingExpense(null);
              setDeleteExpenseError('');
            }
          }}
          contentContainerStyle={[styles.modal, { backgroundColor: theme.colors.surface }]}
        >
          <Text variant="titleLarge" style={{ fontWeight: 'bold', marginBottom: 8 }}>
            Eliminar gasto
          </Text>
          <Text variant="bodyMedium" style={{ marginBottom: 4 }}>
            {deletingExpense?.category}
          </Text>
          <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, marginBottom: 12 }}>
            {deletingExpense?.description || 'Sin descripcion'} · {formatCOP(deletingExpense?.amount ?? 0)}
          </Text>
          <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, marginBottom: 12 }}>
            Esta accion quita el gasto de contabilidad y recalcula el reporte del periodo.
          </Text>
          {!!deleteExpenseError && (
            <Text variant="bodySmall" style={{ color: '#D32F2F', marginBottom: 12 }}>
              {deleteExpenseError}
            </Text>
          )}
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 8 }}>
            <Button
              mode="text"
              disabled={isDeletingExpense}
              onPress={() => {
                setDeleteExpenseModalVisible(false);
                setDeletingExpense(null);
                setDeleteExpenseError('');
              }}
            >
              Cancelar
            </Button>
            <Button
              mode="contained"
              buttonColor="#D32F2F"
              textColor="#FFFFFF"
              loading={isDeletingExpense}
              disabled={isDeletingExpense}
              onPress={handleConfirmDeleteExpense}
            >
              Eliminar
            </Button>
          </View>
        </Modal>
      </Portal>
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  header: {
    marginBottom: 16,
  },
  kpiRow: {
    flexDirection: 'row',
    gap: 12,
    marginBottom: 12,
  },
  kpiSectionTitle: {
    fontWeight: '700',
    marginBottom: 8,
    marginTop: 4,
  },
  kpiHelperText: {
    marginBottom: 12,
    marginTop: -4,
  },
  periodRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginBottom: 12,
  },
  rangeFilter: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    marginBottom: 12,
  },
  rangeInput: {
    minWidth: 145,
    flexGrow: 1,
  },
  rangeButton: {
    alignSelf: 'stretch',
    justifyContent: 'center',
  },
  rangeHint: {
    width: '100%',
    color: '#A9A3A0',
    lineHeight: 17,
  },
  applyRow: {
    gap: 8,
    marginBottom: 12,
    alignItems: 'flex-start',
  },
  navRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 16,
  },
  viewTabs: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 12,
  },
  tabsContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    marginBottom: 4,
  },
  tabChip: {
    marginRight: 8,
  },
  sectionTitle: {
    marginBottom: 12,
  },
  txCard: {
    borderRadius: 8,
    marginBottom: 8,
  },
  txRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  txSubtotalRow: {
    borderTopWidth: 1,
    borderTopColor: '#333',
    marginTop: 6,
    paddingTop: 6,
  },
  txInfoText: {
    color: '#A9A3A0',
    lineHeight: 17,
    marginTop: 2,
    marginBottom: 8,
  },
  auditGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  auditCell: {
    minWidth: 96,
    flexBasis: '30%',
    flexGrow: 1,
  },
  auditValue: {
    fontWeight: '700',
  },
  modal: {
    margin: 16,
    padding: 20,
    borderRadius: 16,
  },
});
