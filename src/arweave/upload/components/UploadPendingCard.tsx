import React from 'react';
import { StyleSheet, View } from 'react-native';
import { Button, Icon, Text, useTheme } from 'react-native-paper';
import { useTranslation } from 'react-i18next';
import type { PendingUpload } from '../pendingUpload';

type Props = {
  pending: PendingUpload;
  onContinue: () => void;
  onDiscard: () => void;
};

function shortenTxId(id: string): string {
  return id.length > 18 ? `${id.slice(0, 10)}…${id.slice(-6)}` : id;
}

export function UploadPendingCard({ pending, onContinue, onDiscard }: Props) {
  const { t } = useTranslation();
  const theme = useTheme();

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surface,
          borderColor: theme.colors.error,
        },
      ]}
    >
      <View style={styles.header}>
        <Icon source="alert-circle-outline" size={20} color={theme.colors.error} />
        <Text variant="titleSmall" style={[styles.title, { color: theme.colors.onSurface }]}>
          {pending.submitted
            ? t('arweave.upload.pendingSubmittedTitle')
            : t('arweave.upload.pendingNotSubmittedTitle')}
        </Text>
      </View>

      <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, lineHeight: 17 }}>
        {pending.submitted
          ? t('arweave.upload.pendingSubmittedBody')
          : t('arweave.upload.pendingNotSubmittedBody')}
      </Text>
      <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, marginTop: 4, lineHeight: 17 }}>
        {t('arweave.upload.pendingKeep')}
      </Text>
      <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, marginTop: 6 }} selectable>
        {t('arweave.upload.pendingTxId', { id: shortenTxId(pending.txId) })}
      </Text>
      <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, marginTop: 2 }} numberOfLines={1}>
        {t('arweave.upload.pendingContent', { name: pending.label })}
      </Text>
      {pending.totalChunks && pending.totalChunks > 0 ? (
        <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, marginTop: 2 }}>
          {t('arweave.upload.pendingProgress', {
            done: Math.min(pending.chunkIndex, pending.totalChunks),
            total: pending.totalChunks,
          })}
        </Text>
      ) : null}

      <View style={styles.actions}>
        <Button mode="outlined" compact onPress={onDiscard} style={styles.action}>
          {t('arweave.upload.pendingDiscard')}
        </Button>
        <Button mode="contained" compact onPress={onContinue} style={styles.action}>
          {t('arweave.upload.pendingContinue')}
        </Button>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    marginTop: 12,
    marginBottom: 8,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 8,
    marginBottom: 6,
  },
  title: { flexShrink: 1 },
  actions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    columnGap: 8,
    marginTop: 10,
  },
  action: { borderRadius: 6 },
});
