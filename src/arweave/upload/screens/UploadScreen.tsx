import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, StyleSheet, ScrollView, TouchableOpacity } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Text,
  TextInput,
  Button,
  Card,
  HelperText,
  ActivityIndicator,
  useTheme,
  Snackbar,
  Checkbox,
} from 'react-native-paper';
import { useNavigation } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import * as Clipboard from 'expo-clipboard';
import { scrollFill } from '../../../theme/scroll';
import { ListColumn, useListColumnLayout } from '../../../theme/layout';
import { useModalInsetFrameStyle } from '../../../theme/surfaces';
import { useThemePreference } from '../../../context/ThemeContext';
import { useAppContext } from '../../../context/AppContext';
import { RootStackParamList } from '../../../types';
import { AppModal } from '../../../components/AppModal';
import { unlockArJwk } from '../../wallet/arUnlock';
import { fetchArUsdPrice, arToUsdDisplay } from '../../arPrice';
import { NO_KEYSTORE_ERROR, PASSWORD_LOCKED_ERROR } from '../../../wallet/passwordGuard';
import { usePasswordLockRemaining } from '../../../wallet/WalletSessionContext';
import type { ArweaveJwk } from '../../wallet/jwk';
import { UploadFileType, UPLOAD_FILE_TYPE_TO_MIME } from '../constants';
import { resolveActualUploadFileType } from '../fileTypes';
import { FileTypeSelector } from '../components/FileTypeSelector';
import { PickedFileCard } from '../components/PickedFileCard';
import {
  pickUploadFileFromDocuments,
  pickUploadFileFromGallery,
  PickedUploadFile,
} from '../pickFile';
import {
  getUploadQuote,
  isUploadFeeTooHighError,
  isUploadSubmitError,
  maxAcceptableUploadReward,
  prepareUploadTransaction,
  submitPreparedUpload,
  uploadBase64ToUint8Array,
  verifyPreparedUpload,
  type PreparedUpload,
  type UploadVerificationFailureReason,
} from '../transaction';
import {
  getRetainedPendingUpload,
  setRetainedPendingUpload,
  type PendingUpload,
} from '../pendingUpload';
import { useUploadNetworkStatus } from '../hooks/useUploadNetworkStatus';
import { UploadNetworkStatusCard } from '../components/UploadNetworkStatusCard';
import { UploadPendingCard } from '../components/UploadPendingCard';
import { LocationStripError } from '../../../privacy/sanitizeBase64';
import { validatePaymentPasswordLength, PAYMENT_PASSWORD_MAX_LENGTH, PAYMENT_PASSWORD_KEYBOARD_TYPE } from '../../../wallet/passwordRules';
import {
  elapsedMs,
  errorDetails,
  logUpload,
  logUploadError,
  newUploadSessionId,
} from '../uploadLogger';

type NavProp = NativeStackNavigationProp<RootStackParamList>;

