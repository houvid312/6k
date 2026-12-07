import React, { useState, useCallback } from 'react';
import { View, StyleSheet, ScrollView, Alert, Platform } from 'react-native';
import { Card, Text, Divider, Button, Portal, Modal, TextInput, IconButton, Snackbar, Chip, useTheme } from 'react-native-paper';
import { ScreenContainer } from '../../../src/components/common/ScreenContainer';
import { StoreSelector } from '../../../src/components/common/StoreSelector';
import { KpiCard } from '../../../src/components/common/KpiCard';
import { EmptyState } from '../../../src/components/common/EmptyState';
import { LoadingIndicator } from '../../../src/components/common/LoadingIndicator';
import { CurrencyInput } from '../../../src/components/common/CurrencyInput';
import { useDI } from '../../../src/di/providers';
import { useAppStore } from '../../../src/stores/useAppStore';
import { useSnackbar } from '../../../src/hooks';
import { useFocusEffect } from 'expo-router';
import { PaymentMethod, ClosingStatus } from '../../../src/domain/enums';
import { formatCOP } from '../../../src/utils/currency';
import { todayColombia, getColombiaDateString } from '../../../src/utils/dates';
import { supabase } from '../../../src/lib/supabase';

const TREASURY_BANK_DEPOSIT_CAT = 'Consignación a Banco';
const TREASURY_BANK_WITHDRAWAL_CAT = 'Retiro de Banco';

interface BankMovement {
  id: string;
  date: string;
  type: string;
  concept: string;
  amount: number;
  treasuryIncomeId?: string;
}

function getDatesInRange(startStr: string, endStr: string) {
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
}

