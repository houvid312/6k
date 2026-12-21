import { supabase } from '../../lib/supabase';
import { Sale, SaleItem, SaleItemAddition } from '../../domain/entities';
import {
  ISaleRepository,
  DailySummary,
  DashboardMetrics,
  HistoricalMonthlyPortionRow,
  CpOperationsDashboardData,
} from '../../domain/interfaces/repositories';
import { PaymentMethod } from '../../domain/enums';
import { colombiaDateRangeToUtc } from '../../utils/dates';

interface SaleRow {
  id: string;
  created_at: string;
  store_id: string;
  worker_id: string | null;
  total_portions: number;
  total_amount: number;
  packaging_total: number | null;
  total_cost_cop: number | null;
  gross_margin_cop: number | null;
  cash_amount: number;
  bank_amount: number;
  payment_method: string;
  observations: string | null;
  is_paid: boolean;
  is_dispatched: boolean;
  is_credit: boolean;
  is_bonus?: boolean;
  debtor_name: string | null;
  debtor_type: string | null;
  debtor_worker_id: string | null;
  debtor_customer_id: string | null;
  customer_note: string | null;
  packaging_supply_id: string | null;
  workers?: { name: string } | null;
}

const LEGACY_SIZE_LABELS: Record<string, string> = {
  INDIVIDUAL: 'Individual',
  MEDIANA: 'Mediana',
  FAMILIAR: 'Familiar',
};

interface SaleItemRow {
  id: string;
  sale_id: string;
  product_id: string;
  size: string | null;
  format_id: string | null;
  format_name: string | null;
  quantity: number;
  portions: number;
  unit_price: number;
  subtotal: number;
  recipe_cost_cop: number | null;
  additions_cost_cop: number | null;
  packaging_cost_cop: number | null;
  total_cost_cop: number | null;
  additions_total: number;
  packaging_supply_id: string | null;
  packaging_label: string | null;
  packaging_unit_price: number | null;
  packaging_quantity: number | null;
  packaging_total: number | null;
}

interface SaleItemAdditionRow {
  id: string;
  sale_item_id: string;
  addition_catalog_id: string;
  supply_id: string;
  name: string;
  price: number;
  grams: number;
  quantity: number;
}

function saleItemAdditionRowToEntity(row: SaleItemAdditionRow): SaleItemAddition {
  return {
    additionCatalogId: row.addition_catalog_id,
    supplyId: row.supply_id,
    name: row.name,
    price: row.price,
    grams: row.grams,
    quantity: row.quantity,
  };
}

function saleItemRowToEntity(row: SaleItemRow, additions?: SaleItemAddition[]): SaleItem {
  return {
    id: row.id,
    productId: row.product_id,
    size: row.size ? (row.size as SaleItem['size']) : undefined,
    formatId: row.format_id ?? undefined,
    formatName: row.format_name ?? (row.size ? (LEGACY_SIZE_LABELS[row.size] ?? row.size) : ''),
    quantity: row.quantity,
    portions: row.portions,
    unitPrice: row.unit_price,
    subtotal: row.subtotal,
    recipeCostCop: row.recipe_cost_cop ?? 0,
    additionsCostCop: row.additions_cost_cop ?? 0,
    packagingCostCop: row.packaging_cost_cop ?? 0,
    totalCostCop: row.total_cost_cop ?? 0,
    additions: additions && additions.length > 0 ? additions : undefined,
    additionsTotal: row.additions_total || undefined,
    packagingSupplyId: row.packaging_supply_id ?? undefined,
    packagingLabel: row.packaging_label ?? undefined,
    packagingUnitPrice: row.packaging_unit_price ?? 0,
    packagingQuantity: row.packaging_quantity ?? 0,
    packagingTotal: row.packaging_total ?? 0,
  };
}

