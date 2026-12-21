import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { View, StyleSheet, ScrollView, Pressable } from 'react-native';
import { Card, Text, Chip, Divider, TextInput, IconButton } from 'react-native-paper';
import { KpiCard } from '../common/KpiCard';
import { LoadingIndicator } from '../common/LoadingIndicator';
import { EmptyState } from '../common/EmptyState';
import { useDI } from '../../di/providers';
import { HistoricalMonthlyPortionRow } from '../../domain/interfaces/repositories';
import { formatCOP } from '../../utils/currency';
import { todayColombia } from '../../utils/dates';

type PeriodPreset = 'all' | '12m' | 'app' | 'custom' | `year:${string}`;

interface StoreMeta {
  key: string;
  label: string;
  color: string;
}

const KNOWN_STORE_COLORS: Record<string, string> = {
  la_dalia: '#2563EB',
  san_juan: '#CA8A04',
  margaritas: '#E63946',
};

const FALLBACK_COLORS = ['#10B981', '#8B5CF6', '#06B6D4', '#F97316', '#EC4899'];

const SHORT_MONTHS = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];

function formatYearMonthLabel(ym: string, currentYm: string): string {
  const [y, m] = ym.split('-');
  const mIdx = parseInt(m, 10) - 1;
  const base = mIdx >= 0 && mIdx < 12 ? `${SHORT_MONTHS[mIdx]} ${y}` : ym;
  return ym === currentYm ? `${base}*` : base;
}

