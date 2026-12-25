import React from 'react';
import { StyleSheet, View } from 'react-native';
import { ActivityIndicator, Icon, IconButton, Text, useTheme, type MD3Theme } from 'react-native-paper';
import { useTranslation } from 'react-i18next';
import type { UploadNetworkStatus } from '../hooks/useUploadNetworkStatus';
import type { UploadNetworkTier } from '../networkProbe';

type Props = {
  status: UploadNetworkStatus;
  refreshing: boolean;
  onRefresh: () => void;
  hideTips?: boolean;
};

const TIER_ICON: Record<UploadNetworkTier, string> = {
  excellent: 'wifi',
  good: 'wifi',
  fair: 'wifi-alert',
  poor: 'wifi-alert',
  offline: 'wifi-off',
};

const TIER_LABEL_KEY: Record<UploadNetworkTier, string> = {
  excellent: 'arweave.upload.network.excellent',
  good: 'arweave.upload.network.good',
  fair: 'arweave.upload.network.fair',
  poor: 'arweave.upload.network.poor',
  offline: 'arweave.upload.network.offline',
};

const TIER_HINT_KEY: Record<UploadNetworkTier, string> = {
  excellent: 'arweave.upload.network.excellentHint',
  good: 'arweave.upload.network.goodHint',
  fair: 'arweave.upload.network.fairHint',
  poor: 'arweave.upload.network.poorHint',
  offline: 'arweave.upload.network.offlineHint',
};

function tierColor(tier: UploadNetworkTier, theme: MD3Theme): string {
  if (tier === 'offline' || tier === 'poor') return theme.colors.error;
  if (tier === 'fair') return theme.dark ? '#FFB74D' : '#A85D00';
  if (tier === 'good') return theme.colors.primary;
  return theme.dark ? '#81C784' : '#2E7D32';
}

export function UploadNetworkStatusCard({ status, refreshing, onRefresh, hideTips = false }: Props) {
  const { t } = useTranslation();
  const theme = useTheme();

  const result = status.kind === 'ready' ? status.result : null;
  const tier = result?.tier ?? null;
  const color = tier ? tierColor(tier, theme) : theme.colors.onSurfaceVariant;
  const icon = tier ? TIER_ICON[tier] : 'wifi';
  const checking = status.kind === 'checking';

  const title = t('arweave.upload.network.title');
  const tierLabel = tier ? t(TIER_LABEL_KEY[tier]) : null;
  const latencyText = result?.latencyMs != null
    ? t('arweave.upload.network.latency', { ms: result.latencyMs })
    : null;
  const hint = tier
    ? t(TIER_HINT_KEY[tier])
    : t('arweave.upload.network.checking');

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surface,
          borderColor: theme.colors.outlineVariant,
        },
      ]}
    >
      <View style={styles.row}>
        <View style={[styles.iconWrap, { backgroundColor: color + (theme.dark ? '22' : '14') }]}>
          <Icon source={icon} size={22} color={color} />
        </View>

        <View style={styles.body}>
          <View style={styles.titleRow}>
            <Text variant="titleSmall" style={{ color: theme.colors.onSurface }}>
              {title}
            </Text>
            {tierLabel ? (
              <Text variant="labelMedium" style={{ color }}>
                {tierLabel}
              </Text>
            ) : null}
            {latencyText ? (
              <Text variant="labelMedium" style={{ color: theme.colors.onSurfaceVariant }}>
                {latencyText}
              </Text>
            ) : null}
          </View>

          {!hideTips ? (
            <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, marginTop: 2 }}>
              {hint}
            </Text>
          ) : null}

          {result?.unstable ? (
            <Text
              variant="bodySmall"
              style={{ color: tierColor('fair', theme), marginTop: 4 }}
            >
              {t('arweave.upload.network.unstable', { jitter: result.jitterMs ?? 0 })}
            </Text>
          ) : null}

          {!hideTips ? (
            <Text
              variant="bodySmall"
              style={{ color: theme.colors.onSurfaceVariant, marginTop: 4, fontSize: 11 }}
            >
              {t('arweave.upload.network.hint')}
            </Text>
          ) : null}
        </View>

        {checking || refreshing ? (
          <ActivityIndicator size="small" style={styles.spinner} />
        ) : (
          <IconButton
            icon="refresh"
            size={20}
            onPress={onRefresh}
            accessibilityLabel={t('arweave.upload.network.refresh')}
            style={styles.refreshButton}
          />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingVertical: 12,
    paddingLeft: 12,
    paddingRight: 4,
    marginBottom: 16,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  iconWrap: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: {
    flex: 1,
    marginLeft: 10,
    minWidth: 0,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    columnGap: 8,
  },
  spinner: {
    marginTop: 6,
    marginHorizontal: 10,
  },
  refreshButton: {
    margin: 0,
  },
});
