import AsyncStorage from '@react-native-async-storage/async-storage';
import { isAddress } from 'ethers';
import i18n, { LANGUAGE_KEY } from '../i18n';
import { cacheService } from '../datasource/cacheService';
import { dataSourceManager } from '../datasource/DataSourceManager';
import {
  ALL_SEARCH_MEDIA_TYPES,
  searchLocalMessages,
  type SearchMediaType,
} from '../datasource/messageSearch';
import {
  filterFollowedWithInput,
  mapToInputDataItem,
  mapTransactionsToMessages,
} from '../datasource/transactionMapper';
import { applyDisplayPipeline, markAllRaw } from '../display';
import { fetchOwnerTransactions } from '../arweave/list/api/graphql';
import { mapTransactionToListItem } from '../arweave/list/mapToListItem';
import { BLACK_HOLE_ADDRESS, shortenAddress } from '../utils/address';
import type { HomeTabId } from '../constants';
import type { ThemeMode } from '../context/ThemeContext';
import type { InputDataItem, Subscription } from '../types';
import type { ApprovalSummary, McpConfig } from './types';
import { downloadArweaveFileToOutput } from './arweaveDownload';
import {
  exportMessagesPdfToOutput,
  validatePdfExportRequest,
} from './pdfExportService';
import {
  executePreparedOamSend,
  prepareOamSend,
  type SendAttachmentInput,
} from './sendDataService';
import {
  executePreparedArweaveUpload,
  prepareArweaveUpload,
} from './arweaveUploadService';
import {
  enqueueApprovalTask,
  getApprovalPublicState,
  waitForApprovalTask,
} from './approvalStore';

export interface McpRuntimeDeps {
  getConfig: () => McpConfig;
  getProfile: () => Subscription | null;
  getArProfile: () => Subscription | null;
  getSubscriptions: () => Subscription[];
  getFavoriteCount: () => number;
  getDraftCount: () => number;
  getThemeMode: () => ThemeMode;
  setThemeMode: (mode: ThemeMode) => Promise<void>;
  getFontScale: () => number;
  setFontScale: (scale: number) => Promise<void>;
}

