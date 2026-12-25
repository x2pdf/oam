import React, { useCallback, useMemo, useState, useEffect } from 'react';
import { View, StyleSheet, ScrollView, Platform } from 'react-native';
import { scrollFill } from '../theme/scroll';
import { ListColumn, useListColumnLayout } from '../theme/layout';
import {
  Text,
  Card,
  Button,
  useTheme,
  IconButton,
  Avatar,
  Snackbar,
  ActivityIndicator,
} from 'react-native-paper';
import { useNavigation } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import { useAppContext } from '../context/AppContext';
import { useThemePreference, FONT_SCALE_PRESETS } from '../context/ThemeContext';
import { RootStackParamList } from '../types';
import { CopyableAddress } from '../components/CopyableAddress';
import { withRpcFallback } from '../rpc/rpcClient';
import { fetchEthUsdPrice, formatUsd } from '../rpc/ethPrice';
import { getHomeTabOrder, type HomeTabId } from '../constants';
import { formatEther } from 'ethers';
import { useMcp } from '../mcp/McpBridgeProvider';
import appConfig from '../../app.json';

type NavProp = NativeStackNavigationProp<RootStackParamList>;

const APP_NAME = appConfig.expo.name;
const APP_FULL_NAME = appConfig.expo.description;
const APP_VERSION = appConfig.expo.version;

const HOME_TAB_LABEL_KEYS: Record<HomeTabId, string> = {
  square: 'home.tabs.square',
  following: 'home.tabs.following',
  messages: 'home.tabs.messages',
  self: 'home.tabs.home',
};

/* ------------------------------------------------------------------ */
/*  工具函数                                                           */
/* ------------------------------------------------------------------ */

function shortenAddress(address: string): string {
  if (address.length <= 20) return address;
  return `${address.slice(0, 10)}...${address.slice(-8)}`;
}

function getPlatformLabel(t: (key: string) => string): string {
  switch (Platform.OS) {
    case 'ios':
      return t('profile.platformIos');
    case 'android':
      return t('profile.platformAndroid');
    case 'web':
      return t('profile.platformWeb');
    default:
      return t('profile.platformOther');
  }
}

/* ------------------------------------------------------------------ */
/*  "我的" 屏幕                                                        */
/* ------------------------------------------------------------------ */