function shiftMonthsBack(ym: string, monthsBack: number): string {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, m - 1 - monthsBack, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export function HistoricalPortionsView() {
  const { saleRepo } = useDI();
  const currentYm = todayColombia().slice(0, 7);

  const [rows, setRows] = useState<HistoricalMonthlyPortionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Period filter state
  const [periodPreset, setPeriodPreset] = useState<PeriodPreset>('all');
  const [customStartYm, setCustomStartYm] = useState('2024-12');
  const [customEndYm, setCustomEndYm] = useState(currentYm);

  // Store multi-select filter state
  const [selectedStoreKeys, setSelectedStoreKeys] = useState<string[]>([]);
  const [showBrandTotalBar, setShowBrandTotalBar] = useState(false);

  // Interactive selected month & table sort order
  const [focusedYm, setFocusedYm] = useState<string | null>(null);
  const [newestFirst, setNewestFirst] = useState(true);

  const loadHistory = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const data = await saleRepo.getHistoricalMonthlyPortions();
      setRows(data);
    } catch (err: any) {
      setErrorMsg(err?.message || 'No se pudo cargar el histórico mensual de porciones.');
    } finally {
      setLoading(false);
    }
  }, [saleRepo]);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  // Discover all stores in chronological order (La Dalia -> San Juan -> Margaritas -> future stores)
  const availableStores: StoreMeta[] = useMemo(() => {
    const map = new Map<string, StoreMeta>();
    let fallbackIdx = 0;
    for (const r of rows) {
      if (!map.has(r.storeKey)) {
        const color = KNOWN_STORE_COLORS[r.storeKey] ?? FALLBACK_COLORS[fallbackIdx++ % FALLBACK_COLORS.length];
        map.set(r.storeKey, {
          key: r.storeKey,
          label: r.storeLabel,
          color,
        });
      }
    }
    const orderWeight = (k: string) => (k === 'la_dalia' ? 1 : k === 'san_juan' ? 2 : k === 'margaritas' ? 3 : 10);
    return Array.from(map.values()).sort((a, b) => orderWeight(a.key) - orderWeight(b.key));
  }, [rows]);

  // Default to all stores selected once loaded
  useEffect(() => {
    if (availableStores.length > 0 && selectedStoreKeys.length === 0) {
      setSelectedStoreKeys(availableStores.map((s) => s.key));
    }
  }, [availableStores, selectedStoreKeys.length]);

  // Available dynamic years (2025, 2026, 2027, ...)
  const dynamicYears = useMemo(() => {
    const set = new Set<string>();
    for (const r of rows) {
      const y = r.yearMonth.slice(0, 4);
      if (y >= '2025') set.add(y);
    }
    return Array.from(set).sort();
  }, [rows]);

  const effectiveRange = useMemo(() => {
    if (periodPreset === 'all') return { start: '2024-12', end: currentYm };
    if (periodPreset === '12m') return { start: shiftMonthsBack(currentYm, 11), end: currentYm };
    if (periodPreset === 'app') return { start: '2026-08', end: currentYm };
    if (periodPreset.startsWith('year:')) {
      const yr = periodPreset.slice(5);
      return { start: `${yr}-01`, end: `${yr}-12` };
    }
    return {
      start: /^\d{4}-\d{2}$/.test(customStartYm.trim()) ? customStartYm.trim() : '2024-12',
      end: /^\d{4}-\d{2}$/.test(customEndYm.trim()) ? customEndYm.trim() : currentYm,
    };
  }, [periodPreset, currentYm, customStartYm, customEndYm]);

  const activeStoreSet = useMemo(() => new Set(selectedStoreKeys), [selectedStoreKeys]);
  const activeStoresMeta = useMemo(
    () => availableStores.filter((s) => activeStoreSet.has(s.key)),
    [availableStores, activeStoreSet]
  );

  // Group filtered rows by month
  const monthlyPoints = useMemo(() => {
    const byMonth = new Map<
      string,
      {
        yearMonth: string;
        byStore: Record<string, HistoricalMonthlyPortionRow>;
        brandDailySum: number;
        measuredPortionsSum: number;
        hasMeasuredPortions: boolean;
        measuredPesosSum: number;
        sources: Set<string>;
      }
    >();

    for (const r of rows) {
      if (r.yearMonth < effectiveRange.start || r.yearMonth > effectiveRange.end) continue;
      if (!activeStoreSet.has(r.storeKey)) continue;

      let entry = byMonth.get(r.yearMonth);
      if (!entry) {
        entry = {
          yearMonth: r.yearMonth,
          byStore: {},
          brandDailySum: 0,
          measuredPortionsSum: 0,
          hasMeasuredPortions: false,
          measuredPesosSum: 0,
          sources: new Set<string>(),
        };
        byMonth.set(r.yearMonth, entry);
      }

      entry.byStore[r.storeKey] = r;
      entry.brandDailySum = Math.round((entry.brandDailySum + Number(r.dailyAvgPortions || 0)) * 10) / 10;
      if (r.totalPortions !== null && r.totalPortions !== undefined) {
        entry.measuredPortionsSum += Number(r.totalPortions);
        entry.hasMeasuredPortions = true;
      }
      if (r.totalPesos !== null && r.totalPesos !== undefined) {
        entry.measuredPesosSum += Number(r.totalPesos);
      }
      entry.sources.add(r.source);
    }

    return Array.from(byMonth.values()).sort((a, b) => a.yearMonth.localeCompare(b.yearMonth));
  }, [rows, effectiveRange, activeStoreSet]);

  // Keep focusedYm pointing to a valid month (default: latest month in range)
  useEffect(() => {
    if (monthlyPoints.length === 0) {
      setFocusedYm(null);
      return;
    }
    if (!focusedYm || !monthlyPoints.some((m) => m.yearMonth === focusedYm)) {
      setFocusedYm(monthlyPoints[monthlyPoints.length - 1].yearMonth);
    }
  }, [monthlyPoints, focusedYm]);

  // KPI calculations
  const kpis = useMemo(() => {
    if (monthlyPoints.length === 0) {
      return { avgDaily: 0, peakLabel: '-', momLabel: '-', monthsCount: 0 };
    }
    const sumDaily = monthlyPoints.reduce((acc, m) => acc + m.brandDailySum, 0);
    const avgDaily = Math.round((sumDaily / monthlyPoints.length) * 10) / 10;

    let peak = monthlyPoints[0];
    for (const m of monthlyPoints) {
      if (m.brandDailySum > peak.brandDailySum) peak = m;
    }
    const peakLabel = `${peak.brandDailySum.toFixed(1)} (${peak.yearMonth})`;

    // Compare latest closed month (or latest month if only 1-2) vs previous month
    const refIdx =
      monthlyPoints.length >= 3 && monthlyPoints[monthlyPoints.length - 1].yearMonth === currentYm
        ? monthlyPoints.length - 2
        : monthlyPoints.length - 1;
    let momLabel = 'Sin mes previo';
    if (refIdx >= 1) {
      const curr = monthlyPoints[refIdx];
      const prev = monthlyPoints[refIdx - 1];
      if (prev.brandDailySum > 0) {
        const diffPct = ((curr.brandDailySum - prev.brandDailySum) / prev.brandDailySum) * 100;
        const sign = diffPct >= 0 ? '+' : '';
        momLabel = `${sign}${diffPct.toFixed(1)}% (${curr.yearMonth})`;
      }
    }

    return {
      avgDaily,
      peakLabel,
      momLabel,
      monthsCount: monthlyPoints.length,
    };
  }, [monthlyPoints, currentYm]);

  // Chart scale max
  const chartMaxVal = useMemo(() => {
    let maxV = 10;
    for (const m of monthlyPoints) {
      if (showBrandTotalBar && m.brandDailySum > maxV) {
        maxV = m.brandDailySum;
      }
      for (const r of Object.values(m.byStore)) {
        if (Number(r.dailyAvgPortions) > maxV) maxV = Number(r.dailyAvgPortions);
      }
    }
    return Math.ceil((maxV * 1.16) / 20) * 20;
  }, [monthlyPoints, showBrandTotalBar]);

  const toggleStore = (key: string) => {
    setSelectedStoreKeys((prev) => {
      if (prev.includes(key)) {
        if (prev.length === 1) return prev; // Keep at least 1 store selected
        return prev.filter((k) => k !== key);
      }
      return [...prev, key];
    });
  };

  const selectAllStores = () => {
    setSelectedStoreKeys(availableStores.map((s) => s.key));
  };

  const allStoresSelected = availableStores.length > 0 && selectedStoreKeys.length === availableStores.length;
  const focusedPoint = monthlyPoints.find((m) => m.yearMonth === focusedYm) ?? null;
  const tablePoints = useMemo(
    () => (newestFirst ? [...monthlyPoints].reverse() : monthlyPoints),
    [monthlyPoints, newestFirst]
  );

  if (loading) {
    return <LoadingIndicator message="Cargando serie histórica de porciones (2024–Hoy)..." />;
  }

  if (errorMsg) {
    return (
      <Card style={styles.sectionCard}>
        <Card.Content>
          <EmptyState icon="lock-alert" title="No disponible" subtitle={errorMsg} />
        </Card.Content>
      </Card>
    );
  }

  const CHART_HEIGHT = 220;
  const yTicks = [chartMaxVal, Math.round(chartMaxVal * 0.75), Math.round(chartMaxVal * 0.5), Math.round(chartMaxVal * 0.25), 0];

  return (
    <View style={styles.container}>
      {/* FILTER CARD: PERIODO + LOCALES */}
      <Card style={styles.filterCard} mode="outlined">
        <Card.Content style={{ paddingVertical: 10 }}>
          <View style={styles.filterHeaderRow}>
            <Text variant="labelMedium" style={styles.filterTitle}>
              📅 FILTRAR PERIODO HISTÓRICO
            </Text>
            <IconButton
              icon="refresh"
              size={18}
              iconColor="#F5F0EB"
              style={{ margin: 0 }}
              onPress={loadHistory}
            />
          </View>

          <View style={styles.chipWrap}>
            {(
              [
                { key: 'all', label: 'Todo (Dic 2024–Hoy)' },
                { key: '12m', label: 'Últimos 12 Meses' },
                { key: 'app', label: '🚀 Era App (Ago 2026+)' },
                ...dynamicYears.map((y) => ({ key: `year:${y}` as PeriodPreset, label: `Año ${y}` })),
                { key: 'custom', label: '✏️ Rango Meses' },
              ] as { key: PeriodPreset; label: string }[]
            ).map((opt) => {
              const active = periodPreset === opt.key;
              return (
                <Chip
                  key={opt.key}
                  selected={active}
                  onPress={() => setPeriodPreset(opt.key)}
                  compact
                  mode="flat"
                  style={[styles.chip, active && styles.activeChip]}
                  textStyle={{ fontSize: 11, color: active ? '#FFF' : '#F5F0EB', fontWeight: active ? 'bold' : 'normal' }}
                >
                  {opt.label}
                </Chip>
              );
            })}
          </View>

          {periodPreset === 'custom' && (
            <View style={styles.customRangeRow}>
              <TextInput
                label="Desde (AAAA-MM)"
                value={customStartYm}
                onChangeText={setCustomStartYm}
                mode="outlined"
                dense
                placeholder="2024-12"
                style={styles.monthInput}
              />
              <TextInput
                label="Hasta (AAAA-MM)"
                value={customEndYm}
                onChangeText={setCustomEndYm}
                mode="outlined"
                dense
                placeholder={currentYm}
                style={styles.monthInput}
              />
            </View>
          )}

          <Divider style={{ marginVertical: 10, backgroundColor: 'rgba(255,255,255,0.08)' }} />

          <Text variant="labelMedium" style={[styles.filterTitle, { marginBottom: 6 }]}>
            🏪 FILTRAR POR LOCAL (MULTI-SELECCIÓN)
          </Text>

          <View style={styles.chipWrap}>
            <Chip
              selected={allStoresSelected}
              onPress={selectAllStores}
              compact
              mode="flat"
              style={[styles.chip, allStoresSelected && styles.activeChip]}
              textStyle={{ fontSize: 11, color: allStoresSelected ? '#FFF' : '#F5F0EB', fontWeight: 'bold' }}
            >
              Todos los Locales
            </Chip>

            {availableStores.map((st) => {
              const isSelected = activeStoreSet.has(st.key);
              return (
                <Chip
                  key={st.key}
                  selected={isSelected}
                  onPress={() => toggleStore(st.key)}
                  compact
                  mode="flat"
                  icon={() => (
                    <View style={{ width: 9, height: 9, borderRadius: 2, backgroundColor: st.color }} />
                  )}
                  style={[
                    styles.chip,
                    isSelected && { backgroundColor: 'rgba(255,255,255,0.14)', borderColor: st.color, borderWidth: 1 },
                  ]}
                  textStyle={{ fontSize: 11, color: '#F5F0EB', fontWeight: isSelected ? 'bold' : 'normal' }}
                >
                  {st.label}
                </Chip>
              );
            })}

            {activeStoresMeta.length > 1 && (
              <Chip
                selected={showBrandTotalBar}
                onPress={() => setShowBrandTotalBar((v) => !v)}
                compact
                mode="flat"
                style={[
                  styles.chip,
                  showBrandTotalBar && { backgroundColor: 'rgba(76, 175, 80, 0.22)', borderColor: '#4CAF50', borderWidth: 1 },
                ]}
                textStyle={{ fontSize: 11, color: showBrandTotalBar ? '#81C784' : '#BBB', fontWeight: 'bold' }}
              >
                Σ Barra Total Marca
              </Chip>
            )}
          </View>
        </Card.Content>
      </Card>

      {/* SUMMARY KPIS */}
      <View style={styles.kpiRow}>
        <KpiCard
          icon="speedometer"
          label="Prom. Diario (Filtro)"
          value={`${kpis.avgDaily.toFixed(1)} porc./día`}
          color="#4CAF50"
        />
        <KpiCard
          icon="trophy-outline"
          label="Pico Mensual"
          value={kpis.peakLabel}
          color="#FF9800"
        />
      </View>
      <View style={styles.kpiRow}>
        <KpiCard
          icon="trending-up"
          label="Variación Últ. Mes Cerrado"
          value={kpis.momLabel}
          color={kpis.momLabel.startsWith('-') ? '#E63946' : '#2196F3'}
        />
        <KpiCard
          icon="calendar-check"
          label="Meses Analizados"
          value={`${kpis.monthsCount} meses`}
          color="#9C27B0"
        />
      </View>

      {/* GROUPED BAR CHART CARD */}
      <Card style={[styles.sectionCard, styles.accentCard]} mode="elevated">
        <Card.Content>
          <Text variant="titleMedium" style={styles.cardTitle}>
            📈 PROMEDIO MENSUAL DE PORCIONES DIARIAS POR LOCAL
          </Text>
          <Text variant="bodySmall" style={styles.cardSubtitle}>
            Serie unificada Pre-App + App 6K en tiempo real (toca cualquier mes para inspeccionar su detalle). *Mes actual en curso.
          </Text>

          {monthlyPoints.length === 0 ? (
            <EmptyState
              icon="chart-bar"
              title="Sin registros en este filtro"
              subtitle="Amplía el rango de meses o activa más locales."
            />
          ) : (
            <>
              <View style={{ flexDirection: 'row' }}>
                {/* Y-Axis Column */}
                <View style={[styles.yAxisCol, { height: CHART_HEIGHT }]}>
                  {yTicks.map((tick) => (
                    <Text key={tick} style={styles.yAxisLabel}>
                      {tick}
                    </Text>
                  ))}
                </View>

                {/* Horizontally Scrollable Bars Area */}
                <ScrollView horizontal showsHorizontalScrollIndicator style={{ flex: 1 }}>
                  <View style={{ minWidth: Math.max(monthlyPoints.length * 62, 520) }}>
                    {/* Plot area with horizontal grid lines */}
                    <View style={[styles.plotArea, { height: CHART_HEIGHT }]}>
                      {yTicks.map((tick, idx) => (
                        <View
                          key={tick}
                          style={[
                            styles.gridLine,
                            { top: `${(idx / (yTicks.length - 1)) * 100}%` },
                          ]}
                        />
                      ))}

                      <View style={styles.barsRow}>
                        {monthlyPoints.map((pt, idx) => {
                          const isFocused = pt.yearMonth === focusedYm;
                          const isAppLaunchBoundary =
                            pt.yearMonth === '2026-08' && idx > 0 && monthlyPoints[idx - 1].yearMonth < '2026-08';

                          return (
                            <Pressable
                              key={pt.yearMonth}
                              onPress={() => setFocusedYm(pt.yearMonth)}
                              style={[
                                styles.monthSlot,
                                isFocused && styles.monthSlotFocused,
                                isAppLaunchBoundary && styles.appLaunchBorder,
                              ]}
                            >
                              {isAppLaunchBoundary && (
                                <Text style={styles.appBadgeText}>App 6K →</Text>
                              )}

                              <View style={styles.barGroup}>
                                {activeStoresMeta.map((st) => {
                                  const row = pt.byStore[st.key];
                                  if (!row) return null;
                                  const val = Number(row.dailyAvgPortions || 0);
                                  const barH = Math.max(4, Math.round((val / chartMaxVal) * (CHART_HEIGHT - 26)));
                                  return (
                                    <View key={st.key} style={styles.singleBarCol}>
                                      <Text style={styles.barValueText}>{val.toFixed(1)}</Text>
                                      <View
                                        style={[
                                          styles.barRect,
                                          {
                                            height: barH,
                                            backgroundColor: st.color,
                                            width: activeStoresMeta.length >= 2 ? 15 : 22,
                                          },
                                        ]}
                                      />
                                    </View>
                                  );
                                })}

                                {showBrandTotalBar && activeStoresMeta.length > 1 && (
                                  <View style={styles.singleBarCol}>
                                    <Text style={[styles.barValueText, { color: '#81C784' }]}>
                                      {pt.brandDailySum.toFixed(1)}
                                    </Text>
                                    <View
                                      style={[
                                        styles.barRect,
                                        {
                                          height: Math.max(
                                            4,
                                            Math.round((pt.brandDailySum / chartMaxVal) * (CHART_HEIGHT - 26))
                                          ),
                                          backgroundColor: '#2E7D32',
                                          borderWidth: 1,
                                          borderColor: '#81C784',
                                          width: 14,
                                        },
                                      ]}
                                    />
                                  </View>
                                )}
                              </View>
                            </Pressable>
                          );
                        })}
                      </View>
                    </View>

                    {/* X-Axis Labels */}
                    <View style={styles.xAxisRow}>
                      {monthlyPoints.map((pt) => {
                        const isFocused = pt.yearMonth === focusedYm;
                        return (
                          <Pressable
                            key={pt.yearMonth}
                            onPress={() => setFocusedYm(pt.yearMonth)}
                            style={styles.xAxisSlot}
                          >
                            <Text
                              style={[
                                styles.xAxisLabel,
                                pt.yearMonth >= '2026-08' && { color: '#F5F0EB', fontWeight: '600' },
                                isFocused && { color: '#E63946', fontWeight: 'bold' },
                              ]}
                            >
                              {pt.yearMonth === currentYm ? `${pt.yearMonth}*` : pt.yearMonth}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                </ScrollView>
              </View>

              {/* SELECTED MONTH DETAIL BANNER */}
              {focusedPoint && (
                <View style={styles.detailBanner}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                    <Text variant="labelLarge" style={{ fontWeight: 'bold', color: '#F5F0EB' }}>
                      📌 Detalle {formatYearMonthLabel(focusedPoint.yearMonth, currentYm)} ({focusedPoint.yearMonth})
                    </Text>
                    <Text variant="labelMedium" style={{ fontWeight: 'bold', color: '#4CAF50' }}>
                      Suma Selección: {focusedPoint.brandDailySum.toFixed(1)} porc./día
                    </Text>
                  </View>

                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12 }}>
                    {activeStoresMeta.map((st) => {
                      const r = focusedPoint.byStore[st.key];
                      if (!r) return null;
                      return (
                        <View key={st.key} style={styles.detailStorePill}>
                          <View style={{ width: 8, height: 8, borderRadius: 2, backgroundColor: st.color }} />
                          <Text style={{ fontSize: 12, color: '#F5F0EB', fontWeight: 'bold' }}>
                            {st.label}: {Number(r.dailyAvgPortions).toFixed(1)} /día
                          </Text>
                          {r.totalPortions !== null && r.operatingDays !== null && (
                            <Text style={{ fontSize: 11, color: 'rgba(245,240,235,0.65)' }}>
                              ({Number(r.totalPortions).toLocaleString()} porc. en {r.operatingDays}d)
                            </Text>
                          )}
                          {r.totalPesos !== null && Number(r.totalPesos) > 0 && (
                            <Text style={{ fontSize: 11, color: '#81C784' }}>
                              · {formatCOP(Number(r.totalPesos))}
                            </Text>
                          )}
                        </View>
                      );
                    })}
                  </View>
                </View>
              )}
            </>
          )}
        </Card.Content>
      </Card>

      {/* MONTHLY TABLE CARD */}
      <Card style={styles.sectionCard} mode="elevated">
        <Card.Content>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <View style={{ flex: 1 }}>
              <Text variant="titleMedium" style={styles.cardTitle}>
                📋 TABLA COMPARATIVA MENSUAL POR LOCAL
              </Text>
              <Text variant="bodySmall" style={{ color: 'rgba(245,240,235,0.6)' }}>
                Promedio de porciones vendidas por día operado en cada mes
              </Text>
            </View>
            <Chip
              compact
              mode="outlined"
              onPress={() => setNewestFirst((v) => !v)}
              textStyle={{ fontSize: 11, color: '#F5F0EB' }}
            >
              {newestFirst ? '↓ Recientes primero' : '↑ Cronológico'}
            </Chip>
          </View>

          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <View style={{ minWidth: 520, width: '100%' }}>
              <View style={styles.tableHeader}>
                <Text style={[styles.colHeader, { flex: 1.4 }]}>MES</Text>
                {activeStoresMeta.map((st) => (
                  <Text key={st.key} style={[styles.colHeader, { flex: 1.3, textAlign: 'right', color: st.color }]}>
                    {st.label.toUpperCase()}
                  </Text>
                ))}
                {activeStoresMeta.length > 1 && (
                  <Text style={[styles.colHeader, { flex: 1.3, textAlign: 'right', color: '#4CAF50' }]}>
                    SUMA / DÍA
                  </Text>
                )}
                <Text style={[styles.colHeader, { flex: 1.7, textAlign: 'right' }]}>PORC. MES</Text>
                <Text style={[styles.colHeader, { flex: 1.2, textAlign: 'right' }]}>FUENTE</Text>
              </View>

              {tablePoints.map((pt) => {
                const sourceTag = pt.sources.has('APP')
                  ? 'App 6K'
                  : pt.sources.has('EXCEL_PRE_APP')
                    ? 'Excel'
                    : 'Histórico';

                return (
                  <Pressable
                    key={pt.yearMonth}
                    onPress={() => setFocusedYm(pt.yearMonth)}
                    style={[
                      styles.tableRow,
                      pt.yearMonth === focusedYm && { backgroundColor: 'rgba(230, 57, 70, 0.10)' },
                    ]}
                  >
                    <Text style={[styles.cellText, { flex: 1.4, fontWeight: '600' }]}>
                      {pt.yearMonth === currentYm ? `${pt.yearMonth}*` : pt.yearMonth}
                    </Text>

                    {activeStoresMeta.map((st) => {
                      const r = pt.byStore[st.key];
                      return (
                        <Text
                          key={st.key}
                          style={[
                            styles.cellText,
                            { flex: 1.3, textAlign: 'right', fontWeight: r ? 'bold' : 'normal', color: r ? '#F5F0EB' : '#666' },
                          ]}
                        >
                          {r ? Number(r.dailyAvgPortions).toFixed(1) : '—'}
                        </Text>
                      );
                    })}

                    {activeStoresMeta.length > 1 && (
                      <Text style={[styles.cellText, { flex: 1.3, textAlign: 'right', fontWeight: 'bold', color: '#4CAF50' }]}>
                        {pt.brandDailySum.toFixed(1)}
                      </Text>
                    )}

                    <Text style={[styles.cellText, { flex: 1.7, textAlign: 'right', color: 'rgba(245,240,235,0.8)' }]}>
                      {pt.hasMeasuredPortions ? `${pt.measuredPortionsSum.toLocaleString()} porc.` : '—'}
                    </Text>

                    <Text
                      style={[
                        styles.cellText,
                        {
                          flex: 1.2,
                          textAlign: 'right',
                          fontSize: 11,
                          color: sourceTag === 'App 6K' ? '#E63946' : 'rgba(245,240,235,0.55)',
                          fontWeight: sourceTag === 'App 6K' ? 'bold' : 'normal',
                        },
                      ]}
                    >
                      {sourceTag}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </ScrollView>
        </Card.Content>
      </Card>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    paddingVertical: 4,
  },
  filterCard: {
    backgroundColor: '#1E1E1E',
    borderColor: 'rgba(255, 255, 255, 0.1)',
    borderRadius: 12,
    marginBottom: 10,
  },
  filterHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 6,
  },
  filterTitle: {
    fontWeight: 'bold',
    color: 'rgba(245, 240, 235, 0.85)',
    fontSize: 11,
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  chip: {
    backgroundColor: '#2A2A2A',
  },
  activeChip: {
    backgroundColor: '#E63946',
  },
  customRangeRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 8,
  },
  monthInput: {
    flex: 1,
    height: 40,
    fontSize: 12,
  },
  kpiRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 8,
  },
  sectionCard: {
    backgroundColor: '#1E1E1E',
    borderRadius: 12,
    marginBottom: 12,
  },
  accentCard: {
    borderLeftWidth: 4,
    borderLeftColor: '#E63946',
  },
  cardTitle: {
    fontWeight: 'bold',
    color: '#F5F0EB',
    marginBottom: 2,
  },
  cardSubtitle: {
    color: 'rgba(245, 240, 235, 0.6)',
    marginBottom: 14,
  },
  yAxisCol: {
    width: 34,
    justifyContent: 'space-between',
    paddingRight: 6,
    alignItems: 'flex-end',
  },
  yAxisLabel: {
    fontSize: 10,
    color: 'rgba(245, 240, 235, 0.55)',
  },
  plotArea: {
    position: 'relative',
    borderBottomWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.18)',
    justifyContent: 'flex-end',
  },
  gridLine: {
    position: 'absolute',
    left: 0,
    right: 0,
    height: 1,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
  },
  barsRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    height: '100%',
  },
  monthSlot: {
    width: 62,
    height: '100%',
    justifyContent: 'flex-end',
    alignItems: 'center',
    paddingHorizontal: 3,
    position: 'relative',
  },
  monthSlotFocused: {
    backgroundColor: 'rgba(255, 255, 255, 0.05)',
    borderRadius: 6,
  },
  appLaunchBorder: {
    borderLeftWidth: 1,
    borderLeftColor: '#E63946',
  },
  appBadgeText: {
    position: 'absolute',
    top: 2,
    left: 4,
    fontSize: 9,
    fontWeight: 'bold',
    color: '#E63946',
  },
  barGroup: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 3,
  },
  singleBarCol: {
    alignItems: 'center',
    justifyContent: 'flex-end',
  },
  barValueText: {
    fontSize: 9,
    fontWeight: 'bold',
    color: '#F5F0EB',
    marginBottom: 2,
  },
  barRect: {
    borderTopLeftRadius: 3,
    borderTopRightRadius: 3,
  },
  xAxisRow: {
    flexDirection: 'row',
    paddingTop: 6,
    paddingBottom: 4,
  },
  xAxisSlot: {
    width: 62,
    alignItems: 'center',
  },
  xAxisLabel: {
    fontSize: 10,
    color: 'rgba(245, 240, 235, 0.6)',
  },
  detailBanner: {
    marginTop: 12,
    padding: 10,
    borderRadius: 8,
    backgroundColor: '#151515',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
  },
  detailStorePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: '#222222',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  tableHeader: {
    flexDirection: 'row',
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)',
  },
  colHeader: {
    fontSize: 11,
    fontWeight: 'bold',
    color: 'rgba(245, 240, 235, 0.7)',
  },
  tableRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 8,
    paddingHorizontal: 4,
    borderBottomWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.04)',
    borderRadius: 4,
  },
  cellText: {
    fontSize: 12,
    color: '#F5F0EB',
  },
});
