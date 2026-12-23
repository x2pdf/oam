import { formatEther, isAddress, parseEther } from 'ethers';
import { ContentItem, createLinkItem } from '../mypayload';
import {
  estimateSendFeeFromAddress,
  getFeeSuggestions,
  OAMPClient,
  type FeeOption,
} from '../oamp/client';
import { BLACK_HOLE } from '../oamp/protocol';
import {
  lookupRecipientPublicKey,
  normalizePublicKeyInput,
  publicKeyMatchesAddress,
} from '../oamp/recoverPublicKey';
import { lockSession, unlockSession } from '../wallet/session';
import { loadEncryptedKeystore } from '../wallet/walletManager';
import type { Subscription } from '../types';

export interface SendAttachmentInput {
  href: string;
  mime: string;
  label: string;
}

export interface PrepareOamSendInput {
  profile: Subscription | null;
  recipientAddress?: string;
  text?: string;
  attachments?: SendAttachmentInput[];
  encrypt?: boolean;
  recipientPublicKey?: string;
  valueEth?: string;
  feeLevel?: 'slow' | 'normal' | 'fast';
}

export type OamSendMode = 'personal' | 'broadcast' | 'encrypted' | 'unencrypted';

export interface PreparedOamSend {
  fromAddress: string;
  recipientAddress: string;
  mode: OamSendMode;
  encrypt: boolean;
  recipientPublicKey: string | null;
  items: ContentItem[];
  textPreview: string;
  attachmentCount: number;
  valueWei: bigint;
  valueEthDisplay: string;
  feeLevel: 'slow' | 'normal' | 'fast';
  feeOption: FeeOption;
  estimatedFeeEth: string;
  gasLimit: string;
}

export interface ExecuteOamSendResult {
  txHash: string;
  fromAddress: string;
  recipientAddress: string;
  mode: OamSendMode;
  valueEth: string;
  estimatedFeeEth: string;
}