function formatTimestamp(timestamp: number): string {
  const date = new Date(timestamp * 1000);
  const Y = date.getFullYear();
  const M = String(date.getMonth() + 1).padStart(2, '0');
  const D = String(date.getDate()).padStart(2, '0');
  const h = String(date.getHours()).padStart(2, '0');
  const m = String(date.getMinutes()).padStart(2, '0');
  const s = String(date.getSeconds()).padStart(2, '0');
  return `${Y}-${M}-${D} ${h}:${m}:${s}`;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function summarizeItem(item: InputDataItem) {
  return {
    id: item.id,
    from: item.from ?? item.address,
    to: item.to ?? '',
    timestamp: item.timestamp,
    lastActive: item.lastActive,
    contentKind: item.contentKind ?? 'RAW',
    textContent: item.textContent ?? item.description ?? '',
    oampItems: item.oampItems?.map((ci) => {
      if (ci.type === 'image') {
        return {
          type: 'image',
          alt: ci.alt ?? '',
          dataLength: ci.data.length,
        };
      }
      return ci;
    }),
  };
}

async function runDisplayPipeline(
  items: InputDataItem[],
  userAddress?: string,
): Promise<InputDataItem[]> {
  try {
    return await applyDisplayPipeline(items, { userAddress, client: null });
  } catch {
    return markAllRaw(items);
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function sendModeLabelKey(mode: 'personal' | 'broadcast' | 'encrypted' | 'unencrypted'): string {
  switch (mode) {
    case 'personal':
      return 'send.confirmModePersonal';
    case 'broadcast':
      return 'send.confirmModeBroadcast';
    case 'encrypted':
      return 'send.confirmModeEncrypted';
    default:
      return 'send.confirmModeUnencrypted';
  }
}

function requirePermission(allowed: boolean, scopeName: string): void {
  if (!allowed) {
    throw new Error(`Permission denied: "${scopeName}" is disabled in OAM MCP settings`);
  }
}

export async function executeMcpTool(
  name: string,
  args: Record<string, unknown>,
  deps: McpRuntimeDeps,
): Promise<unknown> {
  const cfg = deps.getConfig();

  switch (name) {
    case 'get_app_info': {
      requirePermission(cfg.allowRead, 'allowRead');
      const profile = deps.getProfile();
      const arProfile = deps.getArProfile();
      const [cacheEnabled, defaultLimit] = await Promise.all([
        cacheService.isGlobalCacheEnabled().catch(() => true),
        cacheService.getDefaultLimit().catch(() => 100),
      ]);
      return {
        profile: profile
          ? {
              address: profile.address,
              description: profile.description,
              walletType: profile.walletType ?? 'read',
            }
          : null,
        arProfile: arProfile
          ? {
              address: arProfile.address,
              description: arProfile.description,
              walletType: arProfile.walletType ?? 'read',
            }
          : null,
        counts: {
          subscriptions: deps.getSubscriptions().length,
          favorites: deps.getFavoriteCount(),
          drafts: deps.getDraftCount(),
        },
        settings: {
          themeMode: deps.getThemeMode(),
          fontScale: deps.getFontScale(),
          language: i18n.language?.startsWith('zh') ? 'zh' : 'en',
          cacheEnabled,
          defaultCacheLimit: defaultLimit,
        },
      };
    }

    case 'get_messages': {
      requirePermission(cfg.allowRead, 'allowRead');
      const source = args.source === 'remote' ? 'remote' : 'cache';
      const limit = clampInt(args.limit, 20, 1, 200);
      const userAddress = deps.getProfile()?.address;
      const subscriptions = deps.getSubscriptions();

      if (typeof args.address === 'string' && args.address.trim().length > 0) {
        const targetAddr = args.address.trim();
        if (!isAddress(targetAddr)) {
          throw new Error('Invalid Ethereum address');
        }
        let items: InputDataItem[];
        if (source === 'remote') {
          const res = await dataSourceManager.fetchAll(targetAddr, 'all', {
            offset: limit,
            items_count: limit,
          });
          items = res.items.slice(0, limit);
        } else {
          const txs = await cacheService.getTransactions([targetAddr], limit);
          items = mapTransactionsToMessages(
            txs,
            targetAddr,
            'all',
            formatTimestamp,
            shortenAddress,
          );
        }
        const processed = await runDisplayPipeline(items, userAddress);
        return {
          source,
          address: targetAddr,
          count: processed.length,
          items: processed.map(summarizeItem),
        };
      }

      const rawTab = typeof args.tab === 'string' ? args.tab : 'square';
      const validTabs: HomeTabId[] = ['square', 'following', 'messages', 'self'];
      const tab: HomeTabId = validTabs.includes(rawTab as HomeTabId)
        ? (rawTab as HomeTabId)
        : 'square';

      let items: InputDataItem[] = [];
      if (tab === 'square') {
        if (source === 'remote') {
          const res = await dataSourceManager.fetchAll(BLACK_HOLE_ADDRESS, 'square', {
            offset: limit,
            items_count: limit,
          });
          items = res.items.slice(0, limit);
        } else {
          const txs = await cacheService.getTransactions([BLACK_HOLE_ADDRESS], limit);
          items = mapTransactionsToMessages(
            txs,
            BLACK_HOLE_ADDRESS,
            'square',
            formatTimestamp,
            shortenAddress,
          );
        }
      } else if (tab === 'following') {
        const addresses = subscriptions.map((s) => s.address).filter(Boolean);
        if (addresses.length > 0) {
          const txs = await cacheService.getTransactions(addresses, limit);
          const followedLower = new Set(addresses.map((a) => a.toLowerCase()));
          items = filterFollowedWithInput(txs, followedLower)
            .map((tx) => mapToInputDataItem(tx, 'all', '', formatTimestamp, shortenAddress))
            .sort((a, b) => b.timestamp - a.timestamp)
            .slice(0, limit);
        }
      } else if (tab === 'messages') {
        if (!userAddress) {
          throw new Error('No profile address configured');
        }
        if (source === 'remote') {
          const res = await dataSourceManager.fetchAll(userAddress, 'all', {
            offset: limit,
            items_count: limit,
          });
          items = res.items.slice(0, limit);
        } else {
          const txs = await cacheService.getTransactions([userAddress], limit);
          items = mapTransactionsToMessages(
            txs,
            userAddress,
            'all',
            formatTimestamp,
            shortenAddress,
          );
        }
      } else if (tab === 'self') {
        if (!userAddress) {
          throw new Error('No profile address configured');
        }
        if (source === 'remote') {
          const res = await dataSourceManager.fetchAll(userAddress, 'self', {
            offset: limit,
            items_count: limit,
          });
          items = res.items.slice(0, limit);
        } else {
          const txs = await cacheService.getTransactions([userAddress], limit);
          items = mapTransactionsToMessages(
            txs,
            userAddress,
            'self',
            formatTimestamp,
            shortenAddress,
          );
        }
      }

      const processed = await runDisplayPipeline(items, userAddress);
      return {
        source,
        tab,
        count: processed.length,
        items: processed.map(summarizeItem),
      };
    }

    case 'search_messages': {
      requirePermission(cfg.allowRead, 'allowRead');
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) {
        throw new Error('query is required');
      }
      const address =
        typeof args.address === 'string' && args.address.trim().length > 0
          ? args.address.trim()
          : deps.getProfile()?.address ?? '';
      if (!address || !isAddress(address)) {
        throw new Error('Valid Ethereum address is required (or configure a profile address)');
      }
      const showSent = typeof args.showSent === 'boolean' ? args.showSent : true;
      const showReceived = typeof args.showReceived === 'boolean' ? args.showReceived : true;
      const limit = clampInt(args.limit, 50, 1, 200);

      let mediaTypes: SearchMediaType[] = ALL_SEARCH_MEDIA_TYPES;
      if (Array.isArray(args.mediaTypes)) {
        const filtered = args.mediaTypes.filter(
          (m): m is SearchMediaType =>
            typeof m === 'string' && (ALL_SEARCH_MEDIA_TYPES as string[]).includes(m),
        );
        if (filtered.length > 0) mediaTypes = filtered;
      }

      const results = await searchLocalMessages({
        userAddress: address,
        query,
        showSent,
        showReceived,
        mediaTypes,
      });

      const sliced = results.slice(0, limit);
      return {
        query,
        address,
        totalMatches: results.length,
        count: sliced.length,
        items: sliced.map(summarizeItem),
      };
    }

    case 'get_transaction': {
      requirePermission(cfg.allowRead, 'allowRead');
      const hash = typeof args.hash === 'string' ? args.hash.trim() : '';
      if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) {
        throw new Error('Invalid transaction hash');
      }
      const tx = await cacheService.getTransactionByHash(hash);
      if (!tx) {
        return { found: false, hash };
      }
      const mapped = mapToInputDataItem(tx, 'all', '', formatTimestamp, shortenAddress);
      const [processed] = await runDisplayPipeline([mapped], deps.getProfile()?.address);
      const summary = summarizeItem(processed ?? mapped);
      return {
        found: true,
        transaction: {
          ...summary,
          hash: tx.hash,
          from: tx.from,
          to: tx.to,
          value: tx.value,
          timestamp: tx.timestamp,
          blockNumber: tx.blockNumber ?? null,
          nonce: tx.nonce ?? null,
        },
      };
    }

    case 'list_subscriptions': {
      requirePermission(cfg.allowRead, 'allowRead');
      const subs = deps.getSubscriptions();
      return {
        count: subs.length,
        subscriptions: subs.map((s) => ({
          id: s.id,
          address: s.address,
          description: s.description,
          chain: s.chain,
          pinWeight: s.pinWeight ?? 0,
        })),
      };
    }

    case 'list_arweave_files': {
      requirePermission(cfg.allowRead, 'allowRead');
      const ownerAddress =
        typeof args.address === 'string' && args.address.trim().length > 0
          ? args.address.trim()
          : deps.getArProfile()?.address ?? '';
      if (!ownerAddress) {
        throw new Error('Arweave address is required (or configure an Arweave wallet in OAM)');
      }
      const limit = clampInt(args.limit, 20, 1, 100);
      const after =
        typeof args.after === 'string' && args.after.trim().length > 0
          ? args.after.trim()
          : null;

      const result = await fetchOwnerTransactions(ownerAddress, {
        first: limit,
        after,
      });

      const items = result.items.map((tx) => mapTransactionToListItem(tx, ownerAddress));
      return {
        address: ownerAddress,
        count: items.length,
        hasNextPage: result.hasNextPage,
        endCursor: result.endCursor,
        items,
      };
    }

    case 'download_arweave_file': {
      requirePermission(cfg.allowExportAndDownload, 'allowExportAndDownload');
      const txId = typeof args.txId === 'string' ? args.txId : '';
      const filename = typeof args.filename === 'string' ? args.filename : undefined;
      return downloadArweaveFileToOutput(txId, filename);
    }

    case 'export_messages_pdf': {
      requirePermission(cfg.allowExportAndDownload, 'allowExportAndDownload');
      const address =
        typeof args.address === 'string' && args.address.trim().length > 0
          ? args.address.trim()
          : deps.getProfile()?.address ?? '';
      const decrypt = args.decrypt === true;
      const startDate = typeof args.startDate === 'string' ? args.startDate : undefined;
      const endDate = typeof args.endDate === 'string' ? args.endDate : undefined;
      const filename = typeof args.filename === 'string' ? args.filename : undefined;

      if (!decrypt) {
        return exportMessagesPdfToOutput({
          address,
          startDate,
          endDate,
          filename,
          decrypt: false,
          profile: deps.getProfile(),
          subscriptions: deps.getSubscriptions(),
        });
      }

      requirePermission(cfg.allowWriteApproval, 'allowWriteApproval');
      const validated = await validatePdfExportRequest({
        address,
        startDate,
        endDate,
        filename,
        decrypt: true,
      });

      const summary: ApprovalSummary = {
        kind: 'export_pdf_decrypt',
        titleKey: 'mcp.approval.titleExportDecrypt',
        rows: [
          { labelKey: 'mcp.approval.fieldAddress', value: validated.address, mono: true },
          {
            labelKey: 'mcp.approval.fieldDateRange',
            value: `${validated.startDate} ~ ${validated.endDate}`,
          },
          {
            labelKey: 'mcp.approval.fieldDecrypt',
            value: i18n.t('mcp.approval.decryptYes'),
            highlight: true,
          },
        ],
      };

      const profileSnapshot = deps.getProfile();
      const subsSnapshot = deps.getSubscriptions();
      const queued = await enqueueApprovalTask({
        kind: 'export_pdf_decrypt',
        summary,
        execute: (password) =>
          exportMessagesPdfToOutput({
            address: validated.address,
            startDate: validated.startDate,
            endDate: validated.endDate,
            filename: validated.filename,
            decrypt: true,
            password,
            profile: profileSnapshot,
            subscriptions: subsSnapshot,
          }),
      });

      const waitTimeoutSec = clampInt(args.waitTimeoutSec, 0, 0, 90);
      const state = await waitForApprovalTask(queued.taskId, waitTimeoutSec);
      return {
        ...state,
        ...(state.status === 'pending_approval'
          ? {
              message:
                'Waiting for user approval and payment password inside OAM desktop window. Poll get_approval_status with this taskId.',
            }
          : {}),
      };
    }

    case 'send_oam_data': {
      requirePermission(cfg.allowWriteApproval, 'allowWriteApproval');
      const attachments = Array.isArray(args.attachments)
        ? (args.attachments as SendAttachmentInput[])
        : undefined;
      const prepared = await prepareOamSend({
        profile: deps.getProfile(),
        recipientAddress:
          typeof args.recipientAddress === 'string' ? args.recipientAddress : undefined,
        text: typeof args.text === 'string' ? args.text : undefined,
        attachments,
        encrypt: args.encrypt === true,
        recipientPublicKey:
          typeof args.recipientPublicKey === 'string' ? args.recipientPublicKey : undefined,
        valueEth: typeof args.valueEth === 'string' ? args.valueEth : undefined,
        feeLevel:
          args.feeLevel === 'slow' || args.feeLevel === 'fast' ? args.feeLevel : 'normal',
      });

      const summary: ApprovalSummary = {
        kind: 'send_oam_data',
        titleKey: 'mcp.approval.titleSendOam',
        warningKey:
          prepared.mode === 'broadcast' ? 'mcp.approval.warnPublicOnChain' : undefined,
        rows: [
          {
            labelKey: 'mcp.approval.fieldMode',
            value: i18n.t(sendModeLabelKey(prepared.mode)),
            highlight: true,
          },
          { labelKey: 'mcp.approval.fieldFrom', value: prepared.fromAddress, mono: true },
          { labelKey: 'mcp.approval.fieldTo', value: prepared.recipientAddress, mono: true },
          ...(prepared.valueWei > 0n
            ? [
                {
                  labelKey: 'mcp.approval.fieldEthValue',
                  value: `${prepared.valueEthDisplay} ETH`,
                  highlight: true,
                },
              ]
            : []),
          {
            labelKey: 'mcp.approval.fieldEstimatedFee',
            value: `~${prepared.estimatedFeeEth} ETH (${prepared.feeLevel})`,
          },
          ...(prepared.attachmentCount > 0
            ? [
                {
                  labelKey: 'mcp.approval.fieldAttachments',
                  value: String(prepared.attachmentCount),
                },
              ]
            : []),
        ],
        previewText: prepared.textPreview,
      };

      const queued = await enqueueApprovalTask({
        kind: 'send_oam_data',
        summary,
        execute: (password) => executePreparedOamSend(prepared, password),
      });

      const waitTimeoutSec = clampInt(args.waitTimeoutSec, 0, 0, 90);
      const state = await waitForApprovalTask(queued.taskId, waitTimeoutSec);
      return {
        ...state,
        estimatedFeeEth: prepared.estimatedFeeEth,
        mode: prepared.mode,
        recipientAddress: prepared.recipientAddress,
        ...(state.status === 'pending_approval'
          ? {
              message:
                'Waiting for user approval and payment password inside OAM desktop window. Poll get_approval_status with this taskId.',
            }
          : {}),
      };
    }

    case 'upload_arweave_file': {
      requirePermission(cfg.allowWriteApproval, 'allowWriteApproval');
      const filePath = typeof args.filePath === 'string' ? args.filePath : '';
      const prepared = await prepareArweaveUpload({
        arProfile: deps.getArProfile(),
        filePath,
        note: typeof args.note === 'string' ? args.note : undefined,
        useOriginalName: args.useOriginalName === true,
        keepLocation: args.keepLocation === true,
      });

      const summary: ApprovalSummary = {
        kind: 'upload_arweave_file',
        titleKey: 'mcp.approval.titleUploadAr',
        warningKey: 'mcp.approval.warnArPermanent',
        rows: [
          {
            labelKey: 'mcp.approval.fieldLocalPath',
            value: prepared.canonicalPath,
            mono: true,
            highlight: true,
          },
          { labelKey: 'mcp.approval.fieldUploadName', value: prepared.uploadFileName },
          {
            labelKey: 'mcp.approval.fieldFileSize',
            value: `${formatBytes(prepared.dataSize)} (${prepared.mimeType})`,
          },
          {
            labelKey: 'mcp.approval.fieldLocationMeta',
            value: prepared.locationStripped
              ? i18n.t('mcp.approval.locationStripped')
              : args.keepLocation === true
              ? i18n.t('mcp.approval.locationKept')
              : i18n.t('mcp.approval.locationNone'),
          },
          {
            labelKey: 'mcp.approval.fieldEstimatedFee',
            value: `${prepared.feeAr} AR (${i18n.t('mcp.approval.balanceLabel')}: ${prepared.balanceAr} AR)`,
          },
          ...(prepared.note
            ? [{ labelKey: 'mcp.approval.fieldNote', value: prepared.note }]
            : []),
        ],
      };

      const queued = await enqueueApprovalTask({
        kind: 'upload_arweave_file',
        summary,
        execute: (password) => executePreparedArweaveUpload(prepared, password),
      });

      const waitTimeoutSec = clampInt(args.waitTimeoutSec, 0, 0, 90);
      const state = await waitForApprovalTask(queued.taskId, waitTimeoutSec);
      return {
        ...state,
        canonicalPath: prepared.canonicalPath,
        uploadFileName: prepared.uploadFileName,
        dataSize: prepared.dataSize,
        feeAr: prepared.feeAr,
        ...(state.status === 'pending_approval'
          ? {
              message:
                'Waiting for user approval and payment password inside OAM desktop window. Poll get_approval_status with this taskId.',
            }
          : {}),
      };
    }

    case 'get_approval_status': {
      const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
      if (!taskId) {
        throw new Error('taskId is required');
      }
      const state = getApprovalPublicState(taskId);
      if (!state) {
        throw new Error(`Approval task not found: ${taskId}`);
      }
      return state;
    }

    case 'get_settings': {
      requirePermission(cfg.allowRead, 'allowRead');
      const [cacheEnabled, defaultLimit, stats] = await Promise.all([
        cacheService.isGlobalCacheEnabled(),
        cacheService.getDefaultLimit(),
        cacheService.getCacheStats().catch(() => null),
      ]);
      return {
        themeMode: deps.getThemeMode(),
        fontScale: deps.getFontScale(),
        language: i18n.language?.startsWith('zh') ? 'zh' : 'en',
        cache: {
          enabled: cacheEnabled,
          defaultLimit,
          stats,
        },
      };
    }

    case 'set_theme': {
      requirePermission(cfg.allowSettings, 'allowSettings');
      const updates: Record<string, unknown> = {};
      if (args.themeMode !== undefined) {
        if (args.themeMode !== 'light' && args.themeMode !== 'dark' && args.themeMode !== 'auto') {
          throw new Error('themeMode must be one of: light, dark, auto');
        }
        await deps.setThemeMode(args.themeMode);
        updates.themeMode = args.themeMode;
      }
      if (args.fontScale !== undefined) {
        if (
          typeof args.fontScale !== 'number' ||
          !Number.isFinite(args.fontScale) ||
          args.fontScale < 0.5 ||
          args.fontScale > 2.0
        ) {
          throw new Error('fontScale must be a number between 0.5 and 2.0');
        }
        await deps.setFontScale(args.fontScale);
        updates.fontScale = args.fontScale;
      }
      if (Object.keys(updates).length === 0) {
        throw new Error('Provide themeMode and/or fontScale');
      }
      return {
        updated: updates,
        themeMode: updates.themeMode ?? deps.getThemeMode(),
        fontScale: updates.fontScale ?? deps.getFontScale(),
      };
    }

    case 'set_language': {
      requirePermission(cfg.allowSettings, 'allowSettings');
      if (args.language !== 'zh' && args.language !== 'en') {
        throw new Error('language must be "zh" or "en"');
      }
      await i18n.changeLanguage(args.language);
      await AsyncStorage.setItem(LANGUAGE_KEY, args.language);
      return { language: args.language };
    }

    case 'set_cache_settings': {
      requirePermission(cfg.allowSettings, 'allowSettings');
      const updates: Record<string, unknown> = {};
      if (args.enabled !== undefined) {
        if (typeof args.enabled !== 'boolean') {
          throw new Error('enabled must be a boolean');
        }
        await cacheService.setGlobalCacheEnabled(args.enabled);
        updates.enabled = args.enabled;
      }
      if (args.defaultLimit !== undefined) {
        if (
          typeof args.defaultLimit !== 'number' ||
          !Number.isInteger(args.defaultLimit) ||
          args.defaultLimit < 10 ||
          args.defaultLimit > 100000
        ) {
          throw new Error('defaultLimit must be an integer between 10 and 100000');
        }
        await cacheService.setDefaultLimit(args.defaultLimit);
        updates.defaultLimit = args.defaultLimit;
      }
      if (Object.keys(updates).length === 0) {
        throw new Error('Provide enabled and/or defaultLimit');
      }
      const [enabled, defaultLimit] = await Promise.all([
        cacheService.isGlobalCacheEnabled(),
        cacheService.getDefaultLimit(),
      ]);
      return { updated: updates, enabled, defaultLimit };
    }

    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}