export default function ProfileScreen() {
  const theme = useTheme();
  const navigation = useNavigation<NavProp>();
  const { state } = useAppContext();
  const { themeMode, fontScale } = useThemePreference();
  const { supported: mcpSupported, status: mcpStatus } = useMcp();
  const { t, i18n } = useTranslation();
  const { listContentStyle } = useListColumnLayout();

  const [snackbarVisible, setSnackbarVisible] = useState(false);
  const [balanceEth, setBalanceEth] = useState<string | null>(null);
  const [balanceUsd, setBalanceUsd] = useState<string | null>(null);
  const [balanceLoading, setBalanceLoading] = useState(false);
  const [balanceError, setBalanceError] = useState(false);

  const currentLanguage = i18n.language?.startsWith('zh') ? 'zh' : 'en';
  const platformLabel = useMemo(() => getPlatformLabel(t), [t]);

  const homeTabOrderPreview = useMemo(
    () => getHomeTabOrder(state.homeTabWeights, state.homeTabHidden)
      .map((id) => t(HOME_TAB_LABEL_KEYS[id]))
      .join(' · '),
    [state.homeTabWeights, state.homeTabHidden, t],
  );

  const currentFontScaleLabel = useMemo(() => {
    const preset = FONT_SCALE_PRESETS.find((p) => p.value === fontScale)
      ?? FONT_SCALE_PRESETS.find((p) => p.value === 1.0)!;
    return t(preset.labelKey);
  }, [fontScale, t]);

  const simpleModeSummary = useMemo(() => {
    const parts: string[] = [];
    if (state.simpleMode.hideTips) parts.push(t('profile.simpleModeHideTips'));
    if (state.simpleMode.useDefaultSettings) parts.push(t('profile.simpleModeUseDefaultSettings'));
    return parts.length > 0 ? parts.join(' · ') : t('profile.simpleModeOff');
  }, [state.simpleMode.hideTips, state.simpleMode.useDefaultSettings, t]);

  const hideDefaultSettingsEntries = state.simpleMode.useDefaultSettings;

  const handleAdd = useCallback(() => {
    navigation.navigate('AddInfoSelect');
  }, [navigation]);

  const handleEdit = useCallback(() => {
    if (state.profile) {
      navigation.navigate('AddAddressForm', {
        mode: 'edit',
        source: 'profile',
        subscription: state.profile,
      });
    }
  }, [navigation, state.profile]);

  const showCopiedSnackbar = useCallback(() => {
    setSnackbarVisible(true);
  }, []);

  const loadBalance = useCallback(async (address: string) => {
    setBalanceLoading(true);
    setBalanceError(false);
    try {
      const [balanceWei, price] = await Promise.all([
        withRpcFallback((provider) => provider.getBalance(address)),
        fetchEthUsdPrice(),
      ]);
      const ethStr = formatEther(balanceWei);
      setBalanceEth(ethStr);
      if (price != null) {
        setBalanceUsd(formatUsd(parseFloat(ethStr) * price));
      }
    } catch (err) {
      console.warn('loadBalance failed:', err);
      setBalanceError(true);
    } finally {
      setBalanceLoading(false);
    }
  }, []);

  useEffect(() => {
    if (state.profile?.address) {
      loadBalance(state.profile.address);
    }
  }, [state.profile?.address, loadBalance]);

  const balanceDisplayText = useMemo(() => {
    if (balanceLoading) return t('profile.balanceLoading');
    if (balanceError || balanceEth == null) return balanceError ? t('profile.balanceFailed') : '';
    const ethDisplay = parseFloat(balanceEth);
    const formatted = ethDisplay < 0.000001
      ? '< 0.000001'
      : ethDisplay.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
    return t('profile.balanceEthValue', { balance: formatted });
  }, [balanceLoading, balanceError, balanceEth, t]);

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      {/* 内容区 */}
      <ScrollView
        style={[scrollFill, styles.content]}
        contentContainerStyle={[styles.scrollContent, listContentStyle]}
      >
        <ListColumn>
        {/* 1. 我的地址信息 */}
        {state.profile ? (
          <>
            <Card
              style={[styles.card, { backgroundColor: theme.colors.surface }]}
              mode="elevated"
              onPress={handleEdit}
            >
              <Card.Content style={styles.cardContent}>
                <View style={styles.row}>
                  <Avatar.Icon
                    size={48}
                    icon="account"
                    style={{ backgroundColor: theme.colors.primaryContainer }}
                    color={theme.colors.primary}
                  />
                  <View style={styles.cardTextContainer}>
                    <View style={styles.row}>
                      <Text
                        variant="labelMedium"
                        style={{ color: theme.colors.onSurfaceVariant }}
                      >
                        {t('common.address')}
                      </Text>
                      {state.profile.walletType && (
                        <View style={[
                          styles.typeTag,
                          { backgroundColor: state.profile.walletType === 'write' ? theme.colors.primaryContainer : theme.colors.secondaryContainer }
                        ]}>
                          <Text style={[
                            styles.typeTagText,
                            { color: state.profile.walletType === 'write' ? theme.colors.primary : theme.colors.secondary, fontSize: Math.round(10 * fontScale) }
                          ]}>
                            {state.profile.walletType === 'write' ? t('profile.fullFunction') : t('profile.readOnly')}
                          </Text>
                        </View>
                      )}
                    </View>
                    <CopyableAddress
                      address={state.profile.address}
                      variant="titleMedium"
                      style={[styles.addressText, { color: theme.colors.primary }]}
                      onCopied={showCopiedSnackbar}
                    >
                      {shortenAddress(state.profile.address)}
                    </CopyableAddress>
                    {state.profile.description ? (
                      <Text
                        variant="bodySmall"
                        style={{ color: theme.colors.onSurfaceVariant }}
                        numberOfLines={1}
                      >
                        {state.profile.description}
                      </Text>
                    ) : null}
                    {/* Balance & USD estimate */}
                    <View style={styles.balanceRow}>
                      {balanceLoading ? (
                        <ActivityIndicator size={12} style={{ marginRight: 6 }} />
                      ) : null}
                      <Text
                        variant="bodySmall"
                        style={{ color: theme.colors.onSurfaceVariant, flex: 1 }}
                        numberOfLines={1}
                      >
                        {balanceDisplayText}
                        {balanceUsd ? `  ·  ${t('profile.balanceUsdEstimate', { usd: balanceUsd })}` : ''}
                      </Text>
                      <IconButton
                        icon="refresh"
                        size={16}
                        onPress={() => state.profile?.address && loadBalance(state.profile.address)}
                        style={styles.refreshButton}
                        disabled={balanceLoading}
                      />
                    </View>
                    {balanceUsd ? (
                      <Text
                        variant="bodySmall"
                        style={{ color: theme.colors.onSurfaceVariant, fontSize: Math.round(10 * fontScale) }}
                      >
                        {t('profile.balanceEstimateHint')}
                      </Text>
                    ) : null}
                  </View>
                  <IconButton icon="pencil" onPress={handleEdit} />
                </View>
              </Card.Content>
            </Card>
            <Button
              mode="outlined"
              icon="shield-key-outline"
              onPress={handleAdd}
              style={styles.upgradeButton}
            >
              {t('profile.upgradeWallet')}
            </Button>
          </>
        ) : (
          <Card
            style={[styles.card, { backgroundColor: theme.colors.surface }]}
            mode="elevated"
            onPress={handleAdd}
          >
            <Card.Content style={styles.cardContent}>
              <View style={styles.row}>
                <Avatar.Icon
                  size={48}
                  icon="account-plus"
                  style={{ backgroundColor: theme.colors.primaryContainer }}
                  color={theme.colors.primary}
                />
                <View style={styles.cardTextContainer}>
                  <Text variant="titleMedium" style={{ color: theme.colors.onSurface }}>
                    {t('common.noData')}
                  </Text>
                  <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
                    {t('profile.addHint')}
                  </Text>
                </View>
                <IconButton icon="plus" onPress={handleAdd} />
              </View>
            </Card.Content>
          </Card>
        )}

        {/* 2. 我的本地收藏 */}
        <View style={styles.sectionSpacer} />
        <Card
          style={[styles.card, { backgroundColor: theme.colors.surface }]}
          mode="elevated"
          onPress={() => navigation.navigate('LocalFavorites')}
        >
          <Card.Content style={styles.cardContent}>
            <View style={styles.row}>
              <Avatar.Icon
                size={48}
                icon="star-outline"
                style={{ backgroundColor: theme.colors.tertiaryContainer }}
                color={theme.colors.tertiary}
              />
              <View style={styles.cardTextContainer}>
                <Text
                  variant="labelMedium"
                  style={{ color: theme.colors.onSurfaceVariant }}
                >
                  {t('profile.localFavorites')}
                </Text>
                <Text variant="titleMedium">
                  {t('favorites.count', { count: state.favorites.length })}
                </Text>
              </View>
              <IconButton
                icon="chevron-right"
                onPress={() => navigation.navigate('LocalFavorites')}
              />
            </View>
          </Card.Content>
        </Card>

        {/* 3. 我的草稿 */}
        <View style={styles.sectionSpacer} />
        <Card
          style={[styles.card, { backgroundColor: theme.colors.surface }]}
          mode="elevated"
          onPress={() => navigation.navigate('LocalDrafts')}
        >
          <Card.Content style={styles.cardContent}>
            <View style={styles.row}>
              <Avatar.Icon
                size={48}
                icon="file-document-edit-outline"
                style={{ backgroundColor: theme.colors.secondaryContainer }}
                color={theme.colors.secondary}
              />
              <View style={styles.cardTextContainer}>
                <Text
                  variant="labelMedium"
                  style={{ color: theme.colors.onSurfaceVariant }}
                >
                  {t('profile.localDrafts')}
                </Text>
                <Text variant="titleMedium">
                  {t('drafts.count', { count: state.drafts.length })}
                </Text>
              </View>
              <IconButton
                icon="chevron-right"
                onPress={() => navigation.navigate('LocalDrafts')}
              />
            </View>
          </Card.Content>
        </Card>

        {/* 3.2 Arweave 轻量版 */}
        <View style={styles.sectionSpacer} />
        <Card
          style={[styles.card, { backgroundColor: theme.colors.surface }]}
          mode="elevated"
          onPress={() => navigation.navigate('ArweaveProfile')}
        >
          <Card.Content style={styles.cardContent}>
            <View style={styles.row}>
              <Avatar.Icon
                size={48}
                icon="cloud-outline"
                style={{ backgroundColor: theme.colors.secondaryContainer }}
                color={theme.colors.secondary}
              />
              <View style={styles.cardTextContainer}>
                <Text
                  variant="labelMedium"
                  style={{ color: theme.colors.onSurfaceVariant }}
                >
                  {t('profile.arweaveLite')}
                </Text>
                <Text variant="titleMedium">
                  {t('profile.arweaveLiteHint')}
                </Text>
              </View>
              <IconButton icon="chevron-right" onPress={() => navigation.navigate('ArweaveProfile')} />
            </View>
          </Card.Content>
        </Card>

        {/* 3.5 内容过滤 */}
        <View style={styles.sectionSpacer} />
        <Card
          style={[styles.card, { backgroundColor: theme.colors.surface }]}
          mode="elevated"
          onPress={() => navigation.navigate('ContentFilters')}
        >
          <Card.Content style={styles.cardContent}>
            <View style={styles.row}>
              <Avatar.Icon
                size={48}
                icon="filter-variant"
                style={{ backgroundColor: theme.colors.primaryContainer }}
                color={theme.colors.primary}
              />
              <View style={styles.cardTextContainer}>
                <Text
                  variant="labelMedium"
                  style={{ color: theme.colors.onSurfaceVariant }}
                >
                  {t('profile.contentFilters')}
                </Text>
                <Text variant="titleMedium">
                  {t('contentFilters.count', { count: state.contentFilters.length })}
                </Text>
              </View>
              <IconButton
                icon="chevron-right"
                onPress={() => navigation.navigate('ContentFilters')}
              />
            </View>
          </Card.Content>
        </Card>

        {/* 4. 外观 / 主题 */}
        {!hideDefaultSettingsEntries && (
          <>
        <View style={styles.sectionSpacer} />
        <Card
          style={[styles.card, { backgroundColor: theme.colors.surface }]}
          mode="elevated"
          onPress={() => navigation.navigate('SettingsChoice', { type: 'appearance' })}
        >
          <Card.Content style={styles.cardContent}>
            <View style={styles.row}>
              <Avatar.Icon
                size={48}
                icon="theme-light-dark"
                style={{ backgroundColor: theme.colors.primaryContainer }}
                color={theme.colors.primary}
              />
              <View style={styles.cardTextContainer}>
                <Text
                  variant="labelMedium"
                  style={{ color: theme.colors.onSurfaceVariant }}
                >
                  {t('profile.appearance')}
                </Text>
                <Text variant="titleMedium">
                  {themeMode === 'auto'
                    ? t('profile.themeAuto')
                    : themeMode === 'dark'
                    ? t('profile.themeDark')
                    : t('profile.themeLight')}
                </Text>
              </View>
              <IconButton icon="chevron-right" onPress={() => navigation.navigate('SettingsChoice', { type: 'appearance' })} />
            </View>
          </Card.Content>
        </Card>

        {/* 5. 首页标签排序 */}
        <View style={styles.sectionSpacer} />
        <Card
          style={[styles.card, { backgroundColor: theme.colors.surface }]}
          mode="elevated"
          onPress={() => navigation.navigate('HomeTabWeights')}
        >
          <Card.Content style={styles.cardContent}>
            <View style={styles.row}>
              <Avatar.Icon
                size={48}
                icon="view-sequential"
                style={{ backgroundColor: theme.colors.primaryContainer }}
                color={theme.colors.primary}
              />
              <View style={styles.cardTextContainer}>
                <Text
                  variant="labelMedium"
                  style={{ color: theme.colors.onSurfaceVariant }}
                >
                  {t('profile.homeTabWeights')}
                </Text>
                <Text variant="titleMedium" numberOfLines={1}>
                  {homeTabOrderPreview}
                </Text>
              </View>
              <IconButton icon="chevron-right" onPress={() => navigation.navigate('HomeTabWeights')} />
            </View>
          </Card.Content>
        </Card>

        {/* 6. 数据源权重 */}
        <View style={styles.sectionSpacer} />
        <Card
          style={[styles.card, { backgroundColor: theme.colors.surface }]}
          mode="elevated"
          onPress={() => navigation.navigate('DataSourceWeights')}
        >
          <Card.Content style={styles.cardContent}>
            <View style={styles.row}>
              <Avatar.Icon
                size={48}
                icon="sort-ascending"
                style={{ backgroundColor: theme.colors.primaryContainer }}
                color={theme.colors.primary}
              />
              <View style={styles.cardTextContainer}>
                <Text variant="titleMedium">
                  {t('profile.dataSourceWeights')}
                </Text>
              </View>
              <IconButton icon="chevron-right" onPress={() => navigation.navigate('DataSourceWeights')} />
            </View>
          </Card.Content>
        </Card>

        {/* 6.1 缓存数据管理 */}
        <View style={styles.sectionSpacer} />
        <Card
          style={[styles.card, { backgroundColor: theme.colors.surface }]}
          mode="elevated"
          onPress={() => navigation.navigate('CacheManagement')}
        >
          <Card.Content style={styles.cardContent}>
            <View style={styles.row}>
              <Avatar.Icon
                size={48}
                icon="database-cog-outline"
                style={{ backgroundColor: theme.colors.primaryContainer }}
                color={theme.colors.primary}
              />
              <View style={styles.cardTextContainer}>
                <Text
                  variant="labelMedium"
                  style={{ color: theme.colors.onSurfaceVariant }}
                >
                  {t('profile.cacheManagement')}
                </Text>
                <Text variant="titleMedium">
                  {t('profile.cacheManagement')}
                </Text>
              </View>
              <IconButton icon="chevron-right" onPress={() => navigation.navigate('CacheManagement')} />
            </View>
          </Card.Content>
        </Card>

        {/* 7. Etherscan API Key */}
        <View style={styles.sectionSpacer} />
        <Card
          style={[styles.card, { backgroundColor: theme.colors.surface }]}
          mode="elevated"
          onPress={() => navigation.navigate('ApiKeySettings')}
        >
          <Card.Content style={styles.cardContent}>
            <View style={styles.row}>
              <Avatar.Icon
                size={48}
                icon="key-variant"
                style={{ backgroundColor: theme.colors.tertiaryContainer }}
                color={theme.colors.tertiary}
              />
              <View style={styles.cardTextContainer}>
                <Text
                  variant="labelMedium"
                  style={{ color: theme.colors.onSurfaceVariant }}
                >
                  Etherscan API Key
                </Text>
                <Text variant="titleMedium">
                  {state.apiKey
                    ? `${state.apiKey.slice(0, 6)}...${state.apiKey.slice(-4)}`
                    : t('profile.addApiKey')}
                </Text>
              </View>
              <IconButton icon="chevron-right" onPress={() => navigation.navigate('ApiKeySettings')} />
            </View>
          </Card.Content>
        </Card>

        {/* 8. 字体大小 */}
        <View style={styles.sectionSpacer} />
        <Card
          style={[styles.card, { backgroundColor: theme.colors.surface }]}
          mode="elevated"
          onPress={() => navigation.navigate('SettingsChoice', { type: 'fontSize' })}
        >
          <Card.Content style={styles.cardContent}>
            <View style={styles.row}>
              <Avatar.Icon
                size={48}
                icon="format-size"
                style={{ backgroundColor: theme.colors.secondaryContainer }}
                color={theme.colors.secondary}
              />
              <View style={styles.cardTextContainer}>
                <Text
                  variant="labelMedium"
                  style={{ color: theme.colors.onSurfaceVariant }}
                >
                  {t('profile.fontSize')}
                </Text>
                <Text variant="titleMedium">
                  {currentFontScaleLabel}
                </Text>
              </View>
              <IconButton icon="chevron-right" onPress={() => navigation.navigate('SettingsChoice', { type: 'fontSize' })} />
            </View>
          </Card.Content>
        </Card>
          </>
        )}

        {/* 9. 语言选择 */}
        {!hideDefaultSettingsEntries && (
          <>
            <View style={styles.sectionSpacer} />
            <Card
              style={[styles.card, { backgroundColor: theme.colors.surface }]}
              mode="elevated"
              onPress={() => navigation.navigate('SettingsChoice', { type: 'language' })}
            >
              <Card.Content style={styles.cardContent}>
                <View style={styles.row}>
                  <Avatar.Icon
                    size={48}
                    icon="translate"
                    style={{ backgroundColor: theme.colors.secondaryContainer }}
                    color={theme.colors.secondary}
                  />
                  <View style={styles.cardTextContainer}>
                    <Text
                      variant="labelMedium"
                      style={{ color: theme.colors.onSurfaceVariant }}
                    >
                      {t('profile.language')}
                    </Text>
                    <Text variant="titleMedium">
                      {currentLanguage === 'zh' ? '简体中文' : 'English'}
                    </Text>
                  </View>
                  <IconButton icon="chevron-right" onPress={() => navigation.navigate('SettingsChoice', { type: 'language' })} />
                </View>
              </Card.Content>
            </Card>
          </>
        )}

        {/* 9.5 简洁模式 */}
        <View style={styles.sectionSpacer} />
        <Card
          style={[styles.card, { backgroundColor: theme.colors.surface }]}
          mode="elevated"
          onPress={() => navigation.navigate('SettingsChoice', { type: 'simpleMode' })}
        >
          <Card.Content style={styles.cardContent}>
            <View style={styles.row}>
              <Avatar.Icon
                size={48}
                icon="format-list-checks"
                style={{ backgroundColor: theme.colors.primaryContainer }}
                color={theme.colors.primary}
              />
              <View style={styles.cardTextContainer}>
                <Text
                  variant="labelMedium"
                  style={{ color: theme.colors.onSurfaceVariant }}
                >
                  {t('profile.simpleMode')}
                </Text>
                <Text variant="titleMedium">{simpleModeSummary}</Text>
              </View>
              <IconButton icon="chevron-right" onPress={() => navigation.navigate('SettingsChoice', { type: 'simpleMode' })} />
            </View>
          </Card.Content>
        </Card>

        {/* 10. 导出数据 */}
        {!hideDefaultSettingsEntries && (
          <>
            <View style={styles.sectionSpacer} />
            <Card
              style={[styles.card, { backgroundColor: theme.colors.surface }]}
              mode="elevated"
              onPress={() => navigation.navigate('ExportData')}
            >
              <Card.Content style={styles.cardContent}>
                <View style={styles.row}>
                  <Avatar.Icon
                    size={48}
                    icon="export-variant"
                    style={{ backgroundColor: theme.colors.primaryContainer }}
                    color={theme.colors.primary}
                  />
                  <View style={styles.cardTextContainer}>
                    <Text
                      variant="labelMedium"
                      style={{ color: theme.colors.onSurfaceVariant }}
                    >
                      {t('profile.exportData')}
                    </Text>
                    <Text variant="titleMedium">
                      {t('profile.exportDataHint')}
                    </Text>
                  </View>
                  <IconButton icon="chevron-right" onPress={() => navigation.navigate('ExportData')} />
                </View>
              </Card.Content>
            </Card>
          </>
        )}

        {/* 10.5 桌面端 MCP 服务 */}
        {mcpSupported ? (
          <>
            <View style={styles.sectionSpacer} />
            <Card
              style={[styles.card, { backgroundColor: theme.colors.surface }]}
              mode="elevated"
              onPress={() => navigation.navigate('McpSettings')}
            >
              <Card.Content style={styles.cardContent}>
                <View style={styles.row}>
                  <Avatar.Icon
                    size={48}
                    icon="robot-outline"
                    style={{ backgroundColor: theme.colors.primaryContainer }}
                    color={theme.colors.primary}
                  />
                  <View style={styles.cardTextContainer}>
                    <Text
                      variant="labelMedium"
                      style={{ color: theme.colors.onSurfaceVariant }}
                    >
                      {t('mcp.profileTitle')}
                    </Text>
                    <Text variant="titleMedium">
                      {mcpStatus?.running ? t('mcp.statusRunning') : t('mcp.statusStopped')}
                    </Text>
                  </View>
                  <IconButton
                    icon="chevron-right"
                    onPress={() => navigation.navigate('McpSettings')}
                  />
                </View>
              </Card.Content>
            </Card>
          </>
        ) : null}

        {/* 11. 日志导出 */}
        {!hideDefaultSettingsEntries && (
          <>
            <View style={styles.sectionSpacer} />
            <Card
              style={[styles.card, { backgroundColor: theme.colors.surface }]}
              mode="elevated"
              onPress={() => navigation.navigate('AppLogs')}
            >
              <Card.Content style={styles.cardContent}>
                <View style={styles.row}>
                  <Avatar.Icon
                    size={48}
                    icon="file-document-outline"
                    style={{ backgroundColor: theme.colors.tertiaryContainer }}
                    color={theme.colors.tertiary}
                  />
                  <View style={styles.cardTextContainer}>
                    <Text
                      variant="labelMedium"
                      style={{ color: theme.colors.onSurfaceVariant }}
                    >
                      {t('log.profileTitle')}
                    </Text>
                    <Text variant="titleMedium">{t('log.profileHint')}</Text>
                  </View>
                  <IconButton icon="chevron-right" onPress={() => navigation.navigate('AppLogs')} />
                </View>
              </Card.Content>
            </Card>
          </>
        )}

        {/* 12. 应用信息 */}
        <View style={styles.sectionSpacer} />
        <Card
          style={[styles.card, { backgroundColor: theme.colors.surface }]}
          mode="elevated"
          onPress={() => navigation.navigate('AppInfo')}
        >
          <Card.Content style={styles.cardContent}>
            <View style={styles.row}>
              <Avatar.Icon
                size={48}
                icon="information-outline"
                style={{ backgroundColor: theme.colors.surfaceVariant }}
                color={theme.colors.onSurfaceVariant}
              />
              <View style={styles.cardTextContainer}>
                <Text
                  variant="labelMedium"
                  style={{ color: theme.colors.onSurfaceVariant }}
                >
                  {t('profile.appInfo')}
                </Text>
                <Text variant="titleMedium">{APP_NAME}</Text>
                {APP_FULL_NAME ? (
                  <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
                    {APP_FULL_NAME}
                  </Text>
                ) : null}
                <View style={styles.appInfoRows}>
                  <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
                    {t('profile.appVersion')}: {APP_VERSION}
                  </Text>
                  <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
                    {t('profile.platform')}: {platformLabel}
                  </Text>
                </View>
              </View>
              <IconButton icon="chevron-right" onPress={() => navigation.navigate('AppInfo')} />
            </View>
          </Card.Content>
        </Card>
        </ListColumn>
      </ScrollView>

      <Snackbar
        visible={snackbarVisible}
        onDismiss={() => setSnackbarVisible(false)}
        duration={2000}
      >
        {t('common.copied')}
      </Snackbar>
    </View>
  );
}

/* ------------------------------------------------------------------ */
/*  样式                                                               */
/* ------------------------------------------------------------------ */

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  content: {
    flex: 1,
    minHeight: 0,
    paddingTop: 16,
  },
  scrollContent: {
    flexGrow: 1,
    paddingBottom: 40,
  },
  card: {
    borderRadius: 12,
    elevation: 2,
  },
  cardContent: {
    paddingVertical: 12,
    paddingHorizontal: 8,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  cardTextContainer: {
    flex: 1,
    marginLeft: 16,
  },
  addressText: {
    fontFamily: 'monospace',
    fontWeight: '700',
  },
  sectionSpacer: {
    height: 12,
  },
  upgradeButton: {
    marginTop: 12,
    borderRadius: 12,
  },
  typeTag: {
    marginLeft: 8,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
  },
  typeTagText: {
    fontSize: 10,
    fontWeight: '700',
  },
  appInfoRows: {
    marginTop: 4,
    gap: 2,
  },
  balanceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 4,
  },
  refreshButton: {
    margin: 0,
    marginLeft: 4,
    padding: 0,
  },
});