export async function prepareOamSend(input: PrepareOamSendInput): Promise<PreparedOamSend> {
  const fromAddress = input.profile?.address?.trim() ?? '';
  if (!fromAddress || !isAddress(fromAddress)) {
    throw new Error('No Ethereum wallet profile configured in OAM');
  }
  const keystore = await loadEncryptedKeystore();
  if (!keystore) {
    throw new Error('No writable Ethereum keystore configured in OAM');
  }

  const target = (input.recipientAddress?.trim() || BLACK_HOLE).trim();
  if (!isAddress(target)) {
    throw new Error('Invalid recipientAddress');
  }

  const text = typeof input.text === 'string' ? input.text.trim() : '';
  const attachments = Array.isArray(input.attachments) ? input.attachments : [];
  if (!text && attachments.length === 0) {
    throw new Error('Either text or at least one attachment is required');
  }

  const items: ContentItem[] = [];
  if (text) {
    items.push({ type: 'text', content: text });
  }
  for (const att of attachments) {
    const href = typeof att.href === 'string' ? att.href.trim() : '';
    const mime = typeof att.mime === 'string' ? att.mime.trim() : '';
    const label = typeof att.label === 'string' ? att.label.trim() : '';
    if (!href || !mime || !label) {
      throw new Error('Each attachment must include non-empty href, mime, and label');
    }
    items.push(createLinkItem({ href, mime, label }));
  }

  let valueWei = 0n;
  const rawEth = input.valueEth?.trim() ?? '';
  if (rawEth && rawEth !== '0') {
    try {
      valueWei = parseEther(rawEth);
    } catch {
      throw new Error('Invalid valueEth amount');
    }
    if (valueWei < 0n) {
      throw new Error('valueEth must be non-negative');
    }
  }

  const isSelf = target.toLowerCase() === fromAddress.toLowerCase();
  const isBroadcast = target.toLowerCase() === BLACK_HOLE.toLowerCase();
  const wantEncrypt = !isSelf && !isBroadcast && Boolean(input.encrypt);

  let mode: OamSendMode;
  if (isSelf) {
    mode = 'personal';
  } else if (isBroadcast) {
    mode = 'broadcast';
  } else if (wantEncrypt) {
    mode = 'encrypted';
  } else {
    mode = 'unencrypted';
  }

  let resolvedPubKey: string | null = null;
  if (mode === 'encrypted') {
    if (input.recipientPublicKey?.trim()) {
      const normalized = normalizePublicKeyInput(input.recipientPublicKey.trim());
      if (!normalized || !publicKeyMatchesAddress(normalized, target)) {
        throw new Error('Provided recipientPublicKey does not match recipientAddress');
      }
      resolvedPubKey = normalized;
    } else {
      const lookup = await lookupRecipientPublicKey(target);
      if (!lookup.ok) {
        throw new Error(
          `Unable to resolve recipient public key automatically (${lookup.reason}); provide recipientPublicKey or disable encrypt`,
        );
      }
      resolvedPubKey = lookup.publicKey;
    }
  }

  const feeLevel =
    input.feeLevel === 'slow' || input.feeLevel === 'fast' ? input.feeLevel : 'normal';
  const suggestions = await getFeeSuggestions();
  const chosenFeeOption = suggestions[feeLevel];

  const estimate = await estimateSendFeeFromAddress(fromAddress, target, items, isSelf, {
    encrypt: wantEncrypt,
    recipientPublicKey: resolvedPubKey ?? undefined,
    feeOption: chosenFeeOption,
    value: valueWei > 0n ? valueWei : undefined,
  });

  const textPreview =
    text.length > 240 ? `${text.slice(0, 240)}…` : text || `[${attachments.length} attachment(s)]`;

  return {
    fromAddress,
    recipientAddress: target,
    mode,
    encrypt: mode === 'personal' || mode === 'encrypted',
    recipientPublicKey: resolvedPubKey,
    items,
    textPreview,
    attachmentCount: attachments.length,
    valueWei,
    valueEthDisplay: valueWei > 0n ? formatEther(valueWei) : '0',
    feeLevel,
    feeOption: estimate.usedFeeOption,
    estimatedFeeEth: estimate.feeEth,
    gasLimit: estimate.gasLimit.toString(),
  };
}

/**
 * Unlocks the wallet with the user-entered payment password, signs & broadcasts
 * the single prepared transaction, and immediately locks the session again.
 */
export async function executePreparedOamSend(
  prepared: PreparedOamSend,
  password: string,
): Promise<ExecuteOamSendResult> {
  const wallet = await unlockSession(password);
  try {
    const client = new OAMPClient(wallet.privateKey);
    const ethValue = prepared.valueWei > 0n ? prepared.valueWei : undefined;
    let txHash = '';

    if (prepared.mode === 'personal') {
      txHash = await client.sendPersonalNote(prepared.items, prepared.feeOption, ethValue);
    } else if (prepared.mode === 'broadcast') {
      txHash = await client.sendBroadcast(prepared.items, prepared.feeOption, ethValue);
    } else if (prepared.mode === 'encrypted') {
      if (!prepared.recipientPublicKey) {
        throw new Error('Recipient public key is required for encrypted send');
      }
      txHash = await client.sendP2PMessage(
        prepared.recipientAddress,
        prepared.recipientPublicKey,
        prepared.items,
        prepared.feeOption,
        ethValue,
      );
    } else {
      txHash = await client.sendUnencryptedMessage(
        prepared.recipientAddress,
        prepared.items,
        prepared.feeOption,
        ethValue,
      );
    }

    return {
      txHash,
      fromAddress: prepared.fromAddress,
      recipientAddress: prepared.recipientAddress,
      mode: prepared.mode,
      valueEth: prepared.valueEthDisplay,
      estimatedFeeEth: prepared.estimatedFeeEth,
    };
  } finally {
    // Strict single-use authorization: never leave the wallet unlocked for subsequent AI calls.
    lockSession();
  }
}
