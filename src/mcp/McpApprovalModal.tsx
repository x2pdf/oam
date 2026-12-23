import React, { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import {
  ActivityIndicator,
  Button,
  Divider,
  HelperText,
  Text,
  TextInput,
  useTheme,
} from 'react-native-paper';
import { useTranslation } from 'react-i18next';
import { AppModal } from '../components/AppModal';
import { useModalInsetFrameStyle } from '../theme/surfaces';
import { usePasswordLockRemaining } from '../wallet/WalletSessionContext';
import {
  PAYMENT_PASSWORD_KEYBOARD_TYPE,
  PAYMENT_PASSWORD_MAX_LENGTH,
  validatePaymentPasswordLength,
} from '../wallet/passwordRules';
import {
  approveAndExecuteTask,
  getApprovalQueueSnapshot,
  rejectApprovalTask,
  subscribeApprovalQueue,
} from './approvalStore';

export const McpApprovalModal: React.FC = () => {
  const theme = useTheme();
  const { t } = useTranslation();
  const modalInsetFrameStyle = useModalInsetFrameStyle();

  const snapshot = useSyncExternalStore(
    subscribeApprovalQueue,
    getApprovalQueueSnapshot,
    getApprovalQueueSnapshot,
  );
  const current = snapshot.current;
  const visible = current !== null;
  const executing = current?.status === 'executing';

  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const lockRemainingMs = usePasswordLockRemaining(visible);
  const passwordLocked = lockRemainingMs > 0;
  const lockSeconds = Math.ceil(lockRemainingMs / 1000);

  // Reset local input state whenever the active task changes.
  useEffect(() => {
    setPassword('');
    setShowPassword(false);
    setErrorText(null);
  }, [current?.taskId]);

  const handleReject = useCallback(() => {
    if (!current || executing) return;
    setPassword('');
    setErrorText(null);
    rejectApprovalTask(current.taskId, 'USER_REJECTED');
  }, [current, executing]);

  const handleApprove = useCallback(async () => {
    if (!current || executing || passwordLocked) return;
    if (!password) {
      setErrorText(t('mcp.approval.passwordRequired'));
      return;
    }
    const ruleKey = validatePaymentPasswordLength(password);
    if (ruleKey) {
      setErrorText(t(ruleKey));
      return;
    }

    const pwd = password;
    setPassword('');
    setErrorText(null);

    const res = await approveAndExecuteTask(current.taskId, pwd);
    if (res.outcome === 'invalid_password') {
      setErrorText(t('home.passwordIncorrect'));
    } else if (res.outcome === 'no_keystore') {
      setErrorText(t('send.noPrivateKey'));
    } else if (res.outcome === 'failed') {
      setErrorText(res.message);
    }
  }, [current, executing, passwordLocked, password, t]);

  if (!current) return null;

  const modalTitle =
    snapshot.pendingCount > 1
      ? `${t(current.summary.titleKey)} (1/${snapshot.pendingCount})`
      : t(current.summary.titleKey);

  return (
    <AppModal
      visible={visible}
      title={modalTitle}
      onDismiss={handleReject}
      dismissable={!executing}
    >
      <View
        style={[
          styles.modalBody,
          modalInsetFrameStyle,
        ]}
      >

        <Text
          variant="bodySmall"
          style={[
            styles.banner,
            {
              backgroundColor: theme.colors.secondaryContainer,
              color: theme.colors.onSecondaryContainer,
            },
          ]}
        >
          {t('mcp.approval.passwordIsolationNotice')}
        </Text>

        {current.summary.warningKey ? (
          <Text
            variant="bodySmall"
            style={[
              styles.warningBanner,
              {
                backgroundColor: theme.colors.errorContainer,
                color: theme.colors.onErrorContainer,
              },
            ]}
          >
            {t(current.summary.warningKey)}
          </Text>
        ) : null}

        <ScrollView style={styles.detailsScroll} nestedScrollEnabled>
          {current.summary.rows.map((row, idx) => (
            <View key={`${row.labelKey}-${idx}`} style={styles.detailRow}>
              <Text
                variant="labelSmall"
                style={{ color: theme.colors.onSurfaceVariant }}
              >
                {t(row.labelKey)}
              </Text>
              <Text
                variant="bodyMedium"
                selectable
                style={[
                  row.mono ? styles.mono : undefined,
                  row.highlight ? { color: theme.colors.primary, fontWeight: '600' } : undefined,
                ]}
              >
                {row.value}
              </Text>
            </View>
          ))}

          {current.summary.previewText ? (
            <View style={styles.detailRow}>
              <Text
                variant="labelSmall"
                style={{ color: theme.colors.onSurfaceVariant }}
              >
                {t('mcp.approval.fieldPreview')}
              </Text>
              <Text
                variant="bodySmall"
                selectable
                style={[
                  styles.previewBox,
                  {
                    backgroundColor: theme.colors.surfaceVariant,
                    color: theme.colors.onSurfaceVariant,
                  },
                ]}
              >
                {current.summary.previewText}
              </Text>
            </View>
          ) : null}
        </ScrollView>

        <Divider style={styles.divider} />

        <TextInput
          mode="outlined"
          label={t('mcp.approval.passwordLabel')}
          value={password}
          onChangeText={(val) => {
            setPassword(val);
            if (errorText) setErrorText(null);
          }}
          secureTextEntry={!showPassword}
          keyboardType={PAYMENT_PASSWORD_KEYBOARD_TYPE}
          maxLength={PAYMENT_PASSWORD_MAX_LENGTH}
          editable={!executing && !passwordLocked}
          outlineColor={theme.colors.outline}
          activeOutlineColor={theme.colors.primary}
          onSubmitEditing={() => void handleApprove()}
          right={
            <TextInput.Icon
              icon={showPassword ? 'eye-off-outline' : 'eye-outline'}
              onPress={() => setShowPassword((v) => !v)}
            />
          }
        />

        {passwordLocked ? (
          <HelperText type="error" visible>
            {t('mcp.approval.passwordLocked', { seconds: lockSeconds })}
          </HelperText>
        ) : errorText ? (
          <HelperText type="error" visible>
            {errorText}
          </HelperText>
        ) : null}

        <View style={styles.footerRow}>
          <Button
            mode="outlined"
            disabled={executing}
            onPress={handleReject}
            style={styles.actionBtn}
          >
            {t('mcp.approval.reject')}
          </Button>
          <Button
            mode="contained"
            disabled={executing || passwordLocked}
            onPress={() => void handleApprove()}
            style={styles.actionBtn}
          >
            {executing ? (
              <ActivityIndicator size="small" color={theme.colors.onPrimary} />
            ) : (
              t('mcp.approval.approveAndSign')
            )}
          </Button>
        </View>
      </View>
    </AppModal>
  );
};

const styles = StyleSheet.create({
  modalBody: {
    width: '100%',
  },
  banner: {
    padding: 10,
    borderRadius: 8,
    marginBottom: 10,
  },
  warningBanner: {
    padding: 10,
    borderRadius: 8,
    marginBottom: 10,
  },
  detailsScroll: {
    maxHeight: 240,
  },
  detailRow: {
    marginBottom: 10,
  },
  mono: {
    fontFamily: 'monospace',
  },
  previewBox: {
    padding: 10,
    borderRadius: 8,
    marginTop: 4,
  },
  divider: {
    marginVertical: 12,
  },
  footerRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
    marginTop: 14,
  },
  actionBtn: {
    minWidth: 112,
    borderRadius: 8,
  },
});