function saleRowToEntity(row: SaleRow & { worker?: { name: string } | null }, items: SaleItem[]): Sale {
  return {
    id: row.id,
    timestamp: row.created_at,
    storeId: row.store_id,
    items,
    totalPortions: row.total_portions,
    totalAmount: row.total_amount,
    packagingTotal: row.packaging_total ?? 0,
    totalCostCop: row.total_cost_cop ?? 0,
    grossMarginCop: row.gross_margin_cop ?? (row.total_amount - (row.total_cost_cop ?? 0)),
    cashAmount: row.cash_amount,
    bankAmount: row.bank_amount,
    paymentMethod: row.payment_method as PaymentMethod,
    observations: row.observations ?? undefined,
    isPaid: row.is_paid ?? true,
    isDispatched: row.is_dispatched ?? false,
    isCredit: row.is_credit ?? false,
    isBonus: row.is_bonus ?? false,
    debtorName: row.debtor_name ?? undefined,
    debtorType: row.debtor_type ?? undefined,
    debtorWorkerId: row.debtor_worker_id ?? undefined,
    debtorCustomerId: row.debtor_customer_id ?? undefined,
    customerNote: row.customer_note ?? undefined,
    workerName: row.worker?.name ?? row.workers?.name ?? undefined,
    packagingSupplyId: row.packaging_supply_id ?? undefined,
  };
}

export class SupabaseSaleRepository implements ISaleRepository {
  async getAll(storeId?: string): Promise<Sale[]> {
    let query = supabase.from('sales').select('*, worker:worker_id(name)');
    if (storeId) {
      query = query.eq('store_id', storeId);
    }
    const { data, error } = await query.order('created_at', { ascending: false });
    if (error) throw error;

    return this.hydrateSales(data as SaleRow[]);
  }

  async getById(id: string): Promise<Sale | null> {
    const { data, error } = await supabase
      .from('sales')
      .select('*, worker:worker_id(name)')
      .eq('id', id)
      .single();
    if (error) {
      if (error.code === 'PGRST116') return null;
      throw error;
    }

    const row = data as SaleRow;
    const items = await this.fetchSaleItems(row.id);
    return saleRowToEntity(row, items);
  }

  async getByDateRange(storeId: string, from: string, to: string, limit?: number): Promise<Sale[]> {
    const { fromUtc, toUtc } = colombiaDateRangeToUtc(from, to);

    let query = supabase
      .from('sales')
      .select('*, worker:worker_id(name)')
      .gte('created_at', fromUtc)
      .lte('created_at', toUtc)
      .order('created_at', { ascending: false });

    if (storeId && storeId !== 'consolidado') {
      query = query.eq('store_id', storeId);
    }
    
    if (limit) {
      query = query.limit(limit);
    }

    const { data, error } = await query;
    if (error) throw error;

    return this.hydrateSales(data as SaleRow[]);
  }

  async getUnpaid(storeId: string): Promise<Sale[]> {
    // Get sales that are not fully resolved (unpaid OR not dispatched)
    const { data, error } = await supabase
      .from('sales')
      .select('*, worker:worker_id(name)')
      .eq('store_id', storeId)
      .or('is_paid.eq.false,is_dispatched.eq.false')
      .order('created_at', { ascending: false });
    if (error) throw error;

    const hydrated = await this.hydrateSales(data as SaleRow[]);
    return hydrated.filter((sale) => !(sale.isCredit && sale.isDispatched));
  }

  async markAsPaid(saleId: string): Promise<void> {
    const { data, error, count } = await supabase
      .from('sales')
      .update({ is_paid: true })
      .eq('id', saleId)
      .select('id, is_paid');

    if (error) throw error;

    if (!data || data.length === 0) {
      throw new Error(
        `No se pudo actualizar la venta ${saleId}. Verifica permisos RLS o que el registro exista.`
      );
    }
  }

  async markAsDispatched(saleId: string): Promise<void> {
    const { data, error } = await supabase
      .from('sales')
      .update({ is_dispatched: true })
      .eq('id', saleId)
      .select('id, is_dispatched');

    if (error) throw error;

    if (!data || data.length === 0) {
      throw new Error(
        `No se pudo actualizar la venta ${saleId}. Verifica permisos RLS o que el registro exista.`
      );
    }
  }

  async updatePaymentMethod(saleId: string, paymentMethod: string): Promise<void> {
    const { data: sale, error: fetchError } = await supabase
      .from('sales')
      .select('total_amount, is_credit')
      .eq('id', saleId)
      .single();
    if (fetchError || !sale) throw fetchError || new Error('Venta no encontrada');

    const totalAmount = sale.total_amount;
    const isCredit = sale.is_credit;
    const cashAmount = (paymentMethod === 'EFECTIVO' && !isCredit) ? totalAmount : 0;
    const bankAmount = (paymentMethod === 'TRANSFERENCIA' && !isCredit) ? totalAmount : 0;

    const { error } = await supabase
      .from('sales')
      .update({ 
        payment_method: paymentMethod,
        cash_amount: cashAmount,
        bank_amount: bankAmount
      })
      .eq('id', saleId);
    if (error) throw error;
  }