export default function ArweaveUploadScreen() {
  const theme = useTheme();
  const navigation = useNavigation<NavProp>();
  const insets = useSafeAreaInsets();
  const { t } = useTranslation();
  const { fontScale } = useThemePreference();
  const { state } = useAppContext();
  const { listContentStyle } = useListColumnLayout();
  const modalInsetFrameStyle = useModalInsetFrameStyle();

  const arProfile = state.arProfile;

  const [note, setNote] = useState('');
  const [fileType, setFileType] = useState<UploadFileType>('other');
  const [pickedFile, setPickedFile] = useState<PickedUploadFile | null>(null);
  const [useOriginalName, setUseOriginalName] = useState(false);
  const [keepLocation, setKeepLocation] = useState(false);
  const [fileSourceDialogVisible, setFileSourceDialogVisible] = useState(false);
  const [confirmVisible, setConfirmVisible] = useState(false);
  const [cancelConfirmVisible, setCancelConfirmVisible] = useState(false);
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [password, setPassword] = useState('');
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [formatMismatchVisible, setFormatMismatchVisible] = useState(false);
  const [formatMismatchActual, setFormatMismatchActual] = useState<UploadFileType | null>(null);
  const [openConfirmAfterMismatch, setOpenConfirmAfterMismatch] = useState(false);

  const [balanceDisplay, setBalanceDisplay] = useState('—');
  const [feeDisplay, setFeeDisplay] = useState('—');
  const [feeAr, setFeeAr] = useState<string | null>(null);
  const [arUsdPrice, setArUsdPrice] = useState<number | null>(null);
  const [balanceLoading, setBalanceLoading] = useState(false);
  const [feeLoading, setFeeLoading] = useState(false);
  const [feeError, setFeeError] = useState(false);
  const [insufficientBalance, setInsufficientBalance] = useState(false);
  // The fee the user was shown; the signed reward must stay close to it.
  const quotedFeeWinstonRef = useRef<string | null>(null);
  const quoteRequestRef = useRef(0);

  const lockRemainingMs = usePasswordLockRemaining(passwordVisible);
  const passwordLocked = lockRemainingMs > 0;

  const [successVisible, setSuccessVisible] = useState(false);
  const [successTxId, setSuccessTxId] = useState('');
  const [snackbarVisible, setSnackbarVisible] = useState(false);
  const [snackbarMessage, setSnackbarMessage] = useState('');

  // A signed transaction that was not verified complete; repair reuses it.
  const [pendingUpload, setPendingUpload] = useState<PendingUpload | null>(
    () => getRetainedPendingUpload(),
  );
  const [repairVisible, setRepairVisible] = useState(false);
  const [repairLoading, setRepairLoading] = useState(false);
  const [repairError, setRepairError] = useState<string | null>(null);
  const [discardPendingVisible, setDiscardPendingVisible] = useState(false);
  const [uploadStage, setUploadStage] = useState<'idle' | 'submitting' | 'verifying'>('idle');

  const network = useUploadNetworkStatus(loading);
  // The probe already measured the gateways we post to; use its winner so an
  // upload does not default to a high-latency gateway just because it is first
  // in the config list.
  const uploadGateway = network.status.kind === 'ready'
    ? (network.status.result.bestGateway ?? undefined)
    : undefined;

  const hasContent = note.trim().length > 0 || pickedFile !== null;

  const updatePending = useCallback((next: PendingUpload | null) => {
    setRetainedPendingUpload(next);
    setPendingUpload(next);
  }, []);

  const verificationReasonText = useCallback((reason: UploadVerificationFailureReason) => {
    switch (reason) {
      case 'pending': return t('arweave.upload.verificationPending');
      case 'not_found': return t('arweave.upload.verificationNotFound');
      case 'failed': return t('arweave.upload.verificationFailedStatus');
      case 'metadata_mismatch': return t('arweave.upload.verificationMetadataMismatch');
      case 'metadata_unavailable': return t('arweave.upload.verificationMetadataUnavailable');
      case 'data_unavailable': return t('arweave.upload.verificationDataUnavailable');
      case 'size_mismatch': return t('arweave.upload.verificationSizeMismatch');
      case 'hash_mismatch': return t('arweave.upload.verificationHashMismatch');
      default: return t('arweave.upload.uploadFailed');
    }
  }, [t]);

  const finishVerifiedUpload = useCallback((txId: string) => {
    updatePending(null);
    setRepairVisible(false);
    setRepairError(null);
    setLoading(false);
    setUploadStage('idle');
    setPasswordVisible(false);
    setPassword('');
    setSuccessTxId(txId);
    setSuccessVisible(true);
  }, [updatePending]);

  const loadFeeAndBalance = useCallback(async () => {
    if (!arProfile || !pickedFile) return;

    const quoteStarted = Date.now();
    logUpload('quote', 'requesting quote from upload screen', {
      dataSize: keepLocation ? pickedFile.originalSizeBytes : pickedFile.sizeBytes,
      keepLocation,
    });
    const requestId = ++quoteRequestRef.current;
    setBalanceLoading(true);
    setFeeLoading(true);
    setBalanceDisplay('—');
    setFeeDisplay('—');
    setFeeAr(null);
    setFeeError(false);
    setInsufficientBalance(false);
    quotedFeeWinstonRef.current = null;

    try {
      const quote = await getUploadQuote(
        arProfile.address,
        keepLocation ? pickedFile.originalSizeBytes : pickedFile.sizeBytes,
      );
      if (requestId !== quoteRequestRef.current) return;
      setBalanceDisplay(`${quote.balanceAr} ${t('arweave.upload.feeUnit')}`);
      setFeeDisplay(`${quote.feeAr} ${t('arweave.upload.feeUnit')}`);
      setFeeAr(quote.feeAr);
      quotedFeeWinstonRef.current = quote.feeWinston;
      setInsufficientBalance(quote.insufficientBalance);
      logUpload('quote', 'quote applied to upload screen', {
        feeWinston: quote.feeWinston,
        insufficientBalance: quote.insufficientBalance,
        elapsedMs: elapsedMs(quoteStarted),
      });
    } catch (error) {
      logUploadError('quote', 'quote failed on upload screen', {
        ...errorDetails(error),
        elapsedMs: elapsedMs(quoteStarted),
      });
      if (requestId !== quoteRequestRef.current) return;
      setFeeError(true);
      setBalanceDisplay('—');
      setFeeDisplay('—');
    } finally {
      if (requestId === quoteRequestRef.current) {
        setBalanceLoading(false);
        setFeeLoading(false);
      }
    }
  }, [arProfile, pickedFile, keepLocation, t]);

  useEffect(() => {
    if (confirmVisible) {
      void loadFeeAndBalance();
    }
    return () => { quoteRequestRef.current++; };
  }, [confirmVisible, loadFeeAndBalance]);

  // Market data is optional: a slow/failed quote must never hold up the AR fee.
  useEffect(() => {
    if (!confirmVisible) return;
    let cancelled = false;
    setArUsdPrice(null);
    void fetchArUsdPrice().then((price) => {
      if (!cancelled) setArUsdPrice(price);
    });
    return () => { cancelled = true; };
  }, [confirmVisible]);

  const openConfirm = useCallback(() => {
    quotedFeeWinstonRef.current = null;
    setFeeAr(null);
    setArUsdPrice(null);
    setFeeDisplay('—');
    setBalanceDisplay('—');
    setFeeLoading(true);
    setBalanceLoading(true);
    setConfirmVisible(true);
  }, []);

  const applyPickedFile = useCallback((file: PickedUploadFile) => {
    setPickedFile(file);
    setUseOriginalName(false);
    setKeepLocation(false);
    setFileType(file.fileType);
  }, []);

  const showFormatMismatch = useCallback((actualType: UploadFileType, thenOpenConfirm: boolean) => {
    setFormatMismatchActual(actualType);
    setOpenConfirmAfterMismatch(thenOpenConfirm);
    setFormatMismatchVisible(true);
  }, []);

  const dismissFormatMismatch = useCallback(() => {
    setFormatMismatchVisible(false);
    const shouldOpenConfirm = openConfirmAfterMismatch;
    setOpenConfirmAfterMismatch(false);
    setFormatMismatchActual(null);
    if (shouldOpenConfirm) {
      openConfirm();
    }
  }, [openConfirmAfterMismatch, openConfirm]);

  const handleFileTypeChange = useCallback((nextType: UploadFileType) => {
    setFileType(nextType);
    if (!pickedFile) return;
    const actualType = resolveActualUploadFileType(pickedFile);
    if (nextType !== actualType) {
      showFormatMismatch(actualType, false);
    }
  }, [pickedFile, showFormatMismatch]);

  const pickFromSource = useCallback(async (source: 'gallery' | 'documents') => {
    setFileSourceDialogVisible(false);
    try {
      const file = source === 'gallery'
        ? await pickUploadFileFromGallery()
        : await pickUploadFileFromDocuments();
      if (file) {
        logUpload('pick', 'file selected', {
          source,
          fileType: file.fileType,
          mimeType: file.mimeType,
          sizeBytes: file.sizeBytes,
          originalSizeBytes: file.originalSizeBytes,
          locationRemoved: file.sizeBytes !== file.originalSizeBytes,
        });
        applyPickedFile(file);
      }
    } catch (error) {
      logUploadError('pick', 'file selection failed', { source, ...errorDetails(error) });
      console.error('File pick error:', error);
      setSnackbarMessage(
        error instanceof LocationStripError
          ? t('arweave.upload.privacyStripFailed')
          : t('arweave.upload.pickFailed'),
      );
      setSnackbarVisible(true);
    }
  }, [applyPickedFile, t]);

  const handleUploadPress = useCallback(() => {
    if (pendingUpload) {
      setRepairError(null);
      setRepairVisible(true);
      return;
    }
    if (!pickedFile) {
      setSnackbarMessage(t('arweave.upload.noFile'));
      setSnackbarVisible(true);
      return;
    }
    const actualType = resolveActualUploadFileType(pickedFile);
    if (fileType !== actualType) {
      showFormatMismatch(actualType, true);
      return;
    }
    openConfirm();
  }, [pendingUpload, pickedFile, fileType, showFormatMismatch, openConfirm, t]);

  const startPasswordInput = useCallback(() => {
    if (!quotedFeeWinstonRef.current || insufficientBalance || feeLoading || balanceLoading || feeError) return;
    setConfirmVisible(false);
    setPasswordError(null);
    setPasswordVisible(true);
  }, [insufficientBalance, feeLoading, balanceLoading, feeError]);

  const uploadFileName = pickedFile
    ? (useOriginalName ? pickedFile.fileName : pickedFile.genericFileName)
    : '';

  const executeUpload = useCallback(async () => {
    if (passwordLocked) return;
    if (!password) {
      setPasswordError(t('arweave.upload.passwordRequired'));
      return;
    }
    const lengthRuleKey = validatePaymentPasswordLength(password);
    if (lengthRuleKey) {
      setPasswordError(t(lengthRuleKey));
      return;
    }
    if (!pickedFile || !arProfile) return;
    const quotedFee = quotedFeeWinstonRef.current;
    if (!quotedFee) {
      setPasswordError(t('arweave.upload.feeEstimateFailed'));
      return;
    }

    setLoading(true);
    setPasswordError(null);

    const sessionId = newUploadSessionId();
    const uploadStarted = Date.now();
    logUpload(sessionId, 'upload flow started', {
      fileName: uploadFileName,
      fileType,
      dataSize: keepLocation ? pickedFile.originalSizeBytes : pickedFile.sizeBytes,
      keepLocation,
      hasNote: note.trim().length > 0,
    });

    let jwk: ArweaveJwk;
    try {
      jwk = await unlockArJwk(password);
    } catch (error: any) {
      logUploadError(sessionId, 'wallet unlock failed', {
        name: error?.name,
        elapsedMs: elapsedMs(uploadStarted),
      });
      setLoading(false);
      setPassword('');
      if (error?.name === NO_KEYSTORE_ERROR) {
        setPasswordError(t('arweave.upload.noKeystore'));
      } else if (error?.name !== PASSWORD_LOCKED_ERROR) {
        // A locked-out attempt is reported by the lock countdown under the field.
        setPasswordError(t('arweave.upload.wrongPassword'));
      }
      return;
    }

    let prepared: PreparedUpload;
    try {
      const data = uploadBase64ToUint8Array(
        keepLocation ? pickedFile.originalBase64 : pickedFile.base64,
        sessionId,
      );
      const tags: { name: string; value: string }[] = [
        { name: 'Content-Type', value: UPLOAD_FILE_TYPE_TO_MIME[fileType] },
        { name: 'File-Name', value: uploadFileName },
      ];
      const trimmedNote = note.trim();
      if (trimmedNote) {
        tags.push({ name: 'Note', value: trimmedNote });
      }

      prepared = await prepareUploadTransaction(
        jwk,
        data,
        tags,
        maxAcceptableUploadReward(quotedFee),
        sessionId,
      );
      logUpload(sessionId, 'upload prepared', {
        txId: prepared.id,
        dataSize: prepared.dataSize,
        elapsedMs: elapsedMs(uploadStarted),
      });
    } catch (error) {
      logUploadError(sessionId, 'upload preparation failed', {
        ...errorDetails(error),
        elapsedMs: elapsedMs(uploadStarted),
      });
      console.error('Upload prepare error:', error);
      setLoading(false);
      setUploadStage('idle');
      setPasswordError(
        isUploadFeeTooHighError(error)
          ? t('arweave.upload.feeTooHigh')
          : t('arweave.upload.uploadFailed'),
      );
      return;
    }

    let submitted = false;
    let submittedGateway: string | undefined;
    try {
      setUploadStage('submitting');
      const { gateway } = await submitPreparedUpload(prepared, sessionId, uploadGateway);
      submitted = true;
      submittedGateway = gateway;
      setUploadStage('verifying');
      const verification = await verifyPreparedUpload(prepared, {
        preferredGateway: gateway,
        sessionId,
      });
      if (verification.verified) {
        logUpload(sessionId, 'upload verified successfully', {
          txId: prepared.id,
          gateway: verification.gateway,
          totalElapsedMs: elapsedMs(uploadStarted),
        });
        finishVerifiedUpload(prepared.id);
        return;
      }
      logUploadError(sessionId, 'upload left pending after failed verification', {
        txId: prepared.id,
        reason: verification.reason,
        gateway: verification.gateway,
        totalElapsedMs: elapsedMs(uploadStarted),
      });
      updatePending({ prepared, label: uploadFileName, submitted, submittedGateway });
      setRepairError(t('arweave.upload.verificationFailed', {
        reason: verificationReasonText(verification.reason),
      }));
    } catch (error) {
      logUploadError(sessionId, 'upload submit/verify threw', {
        ...errorDetails(error),
        isSubmitError: isUploadSubmitError(error),
        totalElapsedMs: elapsedMs(uploadStarted),
      });
      console.error('Upload submit/verify error:', error);
      updatePending({ prepared, label: uploadFileName, submitted });
      setRepairError(isUploadSubmitError(error) ? null : t('arweave.upload.uploadFailed'));
    }

    setLoading(false);
    setUploadStage('idle');
    setPasswordVisible(false);
    setPassword('');
    setRepairVisible(true);
  }, [
    passwordLocked, password, pickedFile, arProfile, fileType, note, uploadFileName, keepLocation,
    uploadGateway, t, finishVerifiedUpload, updatePending, verificationReasonText,
  ]);

  const continuePendingUpload = useCallback(async () => {
    const pending = pendingUpload;
    if (!pending || repairLoading) return;

    const sessionId = newUploadSessionId('repair');
    const repairStarted = Date.now();
    let submitted = pending.submitted;
    let submittedGateway = pending.submittedGateway;
    logUpload(sessionId, 'repair started', {
      txId: pending.prepared.id,
      previouslySubmitted: submitted,
      rePosting: !submitted,
      dataSize: pending.prepared.dataSize,
    });
    setRepairLoading(true);
    setRepairError(null);
    try {
      if (!submitted) {
        // Nothing accepted the tx yet: re-post the exact same signed bytes.
        const { gateway } = await submitPreparedUpload(pending.prepared, sessionId, uploadGateway);
        submitted = true;
        submittedGateway = gateway;
      } else {
        // The tx was already accepted. Re-posting would upload the whole file
        // again and burn minutes; just keep polling the same transaction.
        logUpload(sessionId, 'repair skips resubmit; continuing verification', {
          txId: pending.prepared.id,
          gateway: submittedGateway ?? null,
        });
      }
      const verification = await verifyPreparedUpload(pending.prepared, {
        preferredGateway: submittedGateway,
        sessionId,
      });
      if (verification.verified) {
        logUpload(sessionId, 'repair verified successfully', {
          txId: pending.prepared.id,
          gateway: verification.gateway,
          elapsedMs: elapsedMs(repairStarted),
        });
        finishVerifiedUpload(pending.prepared.id);
        return;
      }
      logUploadError(sessionId, 'repair verification failed', {
        txId: pending.prepared.id,
        reason: verification.reason,
        elapsedMs: elapsedMs(repairStarted),
      });
      updatePending({ ...pending, submitted, submittedGateway });
      setRepairError(t('arweave.upload.verificationFailed', {
        reason: verificationReasonText(verification.reason),
      }));
    } catch (error) {
      logUploadError(sessionId, 'repair threw', {
        txId: pending.prepared.id,
        ...errorDetails(error),
        elapsedMs: elapsedMs(repairStarted),
      });
      console.error('Upload repair error:', error);
      updatePending({ ...pending, submitted, submittedGateway });
      setRepairError(t('arweave.upload.repairFailed'));
    } finally {
      setRepairLoading(false);
    }
  }, [pendingUpload, repairLoading, uploadGateway, finishVerifiedUpload, updatePending, verificationReasonText, t]);

  const confirmDiscardPending = useCallback(() => {
    if (pendingUpload) {
      logUpload('pending', 'discarded incomplete upload', {
        txId: pendingUpload.prepared.id,
        submitted: pendingUpload.submitted,
      });
    }
    updatePending(null);
    setRepairVisible(false);
    setRepairError(null);
    setDiscardPendingVisible(false);
  }, [pendingUpload, updatePending]);

  const handleCancel = useCallback(() => {
    if (hasContent) {
      setCancelConfirmVisible(true);
      return;
    }
    navigation.goBack();
  }, [hasContent, navigation]);

  const canConfirmUpload = feeAr !== null && !insufficientBalance && !feeLoading && !balanceLoading && !feeError;
  const feeUsdText = arToUsdDisplay(feeAr, arUsdPrice);

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <ScrollView
        style={scrollFill}
        contentContainerStyle={[styles.content, listContentStyle, { paddingBottom: insets.bottom + 20 }]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <ListColumn>
          <UploadNetworkStatusCard
            status={network.status}
            refreshing={network.refreshing}
            onRefresh={network.refresh}
          />

          <Text variant="labelLarge" style={[styles.fieldLabel, { color: theme.colors.onSurface }]}>
            {t('arweave.upload.noteLabel')}
          </Text>
          <TextInput
            mode="outlined"
            placeholder={t('arweave.upload.notePlaceholder')}
            value={note}
            onChangeText={setNote}
            multiline
            numberOfLines={4}
            blurOnSubmit={false}
            scrollEnabled
            style={styles.textArea}
            contentStyle={[styles.textAreaContent, { color: theme.colors.onSurface }]}
            outlineColor={theme.colors.outline}
            activeOutlineColor={theme.colors.primary}
          />

          <Card
            mode="outlined"
            style={[styles.fileSectionCard, { backgroundColor: theme.colors.surface }]}
          >
            <Card.Content style={styles.fileSectionContent}>
              <Text
                variant="titleSmall"
                style={[styles.fileSectionTitle, { color: theme.colors.onSurface }]}
              >
                {t('arweave.upload.fileSectionTitle')}
              </Text>

              <FileTypeSelector value={fileType} onChange={handleFileTypeChange} />

              <Button
                mode="contained-tonal"
                icon="file-upload-outline"
                onPress={() => setFileSourceDialogVisible(true)}
                style={styles.selectFileButton}
              >
                {t('arweave.upload.selectFile')}
              </Button>

              {pickedFile ? (
                <PickedFileCard
                  file={pickedFile}
                  displayName={uploadFileName}
                  onRemove={() => setPickedFile(null)}
                />
              ) : null}
              {pickedFile ? (
                <>
                  <TouchableOpacity
                    style={styles.nameOption}
                    onPress={() => setUseOriginalName((v) => !v)}
                    activeOpacity={0.7}
                  >
                    <View style={styles.checkboxBox}>
                      <View style={styles.checkboxInner}>
                        <Checkbox.Android
                          status={useOriginalName ? 'checked' : 'unchecked'}
                          onPress={() => setUseOriginalName((v) => !v)}
                          uncheckedColor={theme.colors.outline}
                        />
                      </View>
                    </View>
                    <Text variant="labelSmall" style={styles.checkboxLabel}>
                      {t('arweave.upload.useOriginalName')}
                    </Text>
                  </TouchableOpacity>
                  <HelperText type="info" visible>
                    {t('arweave.upload.originalNameHint')}
                  </HelperText>
                  <TouchableOpacity
                    style={styles.nameOption}
                    onPress={() => setKeepLocation((v) => !v)}
                    activeOpacity={0.7}
                  >
                    <View style={styles.checkboxBox}>
                      <View style={styles.checkboxInner}>
                        <Checkbox.Android
                          status={keepLocation ? 'checked' : 'unchecked'}
                          onPress={() => setKeepLocation((v) => !v)}
                          uncheckedColor={theme.colors.outline}
                        />
                      </View>
                    </View>
                    <Text variant="labelSmall" style={styles.checkboxLabel}>
                      {t('arweave.upload.keepLocation')}
                    </Text>
                  </TouchableOpacity>
                  <HelperText type="info" visible>
                    {t('arweave.upload.keepLocationHint')}
                  </HelperText>
                </>
              ) : null}
            </Card.Content>
          </Card>
          {pendingUpload ? (
            <UploadPendingCard
              pending={pendingUpload}
              onContinue={() => {
                setRepairError(null);
                setRepairVisible(true);
              }}
              onDiscard={() => setDiscardPendingVisible(true)}
            />
          ) : null}

          <View style={styles.buttonGroup}>
            <Button
              mode="contained"
              onPress={handleUploadPress}
              style={styles.button}
              buttonColor={theme.colors.primary}
              contentStyle={styles.buttonContent}
            >
              {pendingUpload
                ? t('arweave.upload.pendingContinue')
                : t('arweave.upload.uploadButton')}
            </Button>
            <Button
              mode="outlined"
              onPress={handleCancel}
              style={styles.button}
              contentStyle={styles.buttonContent}
            >
              {t('arweave.upload.cancelButton')}
            </Button>
          </View>

          <View style={styles.disclaimers}>
            <HelperText type="info" visible>
              {t('arweave.upload.selectFileHint')}
            </HelperText>
            <HelperText type="info" visible>
              {t('arweave.upload.fileSizeHint')}
            </HelperText>
            <HelperText type="info" visible>
              {t('arweave.upload.feeDisclaimer')}
            </HelperText>
            <HelperText type="info" visible>
              {t('arweave.upload.submitDisclaimer')}
            </HelperText>
            <HelperText type="info" visible>
              {t('arweave.upload.privacyNotice')}
            </HelperText>
            <HelperText type="info" visible>
              {t('arweave.upload.safetyTip')}
            </HelperText>
          </View>
        </ListColumn>
      </ScrollView>

      <AppModal
        visible={fileSourceDialogVisible}
        onDismiss={() => setFileSourceDialogVisible(false)}
        title={t('arweave.upload.pickSourceTitle')}
      >
        <Button
          mode="outlined"
          icon="image"
          onPress={() => { void pickFromSource('gallery'); }}
          style={styles.sourceButton}
        >
          {t('arweave.upload.pickFromGallery')}
        </Button>
        <Button
          mode="outlined"
          icon="folder-open-outline"
          onPress={() => { void pickFromSource('documents'); }}
          style={styles.sourceButton}
        >
          {t('arweave.upload.pickFromFiles')}
        </Button>
      </AppModal>

      <AppModal
        visible={formatMismatchVisible}
        onDismiss={dismissFormatMismatch}
        title={t('arweave.upload.formatMismatchTitle')}
        actions={[
          {
            label: t('common.ok'),
            onPress: dismissFormatMismatch,
          },
        ]}
      >
        <Text style={{ color: theme.colors.onSurface, fontSize: Math.round(14 * fontScale) }}>
          {t('arweave.upload.formatMismatchMsg', {
            selected: t(`arweave.upload.fileType.${fileType}`),
            actual: formatMismatchActual
              ? t(`arweave.upload.fileType.${formatMismatchActual}`)
              : '—',
          })}
        </Text>
      </AppModal>

      <AppModal
        visible={confirmVisible}
        onDismiss={() => setConfirmVisible(false)}
        title={t('arweave.upload.confirmTitle')}
        scrollable
        actions={[
          { label: t('common.cancel'), onPress: () => setConfirmVisible(false) },
          {
            label: t('arweave.upload.confirmButton'),
            onPress: startPasswordInput,
            disabled: !canConfirmUpload,
          },
        ]}
      >
        <View style={[modalInsetFrameStyle, styles.confirmFrame]}>
          <Text style={[styles.confirmLabel, { fontSize: Math.round(13 * fontScale) }]}>
            {t('arweave.upload.confirmFile')}
          </Text>
          <Text style={[styles.confirmValue, { fontSize: Math.round(14 * fontScale) }]}>
            {uploadFileName || '—'}
          </Text>
        </View>

        <View style={[modalInsetFrameStyle, styles.confirmFrame]}>
          <Text style={[styles.confirmLabel, { fontSize: Math.round(13 * fontScale) }]}>
            {t('arweave.upload.fileTypeLabel')}
          </Text>
          <Text style={[styles.confirmValue, { fontSize: Math.round(14 * fontScale) }]}>
            {t(`arweave.upload.fileType.${fileType}`)}
          </Text>
        </View>

        <View style={[modalInsetFrameStyle, styles.confirmFrame]}>
          <Text style={[styles.confirmLabel, { fontSize: Math.round(13 * fontScale) }]}>
            {t('arweave.upload.noteLabel')}
          </Text>
          <Text style={[styles.confirmValue, { fontSize: Math.round(14 * fontScale) }]}>
            {note.trim() || t('arweave.upload.noNote')}
          </Text>
        </View>

        <View style={[modalInsetFrameStyle, styles.confirmFrame]}>
          <Text style={[styles.confirmLabel, { fontSize: Math.round(13 * fontScale) }]}>
            {t('arweave.upload.balanceLabel')}
          </Text>
          <View style={styles.feeRow}>
            {balanceLoading && <ActivityIndicator size="small" style={styles.feeSpinner} />}
            <Text style={[styles.confirmValue, { fontSize: Math.round(14 * fontScale) }]}>
              {balanceDisplay}
            </Text>
          </View>
        </View>

        <View style={[modalInsetFrameStyle, styles.confirmFrame]}>
          <Text style={[styles.confirmLabel, { fontSize: Math.round(13 * fontScale) }]}>
            {t('arweave.upload.confirmFee')}
          </Text>
          <View style={styles.feeRow}>
            {feeLoading && <ActivityIndicator size="small" style={styles.feeSpinner} />}
            <Text style={[styles.confirmValue, { fontSize: Math.round(14 * fontScale) }]}>
              {feeDisplay}
            </Text>
          </View>
          {feeUsdText && (
            <Text style={{ color: theme.colors.onSurfaceVariant, fontSize: Math.round(12 * fontScale), marginTop: 2 }}>
              {t('arweave.upload.feeUsdEstimate', { usd: feeUsdText })}
            </Text>
          )}
        </View>

        {insufficientBalance && (
          <View style={[modalInsetFrameStyle, styles.confirmFrame]}>
            <Text style={[styles.confirmWarning, { color: theme.colors.error, fontSize: Math.round(13 * fontScale) }]}>
              {t('arweave.upload.insufficientBalance')}
            </Text>
          </View>
        )}

        {feeError && !feeLoading && (
          <View style={[modalInsetFrameStyle, styles.confirmFrame]}>
            <Text style={[styles.confirmWarning, { color: theme.colors.error, fontSize: Math.round(13 * fontScale) }]}>
              {t('arweave.upload.feeEstimateFailed')}
            </Text>
            <Button mode="outlined" compact onPress={() => { void loadFeeAndBalance(); }} style={styles.feeRetryButton}>
              {t('arweave.upload.feeRetry')}
            </Button>
          </View>
        )}

        <View style={[modalInsetFrameStyle, styles.confirmFrame]}>
          <Text style={[styles.feeDisclaimer, { color: theme.colors.error, fontSize: Math.round(13 * fontScale) }]}>
            {t('arweave.upload.feeDisclaimer')}
          </Text>
        </View>

        <View style={[modalInsetFrameStyle, styles.confirmFrame]}>
          <Text style={[styles.feeDisclaimer, { color: theme.colors.error, fontSize: Math.round(13 * fontScale) }]}>
            {t('arweave.upload.submitDisclaimer')}
          </Text>
        </View>

        <View style={[modalInsetFrameStyle, styles.confirmFrame]}>
          <Text style={[styles.safetyTip, { color: theme.colors.onSurfaceVariant, fontSize: Math.round(12 * fontScale) }]}>
            {t('arweave.upload.safetyTip')}
          </Text>
        </View>
      </AppModal>

      <AppModal
        visible={passwordVisible}
        onDismiss={() => {
          if (!loading) {
            setPasswordVisible(false);
            setPassword('');
            setPasswordError(null);
          }
        }}
        dismissable={!loading}
        title={t('arweave.upload.passwordTitle')}
        actions={[
          {
            label: t('common.cancel'),
            disabled: loading,
            onPress: () => {
              setPasswordVisible(false);
              setPassword('');
              setPasswordError(null);
            },
          },
          {
            label: t('common.ok'),
            onPress: () => { void executeUpload(); },
            loading,
            disabled: loading || passwordLocked,
          },
        ]}
      >
        <TextInput
          mode="outlined"
          label={t('arweave.upload.passwordLabel')}
          secureTextEntry
          keyboardType={PAYMENT_PASSWORD_KEYBOARD_TYPE}
          autoCapitalize="none"
          autoCorrect={false}
          maxLength={PAYMENT_PASSWORD_MAX_LENGTH}
          value={password}
          onChangeText={(value) => {
            setPassword(value);
            if (passwordError) setPasswordError(null);
          }}
          autoFocus
          disabled={loading || passwordLocked}
          error={!!passwordError || passwordLocked}
          outlineColor={theme.colors.outline}
          activeOutlineColor={theme.colors.primary}
        />
        {passwordLocked ? (
          <HelperText type="error" visible>
            {t('home.passwordLocked', { seconds: Math.ceil(lockRemainingMs / 1000) })}
          </HelperText>
        ) : passwordError ? (
          <HelperText type="error" visible>
            {passwordError}
          </HelperText>
        ) : null}
        {loading && uploadStage === 'verifying' ? (
          <HelperText type="info" visible>
            {t('arweave.upload.verifying')}
          </HelperText>
        ) : null}
      </AppModal>

      <AppModal
        visible={cancelConfirmVisible}
        onDismiss={() => setCancelConfirmVisible(false)}
        title={t('arweave.upload.cancelConfirmTitle')}
        actions={[
          {
            label: t('arweave.upload.discardChanges'),
            onPress: () => {
              setCancelConfirmVisible(false);
              navigation.goBack();
            },
            mode: 'outlined',
          },
          {
            label: t('arweave.upload.continueEdit'),
            onPress: () => setCancelConfirmVisible(false),
          },
        ]}
      >
        <Text>{t('arweave.upload.cancelConfirmMsg')}</Text>
      </AppModal>

      <AppModal
        visible={successVisible}
        onDismiss={() => {
          setSuccessVisible(false);
          navigation.goBack();
        }}
        title={t('arweave.upload.verifiedSuccess')}
        actions={[
          {
            label: t('common.copy'),
            onPress: async () => {
              await Clipboard.setStringAsync(successTxId);
              setSnackbarMessage(t('common.copied'));
              setSnackbarVisible(true);
            },
          },
          {
            label: t('common.ok'),
            onPress: () => {
              setSuccessVisible(false);
              navigation.goBack();
            },
          },
        ]}
      >
        <Text variant="bodyMedium" style={styles.dialogBody} selectable>
          {t('arweave.upload.txId', { id: successTxId })}
        </Text>
        <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, marginTop: 8 }}>
          {t('arweave.upload.verifiedHint')}
        </Text>
      </AppModal>

      {pendingUpload ? (
        <AppModal
          visible={repairVisible}
          onDismiss={() => {
            if (!repairLoading) setRepairVisible(false);
          }}
          dismissable={!repairLoading}
          title={t('arweave.upload.repairTitle')}
          actions={[
            {
              label: t('arweave.upload.pendingDiscard'),
              mode: 'outlined',
              disabled: repairLoading,
              onPress: () => setDiscardPendingVisible(true),
            },
            {
              label: t('arweave.upload.pendingContinue'),
              onPress: () => { void continuePendingUpload(); },
              loading: repairLoading,
              disabled: repairLoading,
            },
          ]}
        >
          <Text variant="bodyMedium" style={{ color: theme.colors.onSurface, lineHeight: 20 }}>
            {pendingUpload.submitted
              ? t('arweave.upload.pendingSubmittedBody')
              : t('arweave.upload.pendingNotSubmittedBody')}
          </Text>
          <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, marginTop: 8, lineHeight: 18 }}>
            {t('arweave.upload.pendingKeep')}
          </Text>
          <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, marginTop: 8 }} selectable>
            {t('arweave.upload.pendingTxId', { id: pendingUpload.prepared.id })}
          </Text>
          <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, marginTop: 4 }}>
            {t('arweave.upload.pendingContent', { name: pendingUpload.label })}
          </Text>
          {repairError ? (
            <HelperText type="error" visible>
              {repairError}
            </HelperText>
          ) : null}
        </AppModal>
      ) : null}

      <AppModal
        visible={discardPendingVisible}
        onDismiss={() => setDiscardPendingVisible(false)}
        title={t('arweave.upload.discardPendingTitle')}
        actions={[
          {
            label: t('common.cancel'),
            onPress: () => setDiscardPendingVisible(false),
          },
          {
            label: t('arweave.upload.pendingDiscard'),
            onPress: confirmDiscardPending,
            mode: 'outlined',
          },
        ]}
      >
        <Text variant="bodyMedium" style={{ color: theme.colors.onSurface, lineHeight: 20 }}>
          {t('arweave.upload.discardPendingMsg')}
        </Text>
      </AppModal>

      <Snackbar
        visible={snackbarVisible}
        onDismiss={() => setSnackbarVisible(false)}
        duration={3000}
      >
        {snackbarMessage}
      </Snackbar>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  content: { padding: 16, paddingBottom: 40 },
  fieldLabel: { marginBottom: 6, fontWeight: '600' },
  textArea: { minHeight: 120, marginBottom: 16 },
  textAreaContent: { minHeight: 96, textAlignVertical: 'top', paddingTop: 8 },
  nameOption: { flexDirection: 'row', alignItems: 'center' },
  checkboxBox: { width: 28, height: 28, alignItems: 'center', justifyContent: 'center' },
  checkboxInner: { transform: [{ scale: 0.75 }] },
  checkboxLabel: { textAlign: 'left', fontSize: 12 },
  fileSectionCard: { borderRadius: 12 },
  fileSectionContent: { paddingVertical: 16 },
  fileSectionTitle: { marginBottom: 12, fontWeight: '600' },
  selectFileButton: { marginTop: 4, borderRadius: 8, minHeight: 52 },
  sourceButton: { marginTop: 8, borderRadius: 8 },
  buttonGroup: { marginTop: 40, gap: 12 },
  disclaimers: { marginTop: 40 },
  button: { borderRadius: 8 },
  buttonContent: { paddingVertical: 6 },
  confirmFrame: {
    paddingVertical: 8,
    paddingHorizontal: 12,
    marginBottom: 12,
  },
  confirmLabel: { fontWeight: '600', marginBottom: 4 },
  confirmValue: {},
  confirmWarning: { lineHeight: 18 },
  feeRow: { flexDirection: 'row', alignItems: 'center' },
  feeSpinner: { marginRight: 8 },
  feeRetryButton: { marginTop: 8, alignSelf: 'flex-start' },
  feeDisclaimer: { lineHeight: 18 },
  safetyTip: { lineHeight: 17 },
  dialogBody: { lineHeight: 22 },
});
