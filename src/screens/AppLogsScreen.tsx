import React, { useCallback, useState } from 'react';
import { View, StyleSheet, ScrollView } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Text,
  Card,
  Button,
  IconButton,
  useTheme,
  Snackbar,
  ActivityIndicator,
  Dialog,
} from 'react-native-paper';
import * as Clipboard from 'expo-clipboard';
import { useTranslation } from 'react-i18next';
import { scrollFill } from '../theme/scroll';
import { ListColumn, useListColumnLayout } from '../theme/layout';
import {
  clearLogs,
  exportLogs,
  flushLogs,
  getLogInfo,
  readLogTail,
  type LogInfo,
} from '../utils/logger';
import { MAX_LOG_BYTES } from '../utils/loggerCore';

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function AppLogsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { t } = useTranslation();
  const { listContentStyle } = useListColumnLayout();

  const [info, setInfo] = useState<LogInfo | null>(null);
  const [tail, setTail] = useState('');
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [clearVisible, setClearVisible] = useState(false);
  const [snackbar, setSnackbar] = useState('');

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      await flushLogs();
      const [nextInfo, nextTail] = await Promise.all([getLogInfo(), readLogTail()]);
      setInfo(nextInfo);
      setTail(nextTail);
    } catch {
      setSnackbar(t('log.error'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useFocusEffect(useCallback(() => {
    void reload();
  }, [reload]));

  const handleExport = useCallback(async () => {
    setExporting(true);
    try {
      const status = await exportLogs();
      setSnackbar(
        status === 'saved'
          ? t('log.exportSaved')
          : status === 'cancelled'
            ? t('log.exportCancelled')
            : t('log.unavailable'),
      );
    } catch {
      setSnackbar(t('log.error'));
    } finally {
      setExporting(false);
      await reload();
    }
  }, [reload, t]);

  const handleClear = useCallback(async () => {
    setClearVisible(false);
    try {
      await clearLogs();
      setSnackbar(t('log.cleared'));
    } catch {
      setSnackbar(t('log.error'));
    }
    await reload();
  }, [reload, t]);

  const handleCopy = useCallback(async () => {
    if (!tail) return;
    try {
      await Clipboard.setStringAsync(tail);
      setSnackbar(t('common.copied'));
    } catch {
      setSnackbar(t('log.error'));
    }
  }, [tail, t]);

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <ScrollView
        style={scrollFill}
        contentContainerStyle={[styles.content, listContentStyle, { paddingBottom: insets.bottom + 24 }]}
      >
        <ListColumn>
          <Card style={[styles.card, { backgroundColor: theme.colors.surface }]} mode="elevated">
            <Card.Content>
              <Text variant="titleMedium">{t('log.statusTitle')}</Text>
              {loading ? (
                <ActivityIndicator style={styles.loading} />
              ) : (
                <>
                  <Text variant="bodyMedium" style={styles.row}>
                    {t('log.size')}: {info?.exists ? formatSize(info.sizeBytes) : t('log.empty')}
                  </Text>
                  <Text variant="bodySmall" style={styles.hint}>
                    {t('log.limit', { size: formatSize(MAX_LOG_BYTES) })}
                  </Text>
                  <Text variant="bodySmall" style={styles.hint}>{t('log.exportHint')}</Text>
                  <View style={styles.actions}>
                    <Button
                      mode="contained"
                      icon="export-variant"
                      loading={exporting}
                      disabled={exporting || !info?.exists}
                      onPress={() => void handleExport()}
                      style={styles.button}
                    >
                      {t('log.export')}
                    </Button>
                    <IconButton icon="refresh" onPress={() => void reload()} />
                    <IconButton icon="delete-outline" onPress={() => setClearVisible(true)} />
                  </View>
                  <Text variant="bodySmall" style={styles.hint}>{t('log.privacyNote')}</Text>
                </>
              )}
            </Card.Content>
          </Card>

          <View style={styles.spacer} />
          <Card style={[styles.card, { backgroundColor: theme.colors.surface }]} mode="elevated">
            <Card.Content>
              <View style={styles.previewHeader}>
                <Text variant="titleMedium">{t('log.previewTitle')}</Text>
                <IconButton icon="content-copy" onPress={() => void handleCopy()} disabled={!tail} />
              </View>
              <Text variant="bodySmall" style={styles.hint}>{t('log.previewHint')}</Text>
              <ScrollView style={styles.previewScroll} nestedScrollEnabled>
                <Text selectable style={[styles.preview, { color: theme.colors.onSurfaceVariant }]}>
                  {tail || t('log.empty')}
                </Text>
              </ScrollView>
            </Card.Content>
          </Card>
        </ListColumn>
      </ScrollView>

      <Dialog visible={clearVisible} onDismiss={() => setClearVisible(false)}>
        <Dialog.Title>{t('log.clearTitle')}</Dialog.Title>
        <Dialog.Content>
          <Text variant="bodyMedium">{t('log.clearMsg')}</Text>
        </Dialog.Content>
        <Dialog.Actions>
          <Button onPress={() => setClearVisible(false)}>{t('common.cancel')}</Button>
          <Button onPress={() => void handleClear()}>{t('common.confirm')}</Button>
        </Dialog.Actions>
      </Dialog>

      <Snackbar visible={snackbar.length > 0} onDismiss={() => setSnackbar('')} duration={2500}>
        {snackbar}
      </Snackbar>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  content: { flexGrow: 1, paddingTop: 16 },
  card: { borderRadius: 12, elevation: 2 },
  loading: { marginVertical: 24 },
  row: { marginTop: 12 },
  hint: { marginTop: 6, opacity: 0.75 },
  actions: { flexDirection: 'row', alignItems: 'center', marginTop: 12 },
  button: { flexShrink: 1 },
  spacer: { height: 12 },
  previewHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  previewScroll: { maxHeight: 320, marginTop: 12, backgroundColor: 'rgba(127,127,127,0.08)', borderRadius: 8 },
  preview: { fontFamily: 'monospace', fontSize: 11, lineHeight: 16, padding: 12 },
});
