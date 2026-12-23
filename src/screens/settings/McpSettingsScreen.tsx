import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import {
  Button,
  Card,
  Divider,
  HelperText,
  IconButton,
  Snackbar,
  Switch,
  Text,
  TextInput,
  useTheme,
} from 'react-native-paper';
import * as Clipboard from 'expo-clipboard';
import { useTranslation } from 'react-i18next';
import { ListColumn, useListColumnLayout } from '../../theme/layout';
import { scrollFill } from '../../theme/scroll';
import { useMcp } from '../../mcp/McpBridgeProvider';
import {
  clearMcpAuditLog,
  getMcpAuditEntries,
  loadMcpAuditLog,
  subscribeMcpAuditLog,
} from '../../mcp/auditLog';

function formatAuditTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export default function McpSettingsScreen() {
  const theme = useTheme();
  const { t } = useTranslation();
  const { listContentStyle } = useListColumnLayout();
  const {
    supported,
    config,
    status,
    busy,
    error,
    updateConfig,
    regenerateToken,
  } = useMcp();

  const [portInput, setPortInput] = useState(String(config.port));
  const [portError, setPortError] = useState<string | null>(null);
  const [uploadDirsInput, setUploadDirsInput] = useState(
    (config.allowedUploadDirs ?? []).join('\n'),
  );
  const [tokenVisible, setTokenVisible] = useState(false);
  const [snackbar, setSnackbar] = useState<string | null>(null);

  const auditEntries = useSyncExternalStore(
    subscribeMcpAuditLog,
    getMcpAuditEntries,
    getMcpAuditEntries,
  );

  useEffect(() => {
    void loadMcpAuditLog();
  }, []);

  useEffect(() => {
    setPortInput(String(config.port));
  }, [config.port]);

  useEffect(() => {
    setUploadDirsInput((config.allowedUploadDirs ?? []).join('\n'));
  }, [config.allowedUploadDirs]);

  const effectivePort = status?.port ?? config.port;
  const effectiveToken = status?.token || config.token;
  const endpoint = status?.endpoint || `http://127.0.0.1:${effectivePort}/mcp`;
  const outputDir = status?.outputDir || config.outputDir || '~/Downloads/OAM';

  const clientSnippet = useMemo(
    () =>
      JSON.stringify(
        {
          mcpServers: {
            oam: {
              url: endpoint,
              headers: {
                Authorization: `Bearer ${effectiveToken || '<token>'}`,
              },
            },
          },
        },
        null,
        2,
      ),
    [endpoint, effectiveToken],
  );

  const handleCopy = useCallback(
    async (value: string, message: string) => {
      await Clipboard.setStringAsync(value);
      setSnackbar(message);
    },
    [],
  );

  const handleApplyPort = useCallback(async () => {
    const parsed = Number(portInput.trim());
    if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
      setPortError(t('mcp.portInvalid'));
      return;
    }
    setPortError(null);
    await updateConfig({ port: parsed });
    setSnackbar(t('mcp.portUpdated'));
  }, [portInput, t, updateConfig]);

  const handleSaveUploadDirs = useCallback(async () => {
    const dirs = uploadDirsInput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    await updateConfig({ allowedUploadDirs: dirs });
    setSnackbar(t('mcp.uploadDirsUpdated'));
  }, [uploadDirsInput, t, updateConfig]);

  if (!supported) {
    return (
      <ScrollView
        style={[scrollFill, { backgroundColor: theme.colors.background }]}
        contentContainerStyle={[styles.content, listContentStyle]}
      >
        <ListColumn>
          <Card
            style={[styles.card, { backgroundColor: theme.colors.surface }]}
            mode="elevated"
          >
            <Card.Content>
              <Text variant="titleMedium">{t('mcp.desktopOnlyTitle')}</Text>
              <Text
                variant="bodyMedium"
                style={{ color: theme.colors.onSurfaceVariant, marginTop: 8 }}
              >
                {t('mcp.desktopOnlyBody')}
              </Text>
            </Card.Content>
          </Card>
        </ListColumn>
      </ScrollView>
    );
  }

  const running = status?.running ?? false;

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <ScrollView
        style={scrollFill}
        contentContainerStyle={[styles.content, listContentStyle]}
        keyboardShouldPersistTaps="handled"
      >
        <ListColumn>
          {/* 1. 服务开关与状态 */}
          <Card
            style={[styles.card, { backgroundColor: theme.colors.surface }]}
            mode="elevated"
          >
            <Card.Content>
              <View style={styles.switchRow}>
                <View style={styles.switchText}>
                  <Text variant="titleMedium">{t('mcp.enableTitle')}</Text>
                  <Text
                    variant="bodySmall"
                    style={{ color: theme.colors.onSurfaceVariant, marginTop: 2 }}
                  >
                    {running ? t('mcp.statusRunning') : t('mcp.statusStopped')}
                  </Text>
                </View>
                <Switch
                  value={config.enabled}
                  disabled={busy}
                  onValueChange={(val) => void updateConfig({ enabled: val })}
                />
              </View>

              <Text
                variant="bodySmall"
                style={{ color: theme.colors.onSurfaceVariant, marginTop: 8 }}
              >
                {t('mcp.securityNote')}
              </Text>

              {error ? (
                <HelperText type="error" visible style={styles.errorText}>
                  {error}
                </HelperText>
              ) : null}
            </Card.Content>
          </Card>

          {/* 2. 连接信息 */}
          <Card
            style={[styles.card, { backgroundColor: theme.colors.surface }]}
            mode="elevated"
          >
            <Card.Content>
              <Text variant="titleMedium" style={styles.sectionTitle}>
                {t('mcp.connectionTitle')}
              </Text>

              <Text variant="labelMedium" style={{ color: theme.colors.onSurfaceVariant }}>
                {t('mcp.endpointLabel')}
              </Text>
              <View style={styles.inlineRow}>
                <Text variant="bodyMedium" selectable style={styles.monoFlex}>
                  {endpoint}
                </Text>
                <IconButton
                  icon="content-copy"
                  onPress={() => void handleCopy(endpoint, t('common.copied'))}
                />
              </View>

              <Divider style={styles.divider} />

              <Text variant="labelMedium" style={{ color: theme.colors.onSurfaceVariant }}>
                {t('mcp.portLabel')}
              </Text>
              <View style={styles.portRow}>
                <TextInput
                  mode="outlined"
                  dense
                  value={portInput}
                  onChangeText={setPortInput}
                  keyboardType="number-pad"
                  style={styles.portInput}
                  outlineColor={theme.colors.outline}
                  activeOutlineColor={theme.colors.primary}
                  disabled={busy}
                />
                <Button
                  mode="contained"
                  style={styles.button}
                  disabled={busy || portInput.trim() === String(config.port)}
                  onPress={() => void handleApplyPort()}
                >
                  {t('common.save')}
                </Button>
              </View>
              {portError ? (
                <HelperText type="error" visible>
                  {portError}
                </HelperText>
              ) : null}

              <Divider style={styles.divider} />

              <Text variant="labelMedium" style={{ color: theme.colors.onSurfaceVariant }}>
                {t('mcp.tokenLabel')}
              </Text>
              <View style={styles.inlineRow}>
                <Text variant="bodySmall" selectable style={[styles.tokenValue, styles.monoFlex]}>
                  {tokenVisible
                    ? effectiveToken || '-'
                    : effectiveToken
                    ? `${effectiveToken.slice(0, 8)}••••••••••••••••${effectiveToken.slice(-8)}`
                    : '-'}
                </Text>
                <IconButton
                  icon="content-copy"
                  disabled={!effectiveToken}
                  onPress={() => void handleCopy(effectiveToken, t('common.copied'))}
                />
              </View>
              <View style={styles.actionRow}>
                <Button
                  mode="outlined"
                  style={styles.button}
                  onPress={() => setTokenVisible((v) => !v)}
                >
                  {tokenVisible ? t('mcp.hideToken') : t('mcp.showToken')}
                </Button>
                <Button
                  mode="outlined"
                  style={styles.button}
                  disabled={busy}
                  onPress={() =>
                    void regenerateToken().then(() => setSnackbar(t('mcp.tokenRegenerated')))
                  }
                >
                  {t('mcp.regenerateToken')}
                </Button>
              </View>

              <Divider style={styles.divider} />

              <Text variant="labelMedium" style={{ color: theme.colors.onSurfaceVariant }}>
                {t('mcp.outputDirLabel')}
              </Text>
              <Text
                variant="bodySmall"
                selectable
                style={{ color: theme.colors.onSurface, marginTop: 4 }}
              >
                {outputDir}
              </Text>
            </Card.Content>
          </Card>

          {/* 3. 权限分级 */}
          <Card
            style={[styles.card, { backgroundColor: theme.colors.surface }]}
            mode="elevated"
          >
            <Card.Content>
              <Text variant="titleMedium" style={styles.sectionTitle}>
                {t('mcp.permissionsTitle')}
              </Text>

              <View style={styles.switchRow}>
                <View style={styles.switchText}>
                  <Text variant="bodyLarge">{t('mcp.permReadTitle')}</Text>
                  <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
                    {t('mcp.permReadDesc')}
                  </Text>
                </View>
                <Switch
                  value={config.allowRead}
                  disabled={busy}
                  onValueChange={(val) => void updateConfig({ allowRead: val })}
                />
              </View>

              <Divider style={styles.divider} />

              <View style={styles.switchRow}>
                <View style={styles.switchText}>
                  <Text variant="bodyLarge">{t('mcp.permSettingsTitle')}</Text>
                  <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
                    {t('mcp.permSettingsDesc')}
                  </Text>
                </View>
                <Switch
                  value={config.allowSettings}
                  disabled={busy}
                  onValueChange={(val) => void updateConfig({ allowSettings: val })}
                />
              </View>

              <Divider style={styles.divider} />

              <View style={styles.switchRow}>
                <View style={styles.switchText}>
                  <Text variant="bodyLarge">{t('mcp.permExportTitle')}</Text>
                  <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
                    {t('mcp.permExportDesc')}
                  </Text>
                </View>
                <Switch
                  value={config.allowExportAndDownload}
                  disabled={busy}
                  onValueChange={(val) => void updateConfig({ allowExportAndDownload: val })}
                />
              </View>

              <Divider style={styles.divider} />

              <View style={styles.switchRow}>
                <View style={styles.switchText}>
                  <Text variant="bodyLarge">{t('mcp.permWriteTitle')}</Text>
                  <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
                    {t('mcp.permWriteDesc')}
                  </Text>
                </View>
                <Switch
                  value={config.allowWriteApproval}
                  disabled={busy}
                  onValueChange={(val) => void updateConfig({ allowWriteApproval: val })}
                />
              </View>
            </Card.Content>
          </Card>

          {/* 4. 允许上传的本地目录白名单 */}
          <Card
            style={[styles.card, { backgroundColor: theme.colors.surface }]}
            mode="elevated"
          >
            <Card.Content>
              <Text variant="titleMedium" style={styles.sectionTitle}>
                {t('mcp.uploadDirsTitle')}
              </Text>
              <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
                {t('mcp.uploadDirsDesc')}
              </Text>
              <TextInput
                mode="outlined"
                multiline
                numberOfLines={3}
                value={uploadDirsInput}
                onChangeText={setUploadDirsInput}
                placeholder={t('mcp.uploadDirsPlaceholder')}
                style={styles.uploadDirsInput}
                outlineColor={theme.colors.outline}
                activeOutlineColor={theme.colors.primary}
                disabled={busy}
              />
              <View style={styles.actionRow}>
                <Button
                  mode="contained"
                  style={styles.button}
                  disabled={busy}
                  onPress={() => void handleSaveUploadDirs()}
                >
                  {t('common.save')}
                </Button>
                <Button
                  mode="outlined"
                  style={styles.button}
                  disabled={busy || uploadDirsInput.trim().length === 0}
                  onPress={() => {
                    setUploadDirsInput('');
                    void updateConfig({ allowedUploadDirs: [] }).then(() =>
                      setSnackbar(t('mcp.uploadDirsUpdated')),
                    );
                  }}
                >
                  {t('mcp.uploadDirsClear')}
                </Button>
              </View>
            </Card.Content>
          </Card>

          {/* 5. 客户端配置示例 */}
          <Card
            style={[styles.card, { backgroundColor: theme.colors.surface }]}
            mode="elevated"
          >
            <Card.Content>
              <View style={styles.inlineRow}>
                <Text variant="titleMedium">{t('mcp.clientConfigTitle')}</Text>
                <Button
                  mode="outlined"
                  style={styles.button}
                  icon="content-copy"
                  onPress={() => void handleCopy(clientSnippet, t('mcp.snippetCopied'))}
                >
                  {t('mcp.copyConfig')}
                </Button>
              </View>
              <Text
                variant="bodySmall"
                selectable
                style={[
                  styles.codeBlock,
                  {
                    backgroundColor: theme.colors.surfaceVariant,
                    color: theme.colors.onSurfaceVariant,
                  },
                ]}
              >
                {clientSnippet}
              </Text>
            </Card.Content>
          </Card>

          {/* 6. 操作审计日志 */}
          <Card
            style={[styles.card, { backgroundColor: theme.colors.surface }]}
            mode="elevated"
          >
            <Card.Content>
              <View style={styles.inlineRow}>
                <Text variant="titleMedium">
                  {t('mcp.auditTitle')} ({auditEntries.length})
                </Text>
                <Button
                  mode="outlined"
                  style={styles.button}
                  textColor={theme.colors.error}
                  disabled={auditEntries.length === 0}
                  onPress={() =>
                    void clearMcpAuditLog().then(() => setSnackbar(t('mcp.auditCleared')))
                  }
                >
                  {t('mcp.auditClear')}
                </Button>
              </View>
              <Text
                variant="bodySmall"
                style={{ color: theme.colors.onSurfaceVariant, marginTop: 4 }}
              >
                {t('mcp.auditDesc')}
              </Text>

              {auditEntries.length === 0 ? (
                <Text
                  variant="bodySmall"
                  style={{ color: theme.colors.onSurfaceVariant, marginTop: 12 }}
                >
                  {t('mcp.auditEmpty')}
                </Text>
              ) : (
                <View style={styles.auditList}>
                  {auditEntries.slice(0, 20).map((item) => (
                    <View
                      key={item.id}
                      style={[
                        styles.auditItem,
                        { backgroundColor: theme.colors.surfaceVariant },
                      ]}
                    >
                      <View style={styles.auditHeader}>
                        <Text variant="labelMedium" style={styles.monoFlex}>
                          {item.tool}
                        </Text>
                        <Text
                          variant="labelSmall"
                          style={{
                            color:
                              item.outcome === 'error' ||
                              item.outcome === 'failed' ||
                              item.outcome === 'rejected'
                                ? theme.colors.error
                                : theme.colors.primary,
                          }}
                        >
                          {item.outcome} · {item.durationMs}ms
                        </Text>
                      </View>
                      <Text
                        variant="bodySmall"
                        style={{ color: theme.colors.onSurfaceVariant }}
                      >
                        {formatAuditTime(item.timestamp)} | {item.argsSummary}
                      </Text>
                      {item.summary ? (
                        <Text
                          variant="bodySmall"
                          selectable
                          style={{ color: theme.colors.onSurface, marginTop: 2 }}
                        >
                          {item.summary}
                        </Text>
                      ) : null}
                    </View>
                  ))}
                </View>
              )}
            </Card.Content>
          </Card>
        </ListColumn>
      </ScrollView>

      <Snackbar
        visible={snackbar !== null}
        onDismiss={() => setSnackbar(null)}
        duration={2200}
      >
        {snackbar ?? ''}
      </Snackbar>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  content: {
    flexGrow: 1,
    paddingTop: 16,
    paddingBottom: 32,
  },
  card: {
    marginBottom: 14,
    borderRadius: 12,
    elevation: 2,
  },
  button: {
    borderRadius: 8,
  },
  sectionTitle: {
    marginBottom: 12,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  switchText: {
    flex: 1,
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginTop: 4,
  },
  monoFlex: {
    flex: 1,
    fontFamily: 'monospace',
  },
  portRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 6,
  },
  portInput: {
    flex: 1,
  },
  tokenValue: {
    fontFamily: 'monospace',
    marginTop: 6,
  },
  actionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 10,
  },
  divider: {
    marginVertical: 12,
  },
  errorText: {
    paddingHorizontal: 0,
    marginTop: 4,
  },
  codeBlock: {
    fontFamily: 'monospace',
    padding: 12,
    borderRadius: 8,
    marginTop: 10,
  },
  uploadDirsInput: {
    marginTop: 10,
  },
  auditList: {
    marginTop: 10,
    gap: 8,
  },
  auditItem: {
    padding: 10,
    borderRadius: 8,
  },
  auditHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 2,
  },
});