export default function BancosScreen() {
  const theme = useTheme();
  const { cashClosingService, expenseRepo, purchaseRepo, creditRepo, incomeRepo } = useDI();
  const { selectedStoreId, stores } = useAppStore();
  const { snackbar, showSuccess, showError, hideSnackbar } = useSnackbar();

  const [loading, setLoading] = useState(true);
  const [totalBank, setTotalBank] = useState(0);
  const [movements, setMovements] = useState<BankMovement[]>([]);

  // Modal de permuta de tesorería (Efectivo <-> Banco)
  const [treasuryModalVisible, setTreasuryModalVisible] = useState(false);
  const [treasuryType, setTreasuryType] = useState<'deposit' | 'withdrawal'>('deposit');
  const [treasuryAmount, setTreasuryAmount] = useState(0);
  const [treasuryDate, setTreasuryDate] = useState(todayColombia());
  const [treasuryNote, setTreasuryNote] = useState('');
  const [treasurySaving, setTreasurySaving] = useState(false);

  const loadData = useCallback(async () => {
    if (!selectedStoreId) return;
    setLoading(true);
    try {
      const today = todayColombia();
      const startDate = '2020-01-01';

      const [closings, ledgerExpenses, ledgerPurchases, creditPaymentsRes, incomes] = await Promise.all([
        cashClosingService.getClosingsByDateRange(selectedStoreId, startDate, today),
        expenseRepo.getByDateRange(selectedStoreId, startDate, today),
        purchaseRepo.getByDateRange(startDate, today, selectedStoreId),
        supabase
          .from('credit_payments')
          .select('*, credit_entries(debtor_type, store_id, debtor_name)')
          .gte('date', startDate)
          .lte('date', today),
        incomeRepo.getAll(selectedStoreId),
      ]);

      const appliedStore = stores.find((s) => s.id === selectedStoreId);
      const isProd = appliedStore?.isProductionCenter ?? false;

      const allMovements: BankMovement[] = [];

      // 1. General Incomes (Capitalización, Inversión, etc.) y Permutas de Tesorería (Efectivo <-> Banco)
      for (const inc of incomes) {
        const incDate = inc.date ? getColombiaDateString(inc.date) : today;
        if (inc.category === TREASURY_BANK_DEPOSIT_CAT) {
          allMovements.push({
            id: `inc-${inc.id}`,
            date: incDate,
            type: 'Consignación (Efectivo → Banco)',
            concept: inc.description || 'Consignación de efectivo a cuenta bancaria',
            amount: inc.amount,
            treasuryIncomeId: inc.id,
          });
        } else if (inc.category === TREASURY_BANK_WITHDRAWAL_CAT) {
          allMovements.push({
            id: `inc-${inc.id}`,
            date: incDate,
            type: 'Retiro (Banco → Efectivo)',
            concept: inc.description || 'Retiro de cuenta bancaria a efectivo',
            amount: -inc.amount,
            treasuryIncomeId: inc.id,
          });
        } else if (inc.paymentMethod !== PaymentMethod.EFECTIVO) {
          allMovements.push({
            id: `inc-${inc.id}`,
            date: incDate,
            type: `Ingreso Bancario (${inc.category || 'General'})`,
            concept: inc.description || inc.category || 'Ingreso bancario',
            amount: inc.amount,
          });
        }
      }

      // 2. Sales Closings (Approved or Confirmed with bank transfer total)
      for (const closing of closings) {
        if ((closing.status === ClosingStatus.APPROVED || closing.status === ClosingStatus.CONFIRMED) && closing.bankTotal > 0) {
          allMovements.push({
            id: `closing-bank-${closing.id}`,
            date: closing.date,
            type: 'Depósito Cierre Ventas',
            concept: `Cierre del turno del día (${closing.date})`,
            amount: closing.bankTotal,
          });
        }
      }

      // 3. Bank Expenses
      for (const exp of ledgerExpenses) {
        const isTurno = exp.category === 'Compra Turno';
        const isCashAdvance = exp.category === 'Adelanto' && exp.paymentMethod === PaymentMethod.EFECTIVO;
        if (!isTurno && !isCashAdvance && exp.paymentMethod !== PaymentMethod.EFECTIVO) {
          const expDate = getColombiaDateString(exp.date);
          allMovements.push({
            id: `exp-${exp.id}`,
            date: expDate,
            type: exp.category === 'Adelanto' ? 'Adelanto Bancario' : 'Gasto Bancario',
            concept: `${exp.category} - ${exp.description}`,
            amount: -exp.amount,
          });
        }
      }

      // 4. Bank Purchases
      for (const pur of ledgerPurchases) {
        if (pur.paymentMethod !== PaymentMethod.EFECTIVO) {
          const purDate = getColombiaDateString(pur.timestamp);
          allMovements.push({
            id: `pur-${pur.id}`,
            date: purDate,
            type: 'Compra Insumo',
            concept: `${pur.supplier || 'Proveedor'}`,
            amount: -pur.priceCOP,
          });
        }
      }

      // 5. Bank Credit Payments (Abonos de Cartera)
      const creditPayments = (creditPaymentsRes.data || []) as any[];
      for (const p of creditPayments) {
        const entry = p.credit_entries;
        if (!entry) continue;

        // Omitir abonos no confirmados (pendientes o rechazados)
        const isConfirmed = p.status === 'CONFIRMED';
        if (!isConfirmed) continue;

        const pDate = p.date;
        const isCpCredit = entry.debtor_type === 'LOCAL';
        const isCash = p.payment_method === 'EFECTIVO' || (p.notes?.toLowerCase().includes('efectivo') ?? false);

        if (isProd) {
          if (isCpCredit && !isCash) {
            // El ingreso por traslado al CP ya fue contabilizado en Ingreso Bancario (incomes con categoría 'Traslado').
            // Solo se suma si el pago NO tiene un registro de income asociado para evitar la doble suma.
            if (!p.income_id && !p.incomeId) {
              allMovements.push({
                id: `pay-in-${p.id}`,
                date: pDate,
                type: 'Abono Recibido (Local)',
                concept: `Abono de ${entry.debtor_name || 'Local'}`,
                amount: p.amount,
              });
            }
          }
        } else {
          if (entry.store_id === selectedStoreId) {
            if (isCpCredit) {
              // El egreso de traslado ya fue contabilizado en Gasto Bancario (ledgerExpenses con categoría 'Traslado').
              // No se resta por segunda vez aquí para evitar el doble cobro en bancos.
            } else {
              if (!isCash && !p.income_id && !p.incomeId) {
                allMovements.push({
                  id: `pay-in-${p.id}`,
                  date: pDate,
                  type: 'Abono Recibido (Cartera)',
                  concept: `Abono de ${entry.debtor_name || 'Deudor'}`,
                  amount: p.amount,
                });
              }
            }
          }
        }
      }

      // Sort movements chronologically (oldest first) to compute running total
      allMovements.sort((a, b) => a.date.localeCompare(b.date));

      let runningBank = 0;
      for (const m of allMovements) {
        runningBank += m.amount;
      }

      setTotalBank(runningBank);

      // Display newest movements first
      allMovements.reverse();
      setMovements(allMovements);
    } catch (e) {
      console.error('Error cargando movimientos de banco:', e);
      setMovements([]);
    } finally {
      setLoading(false);
    }
  }, [selectedStoreId, cashClosingService, expenseRepo, purchaseRepo, creditRepo, incomeRepo, stores]);

  useFocusEffect(
    useCallback(() => {
      loadData();
    }, [loadData])
  );

  const openTreasuryModal = useCallback((type: 'deposit' | 'withdrawal') => {
    setTreasuryType(type);
    setTreasuryAmount(0);
    setTreasuryDate(todayColombia());
    setTreasuryNote('');
    setTreasuryModalVisible(true);
  }, []);

  const handleSaveTreasuryMove = useCallback(async () => {
    if (!selectedStoreId) {
      showError('Selecciona una sede');
      return;
    }
    if (treasuryAmount <= 0) {
      showError('Ingresa un monto mayor a $0');
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(treasuryDate.trim())) {
      showError('Usa una fecha válida (YYYY-MM-DD)');
      return;
    }

    const isDeposit = treasuryType === 'deposit';
    const category = isDeposit ? TREASURY_BANK_DEPOSIT_CAT : TREASURY_BANK_WITHDRAWAL_CAT;
    const defaultDesc = isDeposit
      ? 'Consignación de efectivo a cuenta bancaria'
      : 'Retiro de cuenta bancaria a efectivo';

    setTreasurySaving(true);
    try {
      await incomeRepo.create({
        date: treasuryDate.trim(),
        storeId: selectedStoreId,
        category,
        description: treasuryNote.trim() || defaultDesc,
        amount: treasuryAmount,
        paymentMethod: PaymentMethod.TRANSFERENCIA,
      });
      setTreasuryModalVisible(false);
      showSuccess(`${category}: ${formatCOP(treasuryAmount)} registrado`);
      loadData();
    } catch (err: any) {
      showError(err?.message || 'No se pudo registrar el movimiento de tesorería');
    } finally {
      setTreasurySaving(false);
    }
  }, [selectedStoreId, treasuryAmount, treasuryDate, treasuryType, treasuryNote, incomeRepo, loadData, showSuccess, showError]);

  const handleDeleteTreasuryMove = useCallback((movement: BankMovement) => {
    if (!movement.treasuryIncomeId) return;
    const confirmMsg = `¿Seguro que deseas eliminar "${movement.type}" por ${formatCOP(Math.abs(movement.amount))}?`;
    const doDelete = async () => {
      try {
        await incomeRepo.delete(movement.treasuryIncomeId!);
        showSuccess('Movimiento de tesorería eliminado');
        loadData();
      } catch (err: any) {
        showError(err?.message || 'No se pudo eliminar el movimiento');
      }
    };

    if (Platform.OS === 'web') {
      if (window.confirm(confirmMsg)) doDelete();
    } else {
      Alert.alert('Eliminar movimiento', confirmMsg, [
        { text: 'Cancelar', style: 'cancel' },
        { text: 'Eliminar', style: 'destructive', onPress: doDelete },
      ]);
    }
  }, [incomeRepo, loadData, showSuccess, showError]);

  if (loading) {
    return <LoadingIndicator message="Conciliando banco..." />;
  }

  return (
    <ScreenContainer>
      <View style={styles.header}>
        <StoreSelector />
      </View>

      <View style={{ flexDirection: 'row', marginBottom: 10 }}>
        <KpiCard
          icon="bank"
          label="Total en Banco"
          value={formatCOP(totalBank)}
          color="#1976D2"
        />
      </View>

      <View style={styles.actionRow}>
        <Button
          mode="contained"
          icon="bank-transfer-in"
          buttonColor="#2E7D32"
          textColor="#FFFFFF"
          style={styles.actionBtn}
          labelStyle={{ fontSize: 12 }}
          onPress={() => openTreasuryModal('deposit')}
        >
          Consignar a Banco
        </Button>
        <Button
          mode="outlined"
          icon="bank-transfer-out"
          textColor="#FFB74D"
          style={[styles.actionBtn, { borderColor: '#FFB74D' }]}
          labelStyle={{ fontSize: 12 }}
          onPress={() => openTreasuryModal('withdrawal')}
        >
          Retirar a Efectivo
        </Button>
      </View>

      <Divider style={styles.divider} />

      <Text variant="titleMedium" style={[styles.sectionTitle, { fontWeight: '600' }]}>
        Movimientos Bancarios Conciliados
      </Text>

      <ScrollView showsVerticalScrollIndicator={false}>
        {movements.length === 0 ? (
          <EmptyState
            icon="bank-off"
            title="Sin movimientos"
            subtitle="No hay transacciones bancarias registradas o aprobadas"
          />
        ) : (
          movements.map((m) => (
            <Card key={m.id} style={styles.txCard} mode="elevated">
              <Card.Content style={styles.txRow}>
                <View style={{ flex: 1, marginRight: 8 }}>
                  <Text variant="bodyMedium" style={{ fontWeight: '600', color: '#FFF' }}>
                    {m.type}
                  </Text>
                  <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, marginTop: 2 }}>
                    {m.concept}
                  </Text>
                  <Text variant="bodySmall" style={{ color: '#888', fontSize: 10, marginTop: 4 }}>
                    {m.date}
                  </Text>
                </View>
                <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                  <Text variant="bodyMedium" style={{ fontWeight: '700', color: m.amount >= 0 ? '#4CAF50' : '#E63946' }}>
                    {m.amount >= 0 ? '+' : ''}{formatCOP(m.amount)}
                  </Text>
                  {m.treasuryIncomeId && (
                    <IconButton
                      icon="delete-outline"
                      iconColor="#EF5350"
                      size={18}
                      style={{ margin: 0, marginLeft: 4 }}
                      onPress={() => handleDeleteTreasuryMove(m)}
                    />
                  )}
                </View>
              </Card.Content>
            </Card>
          ))
        )}
        <View style={{ height: 80 }} />
      </ScrollView>

      <Portal>
        <Modal
          visible={treasuryModalVisible}
          onDismiss={() => setTreasuryModalVisible(false)}
          contentContainerStyle={styles.modalContainer}
        >
          <Text variant="titleMedium" style={{ fontWeight: '700', color: '#F5F0EB', marginBottom: 6 }}>
            Movimiento de Tesorería (Efectivo ↔ Banco)
          </Text>
          <Text variant="bodySmall" style={{ color: '#AAA', marginBottom: 12 }}>
            Permuta interna de activos: mueve dinero entre el efectivo de la sede y su cuenta bancaria sin alterar Ingresos, Egresos, Debe Haber ni P&amp;L.
          </Text>

          <View style={styles.chipRow}>
            <Chip
              selected={treasuryType === 'deposit'}
              onPress={() => setTreasuryType('deposit')}
              mode={treasuryType === 'deposit' ? 'flat' : 'outlined'}
              style={treasuryType === 'deposit' ? { backgroundColor: '#1B5E20' } : undefined}
              textStyle={{ color: '#F5F0EB', fontSize: 12 }}
            >
              Efectivo → Banco
            </Chip>
            <Chip
              selected={treasuryType === 'withdrawal'}
              onPress={() => setTreasuryType('withdrawal')}
              mode={treasuryType === 'withdrawal' ? 'flat' : 'outlined'}
              style={treasuryType === 'withdrawal' ? { backgroundColor: '#5D4037' } : undefined}
              textStyle={{ color: '#F5F0EB', fontSize: 12 }}
            >
              Banco → Efectivo
            </Chip>
          </View>

          <CurrencyInput
            value={treasuryAmount}
            onChangeValue={setTreasuryAmount}
            label="Monto"
            style={styles.modalInput}
          />

          <TextInput
            label="Fecha (YYYY-MM-DD)"
            value={treasuryDate}
            onChangeText={setTreasuryDate}
            mode="outlined"
            dense
            style={styles.modalInput}
          />

          <TextInput
            label="Nota / Referencia (opcional)"
            value={treasuryNote}
            onChangeText={setTreasuryNote}
            mode="outlined"
            dense
            placeholder={treasuryType === 'deposit' ? 'Ej: Consignación efectivo San Juan para pago' : 'Ej: Retiro cajero para caja'}
            style={styles.modalInput}
          />

          <View style={styles.modalActions}>
            <Button
              mode="text"
              onPress={() => setTreasuryModalVisible(false)}
              disabled={treasurySaving}
            >
              Cancelar
            </Button>
            <Button
              mode="contained"
              buttonColor={treasuryType === 'deposit' ? '#2E7D32' : '#E63946'}
              textColor="#FFFFFF"
              onPress={handleSaveTreasuryMove}
              loading={treasurySaving}
              disabled={treasurySaving}
            >
              Guardar
            </Button>
          </View>
        </Modal>

        <Snackbar
          visible={snackbar.visible}
          onDismiss={hideSnackbar}
          duration={3000}
          style={{ backgroundColor: snackbar.error ? '#B00020' : '#2E7D32', marginBottom: 80 }}
        >
          {snackbar.message}
        </Snackbar>
      </Portal>
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  header: {
    marginBottom: 16,
  },
  divider: {
    marginVertical: 16,
  },
  sectionTitle: {
    marginBottom: 12,
  },
  txCard: {
    borderRadius: 8,
    marginBottom: 8,
    backgroundColor: '#1E1E1E',
  },
  txRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  actionRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 4,
  },
  actionBtn: {
    flex: 1,
    borderRadius: 8,
  },
  modalContainer: {
    backgroundColor: '#1E1E1E',
    margin: 20,
    padding: 18,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#333',
  },
  chipRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 12,
    flexWrap: 'wrap',
  },
  modalInput: {
    marginBottom: 10,
  },
  modalActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
    marginTop: 8,
  },
});