  async markAsUnpaid(saleId: string): Promise<void> {
    const { data, error } = await supabase
      .from('sales')
      .update({ is_paid: false })
      .eq('id', saleId)
      .select('id');
    if (error) throw error;
    if (!data || data.length === 0) {
      throw new Error(`No se pudo actualizar la venta ${saleId}.`);
    }
  }

  async delete(saleId: string): Promise<void> {
    // sale_items are deleted by CASCADE
    const { error } = await supabase.from('sales').delete().eq('id', saleId);
    if (error) throw error;
  }

  async create(sale: Omit<Sale, 'id'>): Promise<Sale> {
    // Get current worker_id from auth session
    let workerId: string | null = null;
    const { data: { session } } = await supabase.auth.getSession();
    if (session) {
      const { data: worker } = await supabase
        .from('workers')
        .select('id')
        .eq('auth_user_id', session.user.id)
        .single();
      if (worker) workerId = worker.id;
    }

    const { data, error } = await supabase
      .from('sales')
      .insert({
        store_id: sale.storeId,
        created_at: sale.timestamp ?? undefined,
        worker_id: workerId,
        payment_method: sale.paymentMethod,
        total_portions: sale.totalPortions,
        total_amount: sale.totalAmount,
        packaging_total: sale.packagingTotal ?? 0,
        total_cost_cop: sale.totalCostCop ?? 0,
        gross_margin_cop: sale.grossMarginCop ?? sale.totalAmount - (sale.totalCostCop ?? 0),
        cash_amount: sale.cashAmount,
        bank_amount: sale.bankAmount,
        observations: sale.observations ?? null,
        is_paid: sale.isPaid ?? true,
        is_dispatched: sale.isDispatched ?? false,
        is_credit: sale.isCredit ?? false,
          is_bonus: sale.isBonus ?? false,
        debtor_name: sale.debtorName ?? null,
        debtor_type: sale.debtorType ?? null,
        debtor_worker_id: sale.debtorWorkerId ?? null,
        debtor_customer_id: sale.debtorCustomerId ?? null,
        customer_note: sale.customerNote ?? null,
        packaging_supply_id: sale.packagingSupplyId ?? null,
      })
      .select()
      .single();
    if (error) throw error;

    const saleRow = data as SaleRow;

    const itemRows = sale.items.map((item) => ({
      sale_id: saleRow.id,
      product_id: item.productId,
      size: item.size ?? null,
      format_id: item.formatId ?? null,
      format_name: item.formatName ?? null,
      quantity: item.quantity,
      portions: item.portions,
      unit_price: item.unitPrice,
      subtotal: item.subtotal,
      recipe_cost_cop: item.recipeCostCop ?? 0,
      additions_cost_cop: item.additionsCostCop ?? 0,
      packaging_cost_cop: item.packagingCostCop ?? 0,
      total_cost_cop: item.totalCostCop ?? 0,
      additions_total: item.additionsTotal ?? 0,
      packaging_supply_id: item.packagingSupplyId ?? null,
      packaging_label: item.packagingLabel ?? null,
      packaging_unit_price: item.packagingUnitPrice ?? 0,
      packaging_quantity: item.packagingQuantity ?? 0,
      packaging_total: item.packagingTotal ?? 0,
    }));

    const { data: insertedItems, error: itemsError } = await supabase
      .from('sale_items')
      .insert(itemRows)
      .select('id');
    if (itemsError) throw itemsError;

    // Insertar adiciones por cada sale_item
    if (insertedItems) {
      for (let i = 0; i < insertedItems.length; i++) {
        const additions = sale.items[i].additions ?? [];
        if (additions.length > 0) {
          const additionRows = additions.map((a) => ({
            sale_item_id: insertedItems[i].id,
            addition_catalog_id: a.additionCatalogId,
            supply_id: a.supplyId,
            name: a.name,
            price: a.price,
            grams: a.grams,
            quantity: a.quantity,
          }));
          const { error: addError } = await supabase.from('sale_item_additions').insert(additionRows);
          if (addError) {
            console.error('Error insertando adiciones:', addError);
          }
        }
      }
    }

    // Descontar inventario ahora que los sale_items y adiciones ya existen
    const { error: deductError } = await supabase.rpc('deduct_inventory_for_sale', {
      p_sale_id: saleRow.id,
    });
    if (deductError) {
      console.error('Error descontando inventario:', deductError);
      // No lanzar error para no bloquear la venta si falla el descuento
    }

    return this.getById(saleRow.id) as Promise<Sale>;
  }

