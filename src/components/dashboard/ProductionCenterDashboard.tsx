import React, { useState, useEffect, useCallback } from 'react';
import { View, StyleSheet } from 'react-native';
import { Card, Text, Divider, Chip } from 'react-native-paper';
import { KpiCard } from '../common/KpiCard';
import { LoadingIndicator } from '../common/LoadingIndicator';
import { EmptyState } from '../common/EmptyState';
import { useDI } from '../../di/providers';
import { CpOperationsDashboardData } from '../../domain/interfaces/repositories';
import { formatCOP } from '../../utils/currency';

interface Props {
  storeId: string;
  startDate: string;
  endDate: string;
  totalDays: number;
}

export function ProductionCenterDashboard({ storeId, startDate, endDate }: Props) {
  const { saleRepo } = useDI();

  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [data, setData] = useState<CpOperationsDashboardData | null>(null);

  const loadProductionData = useCallback(async () => {
    if (!storeId) return;
    const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
    if (!DATE_REGEX.test(startDate) || !DATE_REGEX.test(endDate)) {
      setLoading(false);
      return;
    }

    setLoading(true);
    setErrorMsg(null);
    try {
      const result = await saleRepo.getCpOperationsDashboard(storeId, startDate, endDate);
      setData(result);
    } catch (error: any) {
      console.error('Error loading CP operations dashboard:', error);
      setErrorMsg(error?.message || 'No se pudo cargar el consolidado operativo.');
    } finally {
      setLoading(false);
    }
  }, [endDate, saleRepo, startDate, storeId]);

  useEffect(() => {
    loadProductionData();
  }, [loadProductionData]);

  if (loading) {
    return <LoadingIndicator message="Cargando consolidado 6K y despachos de planta..." />;
  }

  if (errorMsg || !data) {
    return (
      <Card style={styles.sectionCard}>
        <Card.Content>
          <EmptyState icon="alert-circle-outline" title="No disponible" subtitle={errorMsg ?? 'Sin datos'} />
        </Card.Content>
      </Card>
    );
  }

  const { operatingDays, networkSales, shipments, production } = data;

  return (
    <View style={styles.container}>
      {/* SECTION 1: NETWORK CONSOLIDATED PIZZA SALES & FLAVOR MIX */}
      <Card style={[styles.sectionCard, styles.priorityCard]} mode="elevated">
        <Card.Content>
          <View style={styles.headerRow}>
            <View style={{ flex: 1 }}>
              <Text variant="titleMedium" style={[styles.cardTitle, { color: '#E63946' }]}>
                🌟 CONSOLIDADO DE VENTAS 6K (TODAS LAS SEDES)
              </Text>
              <Text variant="bodySmall" style={styles.cardSubtitle}>
                Demanda real de pizza en toda la red ({operatingDays} días operados en el período)
              </Text>
            </View>
          </View>

          <View style={styles.kpiRow}>
            <KpiCard
              icon="pizza"
              label="Porciones Pizza Red"
              value={`${Number(networkSales.totalPortions).toLocaleString()} porc.`}
              color="#FF9800"
            />
            <KpiCard
              icon="speedometer"
              label="Promedio Diario Red"
              value={`${Number(networkSales.dailyAvgPortions).toFixed(1)} porc./día`}
              color="#4CAF50"
            />
            <KpiCard
              icon="cash-multiple"
              label="Facturación Red 6K"
              value={formatCOP(Number(networkSales.totalPesos))}
              color="#9C27B0"
            />
          </View>

          <Divider style={styles.divider} />

          <Text variant="labelMedium" style={styles.subTitle}>
            MIX DE SABORES DE PIZZA (GUÍA DE INSUMOS PARA PLANTA):
          </Text>

          <View style={styles.tableHeader}>
            <Text style={[styles.colHeader, { flex: 2.6 }]}>SABOR DE PIZZA</Text>
            <Text style={[styles.colHeader, { flex: 1.5, textAlign: 'right' }]}>PORCIONES</Text>
            <Text style={[styles.colHeader, { flex: 1.5, textAlign: 'right' }]}>PROM. DÍA</Text>
            <Text style={[styles.colHeader, { flex: 2.1, textAlign: 'right' }]}>VENTA COP</Text>
            <Text style={[styles.colHeader, { flex: 1.1, textAlign: 'right' }]}>% MIX</Text>
          </View>

          {networkSales.flavors.length === 0 ? (
            <EmptyState
              icon="pizza-off"
              title="Sin ventas de pizza"
              subtitle="No hay ventas registradas en la red 6K durante este período."
            />
          ) : (
            networkSales.flavors.map((row) => (
              <View key={row.flavorName} style={styles.tableRow}>
                <Text style={[styles.cellText, { flex: 2.6, fontWeight: '600' }]}>{row.flavorName}</Text>
                <Text style={[styles.cellText, { flex: 1.5, textAlign: 'right' }]}>
                  {Number(row.totalPortions).toLocaleString()}
                </Text>
                <Text style={[styles.cellText, { flex: 1.5, textAlign: 'right', fontWeight: 'bold', color: '#4CAF50' }]}>
                  {Number(row.dailyAvgPortions).toFixed(1)}
                </Text>
                <Text style={[styles.cellText, { flex: 2.1, textAlign: 'right' }]}>
                  {formatCOP(Number(row.totalPesos))}
                </Text>
                <Text style={[styles.cellText, { flex: 1.1, textAlign: 'right', fontWeight: 'bold', color: '#E63946' }]}>
                  {Number(row.percentage).toFixed(1)}%
                </Text>
              </View>
            ))
          )}
        </Card.Content>
      </Card>

      {/* SECTION 2: PLANT SHIPMENTS & TOP SUPPLIES DISPATCHED */}
      <Card style={[styles.sectionCard, styles.shipmentsCard]} mode="elevated">
        <Card.Content>
          <Text variant="titleMedium" style={[styles.cardTitle, { color: '#2196F3' }]}>
            🚚 ENVÍOS Y FACTURACIÓN INTERNA DE PLANTA A TIENDAS
          </Text>
          <Text variant="bodySmall" style={styles.cardSubtitle}>
            Traslados recibidos por los locales y principales insumos despachados
          </Text>

          <View style={styles.kpiRow}>
            <KpiCard
              icon="truck-delivery"
              label="Despachos Recibidos"
              value={`${shipments.totalCount} envíos`}
              color="#2196F3"
            />
            <KpiCard
              icon="cash-check"
              label="Facturación Interna CP"
              value={formatCOP(Number(shipments.totalValueCop))}
              color="#4CAF50"
            />
            <KpiCard
              icon="receipt"
              label="Promedio por Envío"
              value={formatCOP(Number(shipments.avgTicketCop))}
              color="#FF9800"
            />
          </View>

          <Divider style={styles.divider} />

          <Text variant="labelMedium" style={styles.subTitle}>
            PARTICIPACIÓN POR SEDE DESTINO:
          </Text>

          <View style={styles.tableHeader}>
            <Text style={[styles.colHeader, { flex: 2.6 }]}>SEDE DESTINO</Text>
            <Text style={[styles.colHeader, { flex: 1.2, textAlign: 'right' }]}>ENVÍOS</Text>
            <Text style={[styles.colHeader, { flex: 2.3, textAlign: 'right' }]}>FACTURACIÓN COP</Text>
            <Text style={[styles.colHeader, { flex: 1.2, textAlign: 'right' }]}>% DEMANDA</Text>
          </View>

          {shipments.byStore.length === 0 ? (
            <EmptyState icon="truck-outline" title="Sin despachos" subtitle="No se registraron envíos recibidos en este período." />
          ) : (
            shipments.byStore.map((s) => (
              <View key={s.storeName} style={styles.tableRow}>
                <Text style={[styles.cellText, { flex: 2.6, fontWeight: '600' }]}>{s.storeName}</Text>
                <Text style={[styles.cellText, { flex: 1.2, textAlign: 'right' }]}>{s.transferCount}</Text>
                <Text style={[styles.cellText, { flex: 2.3, textAlign: 'right', fontWeight: '600' }]}>
                  {formatCOP(Number(s.totalValueCop))}
                </Text>
                <Text style={[styles.cellText, { flex: 1.2, textAlign: 'right', fontWeight: 'bold', color: '#4CAF50' }]}>
                  {Number(s.percentage).toFixed(1)}%
                </Text>
              </View>
            ))
          )}

          {shipments.topSupplies.length > 0 && (
            <>
              <Divider style={styles.divider} />

              <Text variant="labelMedium" style={styles.subTitle}>
                TOP INSUMOS DESPACHADOS A TIENDAS:
              </Text>

              <View style={styles.tableHeader}>
                <Text style={[styles.colHeader, { flex: 2.6 }]}>INSUMO</Text>
                <Text style={[styles.colHeader, { flex: 1.5, textAlign: 'right' }]}>BOLSAS / UDS</Text>
                <Text style={[styles.colHeader, { flex: 1.5, textAlign: 'right' }]}>PESO EQUIV.</Text>
                <Text style={[styles.colHeader, { flex: 2.1, textAlign: 'right' }]}>VALOR COP</Text>
              </View>

              {shipments.topSupplies.map((sup) => (
                <View key={sup.supplyName} style={styles.tableRow}>
                  <Text style={[styles.cellText, { flex: 2.6, fontWeight: '600' }]}>{sup.supplyName}</Text>
                  <Text style={[styles.cellText, { flex: 1.5, textAlign: 'right', color: '#2196F3', fontWeight: 'bold' }]}>
                    {Number(sup.totalBags).toLocaleString()} {sup.unit.startsWith('GRAM') ? 'bolsas' : 'uds'}
                  </Text>
                  <Text style={[styles.cellText, { flex: 1.5, textAlign: 'right', color: 'rgba(245,240,235,0.75)' }]}>
                    {sup.totalKg !== null ? `${Number(sup.totalKg).toLocaleString()} Kg` : '—'}
                  </Text>
                  <Text style={[styles.cellText, { flex: 2.1, textAlign: 'right' }]}>
                    {formatCOP(Number(sup.totalValueCop))}
                  </Text>
                </View>
              ))}
            </>
          )}
        </Card.Content>
      </Card>

      {/* SECTION 3: REGISTERED PLANT PRODUCTION BY REAL RECIPE */}
      <Card style={styles.sectionCard} mode="elevated">
        <Card.Content>
          <View style={styles.headerRow}>
            <View style={{ flex: 1 }}>
              <Text variant="titleMedium" style={styles.cardTitle}>
                🏭 LOTES PRODUCIDOS EN PLANTA POR RECETA
              </Text>
              <Text variant="bodySmall" style={styles.cardSubtitle}>
                Órdenes de transformación registradas en el Centro de Producción
              </Text>
            </View>
            {production.totalOrders > 0 && (
              <Chip compact mode="flat" style={styles.summaryChip} textStyle={{ fontSize: 11, color: '#F5F0EB', fontWeight: 'bold' }}>
                {production.totalOrders} órdenes · {Number(production.totalBatches).toFixed(1)} lotes
              </Chip>
            )}
          </View>

          <View style={styles.tableHeader}>
            <Text style={[styles.colHeader, { flex: 3 }]}>RECETA PROCESADA</Text>
            <Text style={[styles.colHeader, { flex: 1.2, textAlign: 'right' }]}>ÓRDENES</Text>
            <Text style={[styles.colHeader, { flex: 1.4, textAlign: 'right' }]}>LOTES</Text>
            <Text style={[styles.colHeader, { flex: 1.8, textAlign: 'right' }]}>VOLUMEN</Text>
          </View>

          {production.recipes.length === 0 ? (
            <EmptyState
              icon="factory"
              title="Sin producciones registradas"
              subtitle="No se registran órdenes de producción en este período."
            />
          ) : (
            production.recipes.map((rec) => (
              <View key={`${rec.recipeName}-${rec.unit}`} style={styles.tableRow}>
                <Text style={[styles.cellText, { flex: 3, fontWeight: '600' }]}>{rec.recipeName}</Text>
                <Text style={[styles.cellText, { flex: 1.2, textAlign: 'right', color: 'rgba(245,240,235,0.75)' }]}>
                  {rec.ordersCount}
                </Text>
                <Text style={[styles.cellText, { flex: 1.4, textAlign: 'right', fontWeight: 'bold', color: '#4CAF50' }]}>
                  {Number(rec.totalBatches).toFixed(1)}
                </Text>
                <Text style={[styles.cellText, { flex: 1.8, textAlign: 'right', fontWeight: 'bold' }]}>
                  {rec.unit.startsWith('UNIDAD')
                    ? `${Number(rec.totalBatches).toLocaleString()} uds`
                    : `${Number(rec.totalKg).toLocaleString()} Kg`}
                </Text>
              </View>
            ))
          )}
        </Card.Content>
      </Card>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    paddingVertical: 4,
  },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: 8,
  },
  priorityCard: {
    borderLeftWidth: 4,
    borderLeftColor: '#E63946',
  },
  shipmentsCard: {
    borderLeftWidth: 4,
    borderLeftColor: '#2196F3',
  },
  kpiRow: {
    flexDirection: 'row',
    gap: 8,
    marginVertical: 4,
  },
  divider: {
    marginVertical: 12,
    backgroundColor: 'rgba(255,255,255,0.1)',
  },
  subTitle: {
    fontWeight: 'bold',
    color: '#F5F0EB',
    marginBottom: 6,
  },
  summaryChip: {
    backgroundColor: '#2A2A2A',
  },
  sectionCard: {
    backgroundColor: '#1E1E1E',
    borderRadius: 12,
    marginBottom: 12,
  },
  cardTitle: {
    fontWeight: 'bold',
    color: '#F5F0EB',
    marginBottom: 2,
  },
  cardSubtitle: {
    color: 'rgba(245, 240, 235, 0.6)',
    marginBottom: 10,
  },
  tableHeader: {
    flexDirection: 'row',
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.1)',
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
    borderBottomWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.04)',
  },
  cellText: {
    fontSize: 12,
    color: '#F5F0EB',
  },
});
