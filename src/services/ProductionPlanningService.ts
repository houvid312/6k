import {
  PlanDemandSource,
  WeeklyProductionPlan,
  WeeklyProductionPlanItem,
  WeeklyPlanCalculationResult,
  PlannedRecipeRequirement,
  RawPurchaseRequirement,
  ProductionRecipe,
  Supply,
} from '../domain/entities';
import {
  IWeeklyProductionPlanRepository,
  IProductionRecipeRepository,
  IDemandEstimateRepository,
  IRecipeRepository,
  IInventoryRepository,
  ISupplyRepository,
  IStoreRepository,
  IStockMinimumRepository,
  IProductRepository,
  IProductStoreAssignmentRepository,
  ITransferRepository,
} from '../domain/interfaces/repositories';
import { InventoryLevel } from '../domain/enums';
import { todayColombia, toISODateTZ } from '../utils/dates';

const DAY_NAMES: Record<number, string> = {
  1: 'Lunes',
  2: 'Martes',
  3: 'Miércoles',
  4: 'Jueves',
  5: 'Viernes',
  6: 'Sábado',
  0: 'Domingo',
  7: 'Domingo',
};

function shiftDateDays(dateStr: string, deltaDays: number): string {
  const parts = dateStr.split('-');
  const d = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
  d.setDate(d.getDate() + deltaDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getMondayOfDate(dateStr: string): string {
  const parts = dateStr.split('-');
  const d = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
  const day = d.getDay();
  const diff = d.getDate() - day + (day === 0 ? -6 : 1);
  d.setDate(diff);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

interface SupplyTransferStats {
  grams4w: number;
  grams8w: number;
  avgWeeklyBags4w: number;
  avgWeeklyBags8w: number;
  peakWeeklyBags: number;
}

export class ProductionPlanningService {
  constructor(
    private weeklyPlanRepo: IWeeklyProductionPlanRepository,
    private productionRecipeRepo: IProductionRecipeRepository,
    private demandRepo: IDemandEstimateRepository,
    private recipeRepo: IRecipeRepository,
    private inventoryRepo: IInventoryRepository,
    private supplyRepo: ISupplyRepository,
    private storeRepo: IStoreRepository,
    private stockMinimumRepo: IStockMinimumRepository,
    private productRepo: IProductRepository,
    private productStoreAssignmentRepo: IProductStoreAssignmentRepository,
    private transferRepo?: ITransferRepository,
  ) {}

  private computeRecipeBatchMetrics(
    demandedGrams: number,
    currentStock: number,
    minGrams: number,
    outputGrams: number,
    outputBags: number,
    prepTime: number,
  ) {
    // Clamp negative DB stock to 0 so unlogged past production never inflates next week's batches
    const effectiveStock = Math.max(0, currentStock);
    const totalNeeded = demandedGrams + minGrams;
    const targetNetGrams = Math.max(0, totalNeeded - effectiveStock);

    let batches = 0;
    let bags = 0;
    if (targetNetGrams > 0) {
      batches = Math.ceil((targetNetGrams / outputGrams) * 10) / 10;
      if (batches < 1) batches = 1;
      bags = Math.ceil(batches * outputBags);
    }
    const estMins = Math.round(batches * prepTime);

    return {
      totalNeeded: Math.round(totalNeeded),
      targetNetGrams: Math.round(targetNetGrams),
      batches,
      bags,
      estMins,
    };
  }

  private async buildTransferStatsMap(
    cpStoreId: string,
    activeSuppliesMap: Map<string, Supply>,
  ): Promise<Map<string, SupplyTransferStats>> {
    const statsMap = new Map<string, SupplyTransferStats>();
    if (!this.transferRepo) return statsMap;

    const todayStr = todayColombia();
    const from56Date = shiftDateDays(todayStr, -55);
    const from28Date = shiftDateDays(todayStr, -27);
    const transfers = await this.transferRepo.getReceivedByOrigin(cpStoreId, from56Date, todayStr);

    const accMap = new Map<
      string,
      { grams4w: number; grams8w: number; bags4w: number; bags8w: number; weeklyBags: Map<string, number> }
    >();

    for (const tr of transfers) {
      const rawDate = tr.receivedAt || tr.createdAt || tr.orderDate;
      if (!rawDate) continue;
      const dt = new Date(rawDate.includes('T') ? rawDate : `${rawDate}T12:00:00-05:00`);
      const colDate = Number.isNaN(dt.getTime()) ? rawDate.slice(0, 10) : toISODateTZ(dt);
      const weekKey = getMondayOfDate(colDate);
      const isLast4w = colDate >= from28Date;

      for (const item of tr.items) {
        const bags = item.bagsToSend || 0;
        if (bags <= 0) continue;
        const gpb = item.gramsPerBagSnapshot || activeSuppliesMap.get(item.supplyId)?.gramsPerBag || 500;
        const grams = bags * gpb;

        let entry = accMap.get(item.supplyId);
        if (!entry) {
          entry = { grams4w: 0, grams8w: 0, bags4w: 0, bags8w: 0, weeklyBags: new Map() };
          accMap.set(item.supplyId, entry);
        }

        entry.grams8w += grams;
        entry.bags8w += bags;
        entry.weeklyBags.set(weekKey, (entry.weeklyBags.get(weekKey) ?? 0) + bags);

        if (isLast4w) {
          entry.grams4w += grams;
          entry.bags4w += bags;
        }
      }
    }

    for (const [supplyId, acc] of accMap.entries()) {
      const peakWeeklyBags = acc.weeklyBags.size > 0 ? Math.max(...acc.weeklyBags.values()) : 0;
      statsMap.set(supplyId, {
        grams4w: acc.grams4w,
        grams8w: acc.grams8w,
        avgWeeklyBags4w: Math.round((acc.bags4w / 4) * 10) / 10,
        avgWeeklyBags8w: Math.round((acc.bags8w / 8) * 10) / 10,
        peakWeeklyBags: Math.round(peakWeeklyBags * 10) / 10,
      });
    }

    return statsMap;
  }

  /**
   * Calcula el Plan Maestro de Producción y Compras Semanal según la fuente elegida
   * (consumo real por traslados de las últimas 4 u 8 semanas, o demanda teórica estimada),
   * descontando stock positivo de planta y distribuyendo cronograma.
   */
  async calculateWeeklyPlan(
    weekStartDate: string,
    options?: { source?: PlanDemandSource; growthBufferPct?: number },
  ): Promise<WeeklyPlanCalculationResult> {
    const requestedSource: PlanDemandSource = options?.source ?? 'real_4w';
    const effectiveSource: PlanDemandSource =
      requestedSource !== 'estimated' && !this.transferRepo ? 'estimated' : requestedSource;
    const growthBufferPct = options?.growthBufferPct ?? 0;
    const growthFactor = 1 + growthBufferPct / 100;
    const allStores = await this.storeRepo.getAll();
    const cpStore = allStores.find((s) => s.isProductionCenter);
    const localStores = allStores.filter((s) => !s.isProductionCenter);

    if (!cpStore) {
      throw new Error('No se encontró una sede configurada como Centro de Producción.');
    }

    const [
      productionRecipes,
      allSupplies,
      allProducts,
      cpProcessedStock,
      cpRawStock,
      cpMinimums,
      transferStatsMap,
    ] = await Promise.all([
      this.productionRecipeRepo.getActive(),
      this.supplyRepo.getAll(true),
      this.productRepo.getAll(),
      this.inventoryRepo.getByStore(cpStore.id, InventoryLevel.PROCESSED),
      this.inventoryRepo.getByStore(cpStore.id, InventoryLevel.RAW),
      this.stockMinimumRepo.getByStoreAndLevel(cpStore.id, InventoryLevel.PROCESSED),
      Promise.resolve([] as Supply[]), // placeholder for parallel tuple clarity below
    ]).then(async ([recipes, supplies, products, procStock, rawStock, mins]) => {
      const supMap = new Map<string, Supply>(
        supplies.filter((s) => s.isActive !== false).map((s) => [s.id, s]),
      );
      const tStats = await this.buildTransferStatsMap(cpStore.id, supMap);
      return [recipes, supplies, products, procStock, rawStock, mins, tStats] as const;
    });

    const activeSuppliesMap = new Map<string, Supply>(
      allSupplies.filter((s) => s.isActive !== false).map((s) => [s.id, s])
    );
    const globallyActiveProductIds = new Set(allProducts.filter((p) => p.isActive).map((p) => p.id));
    const productMap = new Map(allProducts.map((p) => [p.id, p]));

    const cpProcessedStockMap = new Map<string, number>(
      cpProcessedStock.map((item) => [item.supplyId, item.quantityGrams])
    );
    const cpRawStockMap = new Map<string, number>(
      cpRawStock.map((item) => [item.supplyId, item.quantityGrams])
    );
    const cpMinMap = new Map<string, number>(
      cpMinimums.map((m) => [m.supplyId, m.minimumGrams])
    );

    // 1. Calcular demanda semanal agregada de insumos procesados
    // Map: supplyId -> gramos totales requeridos para la semana
    const weeklyProcessedDemandMap = new Map<string, number>();
    let totalDemandedPortions = 0;
    let totalWeeklyAvgUnits = 0;

    if (effectiveSource === 'estimated') {
      for (const store of localStores) {
        const assignedProductIds = new Set(
          await this.productStoreAssignmentRepo.getProductIdsByStore(store.id)
        );

        for (let day = 0; day <= 6; day++) {
          const estimates = await this.demandRepo.getByStoreAndDay(store.id, day);

          for (const est of estimates) {
            if (!globallyActiveProductIds.has(est.productId) || !assignedProductIds.has(est.productId)) {
              continue;
            }
            if (est.estimatedPortions <= 0) continue;

            const portions = est.estimatedPortions * growthFactor;
            totalDemandedPortions += portions;

            // Si es pizza, sumar requerimiento de masa procesada (75g por porcion de familiar, 150g si es diamante)
            const product = productMap.get(est.productId);
            if (product && product.category === 'PIZZA') {
              const isDiamante = product.name.toLowerCase().includes('diamante');
              const masaSupplyId = isDiamante
                ? '00000000-0000-0000-0002-000000000203' // Masa Diamante
                : '00000000-0000-0000-0002-000000000201'; // Masa Familiar (75g por porcion)
              const masaGrams = (isDiamante ? 150 : 75) * portions;
              weeklyProcessedDemandMap.set(
                masaSupplyId,
                (weeklyProcessedDemandMap.get(masaSupplyId) ?? 0) + masaGrams
              );
            }

            const salesRecipe = await this.recipeRepo.getByProductId(est.productId);
            if (!salesRecipe) continue;

            for (const ingredient of salesRecipe.ingredients) {
              const grams = ingredient.gramsPerPortion * portions;
              weeklyProcessedDemandMap.set(
                ingredient.supplyId,
                (weeklyProcessedDemandMap.get(ingredient.supplyId) ?? 0) + grams
              );
            }
          }
        }
      }
      totalDemandedPortions = Math.round(totalDemandedPortions);
    } else {
      const weeksInWindow = effectiveSource === 'real_4w' ? 4 : 8;
      for (const [supplyId, stats] of transferStatsMap.entries()) {
        const windowGrams = effectiveSource === 'real_4w' ? stats.grams4w : stats.grams8w;
        const avgGrams = (windowGrams / weeksInWindow) * growthFactor;
        const avgUnits = effectiveSource === 'real_4w' ? stats.avgWeeklyBags4w : stats.avgWeeklyBags8w;
        weeklyProcessedDemandMap.set(supplyId, avgGrams);
        totalWeeklyAvgUnits += avgUnits * growthFactor;
      }
      totalWeeklyAvgUnits = Math.round(totalWeeklyAvgUnits * 10) / 10;
    }

    // 2. Calcular lotes necesarios por receta de producción (MPS)
    const plannedRecipes: PlannedRecipeRequirement[] = [];
    const plannedBatchesPerRecipe = new Map<string, number>();

    for (const pr of productionRecipes) {
      const supply = activeSuppliesMap.get(pr.supplyId);
      const supplyName = supply?.name || pr.name;
      const demandedGrams = weeklyProcessedDemandMap.get(pr.supplyId) ?? 0;
      const minGrams = cpMinMap.get(pr.supplyId) ?? 0;
      const currentStock = cpProcessedStockMap.get(pr.supplyId) ?? 0;

      const outputGrams = pr.outputGrams > 0 ? pr.outputGrams : 1000;
      const outputBags = pr.outputBags > 0 ? pr.outputBags : 1;
      const prepTime = pr.prepTimeMinutes && pr.prepTimeMinutes > 0 ? pr.prepTimeMinutes : 30;
      const shelfLife = pr.shelfLifeDays && pr.shelfLifeDays > 0 ? pr.shelfLifeDays : 3;

      const batchMetrics = this.computeRecipeBatchMetrics(
        demandedGrams,
        currentStock,
        minGrams,
        outputGrams,
        outputBags,
        prepTime,
      );

      plannedBatchesPerRecipe.set(pr.id, batchMetrics.batches);

      // Sugerencia inteligente de días de producción basada en perecibilidad
      let suggestedDays: number[] = [1, 4]; // Default: Lunes y Jueves
      if (shelfLife >= 5) {
        suggestedDays = [1, 2]; // Lunes o Martes
      } else if (shelfLife >= 3) {
        suggestedDays = [2, 4]; // Martes y Jueves
      } else {
        suggestedDays = [3, 5]; // Miércoles y Viernes
      }

      const tStats = transferStatsMap.get(pr.supplyId);

      plannedRecipes.push({
        recipeId: pr.id,
        recipeName: pr.name,
        supplyId: pr.supplyId,
        supplyName,
        outputGrams,
        outputBags,
        prepTimeMinutes: prepTime,
        shelfLifeDays: shelfLife,
        weeklyDemandedGrams: Math.round(demandedGrams),
        totalNeededGrams: batchMetrics.totalNeeded,
        currentStockGrams: Math.round(currentStock),
        targetNetGrams: batchMetrics.targetNetGrams,
        calculatedBatches: batchMetrics.batches,
        calculatedBags: batchMetrics.bags,
        totalEstMinutes: batchMetrics.estMins,
        suggestedDays,
        avgWeeklyBags4w: tStats?.avgWeeklyBags4w,
        avgWeeklyBags8w: tStats?.avgWeeklyBags8w,
        peakWeeklyBags: tStats?.peakWeeklyBags,
      });
    }

    // 2b. Propagar demanda 1 nivel hacia recetas intermedias (ej. Masa 40 Libras <- Estirados)
    if (effectiveSource !== 'estimated') {
      const derivedProcessedDemand = new Map<string, number>();
      for (const pr of productionRecipes) {
        const childBatches = plannedBatchesPerRecipe.get(pr.id) ?? 0;
        if (childBatches <= 0) continue;
        for (const input of pr.inputs) {
          const inputSupply = activeSuppliesMap.get(input.supplyId);
          if (inputSupply && inputSupply.category === 'PROCESSED') {
            derivedProcessedDemand.set(
              input.supplyId,
              (derivedProcessedDemand.get(input.supplyId) ?? 0) + childBatches * input.gramsRequired,
            );
          }
        }
      }

      for (const req of plannedRecipes) {
        if (req.weeklyDemandedGrams > 0) continue;
        const derivedGrams = derivedProcessedDemand.get(req.supplyId) ?? 0;
        if (derivedGrams <= 0) continue;

        const minGrams = cpMinMap.get(req.supplyId) ?? 0;
        const currentStock = cpProcessedStockMap.get(req.supplyId) ?? 0;
        const batchMetrics = this.computeRecipeBatchMetrics(
          derivedGrams,
          currentStock,
          minGrams,
          req.outputGrams,
          req.outputBags,
          req.prepTimeMinutes,
        );

        req.weeklyDemandedGrams = Math.round(derivedGrams);
        req.totalNeededGrams = batchMetrics.totalNeeded;
        req.targetNetGrams = batchMetrics.targetNetGrams;
        req.calculatedBatches = batchMetrics.batches;
        req.calculatedBags = batchMetrics.bags;
        req.totalEstMinutes = batchMetrics.estMins;
        plannedBatchesPerRecipe.set(req.recipeId, batchMetrics.batches);
      }
    }

    const totalEstimatedMinutes = plannedRecipes.reduce((sum, r) => sum + r.totalEstMinutes, 0);

    // 3. Calcular Requerimientos de Compra de Materia Prima (RAW MRP con distribución por días)
    const requiredRawGramsMap = new Map<string, number>();
    const rawDailyRequirementsMap = new Map<string, Map<number, number>>();

    for (const pr of productionRecipes) {
      const batches = plannedBatchesPerRecipe.get(pr.id) ?? 0;
      if (batches <= 0) continue;

      const recipeReq = plannedRecipes.find((r) => r.recipeId === pr.id);
      const days = recipeReq?.suggestedDays && recipeReq.suggestedDays.length > 0
        ? recipeReq.suggestedDays
        : [1];
      const batchesPerDay = batches / days.length;

      for (const input of pr.inputs) {
        const inputSupply = activeSuppliesMap.get(input.supplyId);
        // Omitir insumos que son fabricados internamente (PROCESSED) ya que sus materias primas ya se calculan con su propia receta
        if (inputSupply && inputSupply.category === 'PROCESSED') continue;

        const rawGrams = input.gramsRequired * batches;
        requiredRawGramsMap.set(
          input.supplyId,
          (requiredRawGramsMap.get(input.supplyId) ?? 0) + rawGrams
        );

        if (!rawDailyRequirementsMap.has(input.supplyId)) {
          rawDailyRequirementsMap.set(input.supplyId, new Map<number, number>());
        }
        const dailyMap = rawDailyRequirementsMap.get(input.supplyId)!;

        for (const d of days) {
          const gramsOnDay = input.gramsRequired * batchesPerDay;
          dailyMap.set(d, (dailyMap.get(d) ?? 0) + gramsOnDay);
        }
      }
    }

    const rawPurchases: RawPurchaseRequirement[] = [];

    for (const [rawSupplyId, requiredGrams] of requiredRawGramsMap.entries()) {
      const supply = activeSuppliesMap.get(rawSupplyId);
      if (!supply) continue;

      const currentRawStock = cpRawStockMap.get(rawSupplyId) ?? 0;
      const toPurchaseGrams = Math.max(0, requiredGrams - currentRawStock);
      const gpb = supply.gramsPerBag > 0 ? supply.gramsPerBag : 1000;
      const toPurchaseUnits = toPurchaseGrams > 0 ? Math.ceil(toPurchaseGrams / gpb) : 0;
      const unitCostCop = supply.productionCostCop > 0
        ? supply.productionCostCop
        : (supply.commercialPriceCop > 0 ? supply.commercialPriceCop : (supply.salePriceCop || 0));
      const estimatedCostCop = toPurchaseUnits * unitCostCop;

      const dailyMap = rawDailyRequirementsMap.get(rawSupplyId);
      const dailyReqs: Record<number, number> = {};
      const dailyUnits: Record<number, number> = {};
      const dailyGrams: Record<number, number> = {};
      const dailyCosts: Record<number, number> = {};
      const reqDays: number[] = [];

      if (dailyMap) {
        for (const [d, g] of dailyMap.entries()) {
          if (g > 0) {
            dailyReqs[d] = Math.round(g);
            reqDays.push(d);
          }
        }
      }
      reqDays.sort((a, b) => (a === 0 ? 7 : a) - (b === 0 ? 7 : b));

      // Simulación de flujo de inventario cronológico (Time-Phased MRP)
      // Se consume el inventario existente en planta antes de comprar en cada jornada
      let runningStock = currentRawStock;

      for (const d of reqDays) {
        const grossGrams = dailyReqs[d] || 0;
        const netShortage = Math.max(0, grossGrams - runningStock);
        const unitsToBuy = netShortage > 0 ? Math.ceil(netShortage / gpb) : 0;
        const gramsBought = unitsToBuy * gpb;
        runningStock = Math.max(0, runningStock + gramsBought - grossGrams);

        dailyUnits[d] = unitsToBuy;
        dailyGrams[d] = Math.round(netShortage);
        dailyCosts[d] = unitsToBuy * unitCostCop;
      }

      rawPurchases.push({
        supplyId: rawSupplyId,
        supplyName: supply.name,
        unit: supply.unit || 'g',
        requiredGrams: Math.round(requiredGrams),
        currentRawStockGrams: Math.round(currentRawStock),
        toPurchaseGrams: Math.round(toPurchaseGrams),
        toPurchaseUnits,
        presentationGrams: gpb,
        unitCostCop,
        estimatedCostCop,
        requiredDays: reqDays,
        dailyRequirements: dailyReqs,
        dailyUnitsToPurchase: dailyUnits,
        dailyGramsToPurchase: dailyGrams,
        dailyCostCop: dailyCosts,
      });
    }

    // Ordenar compras por mayor necesidad
    rawPurchases.sort((a, b) => b.toPurchaseGrams - a.toPurchaseGrams);

    // 4. Generar Resumen por Día de la Semana (Cronograma estimado)
    const dayMinutesMap = new Map<number, { minutes: number; count: number }>();
    for (let day = 0; day <= 6; day++) {
      dayMinutesMap.set(day, { minutes: 0, count: 0 });
    }

    for (const item of plannedRecipes) {
      if (item.calculatedBatches <= 0) continue;
      // Dividir los lotes entre sus días sugeridos
      const days = item.suggestedDays.length > 0 ? item.suggestedDays : [1];
      const minsPerDay = Math.round(item.totalEstMinutes / days.length);

      for (const d of days) {
        const current = dayMinutesMap.get(d) || { minutes: 0, count: 0 };
        current.minutes += minsPerDay;
        current.count += 1;
        dayMinutesMap.set(d, current);
      }
    }

    // Ordenar resumen de Lunes (1) a Domingo (0)
    const orderedDays = [1, 2, 3, 4, 5, 6, 0];
    const daySummaries = orderedDays.map((d) => {
      const data = dayMinutesMap.get(d) || { minutes: 0, count: 0 };
      return {
        dayOfWeek: d,
        dayName: DAY_NAMES[d] || 'Día',
        totalMinutes: data.minutes,
        totalHours: Math.round((data.minutes / 60) * 10) / 10,
        itemsCount: data.count,
      };
    });

    return {
      weekStartDate,
      demandSource: effectiveSource,
      growthBufferPct,
      totalDemandedPortions,
      totalWeeklyAvgUnits,
      totalEstimatedMinutes,
      totalEstimatedHours: Math.round((totalEstimatedMinutes / 60) * 10) / 10,
      plannedRecipes,
      rawPurchases,
      daySummaries,
    };
  }

  /**
   * Recalcula requerimientos de compras RAW, minutos totales y resumen por días
   * cuando el usuario modifica manualmente los lotes o días de producción de las recetas.
   */
  async recalculateFromCustomPlan(
    plannedRecipes: PlannedRecipeRequirement[],
    weekStartDate: string,
    totalDemandedPortions = 0,
    meta?: { demandSource?: PlanDemandSource; growthBufferPct?: number; totalWeeklyAvgUnits?: number },
  ): Promise<WeeklyPlanCalculationResult> {
    const allStores = await this.storeRepo.getAll();
    const cpStore = allStores.find((s) => s.isProductionCenter);
    if (!cpStore) throw new Error('No se encontró Centro de Producción.');

    const [productionRecipes, allSupplies, cpRawStock] = await Promise.all([
      this.productionRecipeRepo.getActive(),
      this.supplyRepo.getAll(true),
      this.inventoryRepo.getByStore(cpStore.id, InventoryLevel.RAW),
    ]);

    const activeSuppliesMap = new Map<string, Supply>(
      allSupplies.filter((s) => s.isActive !== false).map((s) => [s.id, s])
    );
    const cpRawStockMap = new Map<string, number>(
      cpRawStock.map((item) => [item.supplyId, item.quantityGrams])
    );
    const prodRecipeMap = new Map<string, ProductionRecipe>(
      productionRecipes.map((pr) => [pr.id, pr])
    );

    let totalEstimatedMinutes = 0;
    const plannedBatchesPerRecipe = new Map<string, number>();

    const updatedRecipes: PlannedRecipeRequirement[] = plannedRecipes.map((prReq) => {
      const prodRecipe = prodRecipeMap.get(prReq.recipeId);
      const batches = Math.max(0, Math.round((Number(prReq.calculatedBatches) || 0) * 10) / 10);
      const outputBags = prReq.outputBags || prodRecipe?.outputBags || 1;
      const bags = Math.ceil(batches * outputBags);
      const prepTime = prReq.prepTimeMinutes || prodRecipe?.prepTimeMinutes || 30;
      const estMins = Math.round(batches * prepTime);
      totalEstimatedMinutes += estMins;
      plannedBatchesPerRecipe.set(prReq.recipeId, batches);

      return {
        ...prReq,
        calculatedBatches: batches,
        calculatedBags: bags,
        totalEstMinutes: estMins,
      };
    });

    // 3. Calcular Requerimientos de Compra de Materia Prima (RAW MRP con distribución por días)
    const requiredRawGramsMap = new Map<string, number>();
    const rawDailyRequirementsMap = new Map<string, Map<number, number>>();

    for (const pr of productionRecipes) {
      const batches = plannedBatchesPerRecipe.get(pr.id) ?? 0;
      if (batches <= 0) continue;

      const recipeReq = updatedRecipes.find((r) => r.recipeId === pr.id);
      const days = recipeReq?.suggestedDays && recipeReq.suggestedDays.length > 0
        ? recipeReq.suggestedDays
        : [1];
      const batchesPerDay = batches / days.length;

      for (const input of pr.inputs) {
        const inputSupply = activeSuppliesMap.get(input.supplyId);
        // Omitir insumos que son fabricados internamente (PROCESSED)
        if (inputSupply && inputSupply.category === 'PROCESSED') continue;

        const rawGrams = input.gramsRequired * batches;
        requiredRawGramsMap.set(
          input.supplyId,
          (requiredRawGramsMap.get(input.supplyId) ?? 0) + rawGrams
        );

        if (!rawDailyRequirementsMap.has(input.supplyId)) {
          rawDailyRequirementsMap.set(input.supplyId, new Map<number, number>());
        }
        const dailyMap = rawDailyRequirementsMap.get(input.supplyId)!;

        for (const d of days) {
          const gramsOnDay = input.gramsRequired * batchesPerDay;
          dailyMap.set(d, (dailyMap.get(d) ?? 0) + gramsOnDay);
        }
      }
    }

    const rawPurchases: RawPurchaseRequirement[] = [];

    for (const [rawSupplyId, requiredGrams] of requiredRawGramsMap.entries()) {
      const supply = activeSuppliesMap.get(rawSupplyId);
      if (!supply) continue;

      const currentRawStock = cpRawStockMap.get(rawSupplyId) ?? 0;
      const toPurchaseGrams = Math.max(0, requiredGrams - currentRawStock);
      const gpb = supply.gramsPerBag > 0 ? supply.gramsPerBag : 1000;
      const toPurchaseUnits = toPurchaseGrams > 0 ? Math.ceil(toPurchaseGrams / gpb) : 0;
      const unitCostCop = supply.productionCostCop > 0
        ? supply.productionCostCop
        : (supply.commercialPriceCop > 0 ? supply.commercialPriceCop : (supply.salePriceCop || 0));
      const estimatedCostCop = toPurchaseUnits * unitCostCop;

      const dailyMap = rawDailyRequirementsMap.get(rawSupplyId);
      const dailyReqs: Record<number, number> = {};
      const dailyUnits: Record<number, number> = {};
      const dailyGrams: Record<number, number> = {};
      const dailyCosts: Record<number, number> = {};
      const reqDays: number[] = [];

      if (dailyMap) {
        for (const [d, g] of dailyMap.entries()) {
          if (g > 0) {
            dailyReqs[d] = Math.round(g);
            reqDays.push(d);
          }
        }
      }
      reqDays.sort((a, b) => (a === 0 ? 7 : a) - (b === 0 ? 7 : b));

      // Simulación de flujo de inventario cronológico (Time-Phased MRP)
      let runningStock = currentRawStock;

      for (const d of reqDays) {
        const grossGrams = dailyReqs[d] || 0;
        const netShortage = Math.max(0, grossGrams - runningStock);
        const unitsToBuy = netShortage > 0 ? Math.ceil(netShortage / gpb) : 0;
        const gramsBought = unitsToBuy * gpb;
        runningStock = Math.max(0, runningStock + gramsBought - grossGrams);

        dailyUnits[d] = unitsToBuy;
        dailyGrams[d] = Math.round(netShortage);
        dailyCosts[d] = unitsToBuy * unitCostCop;
      }

      rawPurchases.push({
        supplyId: rawSupplyId,
        supplyName: supply.name,
        unit: supply.unit || 'g',
        requiredGrams: Math.round(requiredGrams),
        currentRawStockGrams: Math.round(currentRawStock),
        toPurchaseGrams: Math.round(toPurchaseGrams),
        toPurchaseUnits,
        presentationGrams: gpb,
        unitCostCop,
        estimatedCostCop,
        requiredDays: reqDays,
        dailyRequirements: dailyReqs,
        dailyUnitsToPurchase: dailyUnits,
        dailyGramsToPurchase: dailyGrams,
        dailyCostCop: dailyCosts,
      });
    }

    rawPurchases.sort((a, b) => b.toPurchaseGrams - a.toPurchaseGrams);

    // 4. Generar Resumen por Día de la Semana
    const dayMinutesMap = new Map<number, { minutes: number; count: number }>();
    for (let day = 0; day <= 6; day++) {
      dayMinutesMap.set(day, { minutes: 0, count: 0 });
    }

    for (const item of updatedRecipes) {
      if (item.calculatedBatches <= 0) continue;
      const days = item.suggestedDays && item.suggestedDays.length > 0 ? item.suggestedDays : [1];
      const minsPerDay = Math.round(item.totalEstMinutes / days.length);

      for (const d of days) {
        const current = dayMinutesMap.get(d) || { minutes: 0, count: 0 };
        current.minutes += minsPerDay;
        current.count += 1;
        dayMinutesMap.set(d, current);
      }
    }

    const orderedDays = [1, 2, 3, 4, 5, 6, 0];
    const daySummaries = orderedDays.map((d) => {
      const data = dayMinutesMap.get(d) || { minutes: 0, count: 0 };
      return {
        dayOfWeek: d,
        dayName: DAY_NAMES[d] || 'Día',
        totalMinutes: data.minutes,
        totalHours: Math.round((data.minutes / 60) * 10) / 10,
        itemsCount: data.count,
      };
    });

    return {
      weekStartDate,
      demandSource: meta?.demandSource,
      growthBufferPct: meta?.growthBufferPct,
      totalDemandedPortions,
      totalWeeklyAvgUnits: meta?.totalWeeklyAvgUnits,
      totalEstimatedMinutes,
      totalEstimatedHours: Math.round((totalEstimatedMinutes / 60) * 10) / 10,
      plannedRecipes: updatedRecipes,
      rawPurchases,
      daySummaries,
    };
  }

  /**
   * Obtiene el plan semanal guardado o nulo.
   */
  async getSavedPlan(storeId: string, weekStartDate: string): Promise<WeeklyProductionPlan | null> {
    return this.weeklyPlanRepo.getByWeek(storeId, weekStartDate);
  }

  /**
   * Guarda o actualiza un plan de producción semanal.
   */
  async savePlan(plan: Omit<WeeklyProductionPlan, 'id' | 'createdAt'>): Promise<WeeklyProductionPlan> {
    return this.weeklyPlanRepo.savePlan(plan);
  }

  /**
   * Marca una tarea o lote del cronograma como completada.
   */
  async toggleItemCompletion(itemId: string, isCompleted: boolean): Promise<WeeklyProductionPlanItem> {
    return this.weeklyPlanRepo.updateItemCompletion(itemId, isCompleted);
  }
}