  async update(sale: Sale): Promise<Sale> {
    const itemPayload = sale.items.map((item) => ({
      product_id: item.productId,
      size: item.size ?? null,
      format_id: item.formatId ?? null,
      format_name: item.formatName ?? null,
      quantity: item.quantity,
      portions: item.portions,
      unit_price: item.unitPrice,
      subtotal: item.subtotal,
      recipe_cost_cop: item.recipeCostCop ?? 0,
      additions_cost_cop: item.additionsCostCop ?? 0,
      packaging_cost_cop: item.packagingCostCop ?? 0,
      total_cost_cop: item.totalCostCop ?? 0,
      additions_total: item.additionsTotal ?? 0,
      packaging_supply_id: item.packagingSupplyId ?? null,
      packaging_label: item.packagingLabel ?? null,
      packaging_unit_price: item.packagingUnitPrice ?? 0,
      packaging_quantity: item.packagingQuantity ?? 0,
      packaging_total: item.packagingTotal ?? 0,
      additions: (item.additions ?? []).map((addition) => ({
        addition_catalog_id: addition.additionCatalogId,
        supply_id: addition.supplyId,
        name: addition.name,
        price: addition.price,
        grams: addition.grams,
        quantity: addition.quantity,
      })),
    }));

    const { error } = await supabase.rpc('replace_pending_sale_order', {
      p_sale_id: sale.id,
      p_payment_method: sale.paymentMethod,
      p_total_portions: sale.totalPortions,
      p_total_amount: sale.totalAmount,
      p_packaging_total: sale.packagingTotal ?? 0,
      p_cash_amount: sale.cashAmount,
      p_bank_amount: sale.bankAmount,
      p_observations: sale.observations ?? '',
      p_is_paid: sale.isPaid,
      p_customer_note: sale.customerNote ?? '',
      p_packaging_supply_id: sale.packagingSupplyId ?? null,
      p_total_cost_cop: sale.totalCostCop ?? 0,
      p_gross_margin_cop: sale.grossMarginCop ?? sale.totalAmount - (sale.totalCostCop ?? 0),
      p_items: itemPayload,
      p_is_credit: sale.isCredit ?? false,
      p_debtor_name: sale.debtorName ?? null,
      p_debtor_type: sale.debtorType ?? null,
      p_debtor_worker_id: sale.debtorWorkerId ?? null,
      p_debtor_customer_id: sale.debtorCustomerId ?? null,
        p_is_bonus: sale.isBonus ?? false,
    });

    if (error) throw error;

    await supabase.from('sales').update({ 
        is_bonus: sale.isBonus ?? false,
        ...(sale.timestamp ? { created_at: sale.timestamp } : {})
      }).eq('id', sale.id);

    const updated = await this.getById(sale.id);
    if (!updated) {
      throw new Error(`No se pudo cargar la venta actualizada ${sale.id}.`);
    }
    return updated;
  }

  async getDailySummary(storeId: string, date: string): Promise<DailySummary> {
    const dates = colombiaDateRangeToUtc(date, date);
    const { data, error } = await supabase
      .from('sales')
      .select('total_portions, total_amount, payment_method, is_credit')
      .eq('store_id', storeId)
      .gte('created_at', dates.fromUtc)
      .lte('created_at', dates.toUtc);

    if (error) throw error;

    let totalPortions = 0;
    let totalAmount = 0;
    let totalCashAmount = 0;
    let totalBankAmount = 0;
    let totalCreditAmount = 0;

    for (const row of data || []) {
      totalPortions += row.total_portions || 0;
      totalAmount += row.total_amount || 0;
      
      if (row.is_credit) {
        totalCreditAmount += row.total_amount || 0;
      } else if (row.payment_method === PaymentMethod.EFECTIVO) {
        totalCashAmount += row.total_amount || 0;
      } else if (row.payment_method === PaymentMethod.TRANSFERENCIA) {
        totalBankAmount += row.total_amount || 0;
      }
    }

    return {
      totalPortions,
      totalAmount,
      totalCashAmount,
      totalBankAmount,
      totalCreditAmount,
      salesCount: data?.length || 0,
    };
  }

  async getDashboardMetrics(storeId: string, startDate: string, endDate: string): Promise<DashboardMetrics> {
    const { data, error } = await supabase.rpc('get_dashboard_metrics', {
      p_store_id: storeId,
      p_start_date: startDate,
      p_end_date: endDate,
    });
    if (error) throw error;
    return data as DashboardMetrics;
  }

  async getAccountingPnL(storeId: string, startDate: string, endDate: string) {
    const { data, error } = await supabase.rpc('get_accounting_pnl', {
      p_store_id: storeId,
      p_start_date: startDate,
      p_end_date: endDate,
    });
    if (error) throw error;
    return data;
  }

  async getDailyLedgerSales(storeId: string, startDate: string, endDate: string) {
    const { data, error } = await supabase.rpc('get_daily_sales_ledger', {
      p_store_id: storeId,
      p_start_date: startDate,
      p_end_date: endDate,
    });
    if (error) throw error;
    return data;
  }

  async getHistoricalMonthlyPortions(startMonth?: string, endMonth?: string): Promise<HistoricalMonthlyPortionRow[]> {
    const { data, error } = await supabase.rpc('get_historical_monthly_portions', {
      p_start_month: startMonth ?? null,
      p_end_month: endMonth ?? null,
    });
    if (error) throw error;
    return (data ?? []) as HistoricalMonthlyPortionRow[];
  }

  async getCpOperationsDashboard(
    cpStoreId: string,
    startDate: string,
    endDate: string,
  ): Promise<CpOperationsDashboardData> {
    const { data, error } = await supabase.rpc('get_cp_operations_dashboard', {
      p_cp_store_id: cpStoreId,
      p_start_date: startDate,
      p_end_date: endDate,
    });
    if (error) throw error;
    return data as CpOperationsDashboardData;
  }

  private async fetchSaleItems(saleId: string): Promise<SaleItem[]> {
    const { data, error } = await supabase
      .from('sale_items')
      .select('*')
      .eq('sale_id', saleId);
    if (error) throw error;

    const itemIds = (data as SaleItemRow[]).map((r) => r.id);
    const additionsByItem = await this.fetchAdditionsForItems(itemIds);

    return (data as SaleItemRow[]).map((row) =>
      saleItemRowToEntity(row, additionsByItem.get(row.id)),
    );
  }

  private chunkArray<T>(array: T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let i = 0; i < array.length; i += size) {
      chunks.push(array.slice(i, i + size));
    }
    return chunks;
  }

  private async fetchAdditionsForItems(itemIds: string[]): Promise<Map<string, SaleItemAddition[]>> {
    const result = new Map<string, SaleItemAddition[]>();
    if (itemIds.length === 0) return result;

    const itemIdChunks = this.chunkArray(itemIds, 40);
    const chunkResults = await Promise.all(
      itemIdChunks.map(async (chunk) => {
        const { data, error } = await supabase
          .from('sale_item_additions')
          .select('*')
          .in('sale_item_id', chunk);
        if (error) return [];
        return (data as SaleItemAdditionRow[]) ?? [];
      })
    );

    const allData = chunkResults.flat();
    for (const row of allData) {
      const additions = result.get(row.sale_item_id) ?? [];
      additions.push(saleItemAdditionRowToEntity(row));
      result.set(row.sale_item_id, additions);
    }
    return result;
  }

  private async hydrateSales(rows: SaleRow[]): Promise<Sale[]> {
    if (rows.length === 0) return [];

    const saleIds = rows.map((r) => r.id);
    const saleIdChunks = this.chunkArray(saleIds, 40);

    const chunkResults = await Promise.all(
      saleIdChunks.map(async (chunk) => {
        const { data, error } = await supabase
          .from('sale_items')
          .select('*')
          .in('sale_id', chunk);
        if (error) throw error;
        return (data as SaleItemRow[]) ?? [];
      })
    );

    const itemData = chunkResults.flat();
    const allItemIds = itemData.map((r) => r.id);
    const additionsByItem = await this.fetchAdditionsForItems(allItemIds);

    const itemsBySale = new Map<string, SaleItem[]>();
    for (const row of itemData) {
      const items = itemsBySale.get(row.sale_id) ?? [];
      items.push(saleItemRowToEntity(row, additionsByItem.get(row.id)));
      itemsBySale.set(row.sale_id, items);
    }

    return rows.map((r) => saleRowToEntity(r, itemsBySale.get(r.id) ?? []));
  }
}
