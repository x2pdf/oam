import React, {
  createContext,
  useContext,
  useReducer,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  ReactNode,
} from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  Subscription,
  FavoriteItem,
  InputDataItem,
  SendDraft,
  SendDraftImage,
  SendDraftAttachment,
  normalizeSubscription,
  ContentFilterRule,
  normalizeContentFilterRule,
} from '../types';
import {
  STORAGE_KEYS,
  API_CONFIG,
  normalizeHomeTabWeights,
  normalizeHomeTabHidden,
  type HomeTabId,
} from '../constants';
import { migrateLegacyStorage } from '../storage/migrate';
import { dataSourceManager } from '../datasource/DataSourceManager';
import { wipeWalletKeys } from '../wallet/wipeWallet';
import {
  ATTACHMENT_FILE_TYPES,
  ATTACHMENT_SOURCES,
  FILE_TYPE_TO_MIME,
  type AttachmentFileType,
  type AttachmentSource,
} from '../utils/attachment';

function isSendDraftImage(value: unknown): value is SendDraftImage {
  if (!value || typeof value !== 'object') return false;
  const img = value as SendDraftImage;
  return (
    typeof img.base64 === 'string' &&
    (img.type === 'image/jpeg' || img.type === 'image/png' || img.type === 'image/gif') &&
    (img.name === undefined || typeof img.name === 'string')
  );
}

function isAttachmentSource(value: unknown): value is AttachmentSource {
  return (ATTACHMENT_SOURCES as readonly string[]).includes(value as string);
}

function isAttachmentFileType(value: unknown): value is AttachmentFileType {
  return (ATTACHMENT_FILE_TYPES as readonly string[]).includes(value as string);
}

function isSendDraftAttachment(value: unknown): value is SendDraftAttachment {
  if (!value || typeof value !== 'object') return false;
  const item = value as SendDraftAttachment;
  return (
    isAttachmentSource(item.source) &&
    isAttachmentFileType(item.fileType) &&
    typeof item.input === 'string' &&
    typeof item.href === 'string' &&
    typeof item.mime === 'string' &&
    item.mime === FILE_TYPE_TO_MIME[item.fileType] &&
    typeof item.label === 'string' &&
    (item.arId === undefined || typeof item.arId === 'string')
  );
}

function isSendDraft(value: unknown): value is SendDraft {
  if (!value || typeof value !== 'object') return false;
  const draft = value as SendDraft;
  return (
    typeof draft.id === 'string' &&
    typeof draft.text === 'string' &&
    Array.isArray(draft.images) &&
    draft.images.every(isSendDraftImage) &&
    (draft.attachments === undefined ||
      (Array.isArray(draft.attachments) && draft.attachments.every(isSendDraftAttachment))) &&
    typeof draft.recipientAddress === 'string' &&
    typeof draft.encryptEnabled === 'boolean' &&
    typeof draft.updatedAt === 'number'
  );
}

/* ------------------------------------------------------------------ */
/*  State                                                              */
/* ------------------------------------------------------------------ */

export interface SimpleModeSettings {
  hideTips: boolean;
  useDefaultSettings: boolean;
}

const DEFAULT_SIMPLE_MODE: SimpleModeSettings = {
  hideTips: false,
  useDefaultSettings: false,
};

interface AppState {
  subscriptions: Subscription[];
  contentFilters: ContentFilterRule[];
  profile: Subscription | null;
  arProfile: Subscription | null;
  apiKey: string;
  favorites: FavoriteItem[];
  drafts: SendDraft[];
  dataSourceWeights: Record<string, number>;
  homeTabWeights: Record<HomeTabId, number>;
  homeTabHidden: Record<HomeTabId, boolean>;
  simpleMode: SimpleModeSettings;
  isLoading: boolean;
}

const initialState: AppState = {
  subscriptions: [],
  contentFilters: [],
  profile: null,
  arProfile: null,
  apiKey: '',
  favorites: [],
  drafts: [],
  dataSourceWeights: {},
  homeTabWeights: normalizeHomeTabWeights(),
  homeTabHidden: normalizeHomeTabHidden(),
  simpleMode: DEFAULT_SIMPLE_MODE,
  isLoading: true,
};

/* ------------------------------------------------------------------ */
/*  Actions                                                            */
/* ------------------------------------------------------------------ */

type Action =
  | { type: 'SET_SUBSCRIPTIONS'; payload: Subscription[] }
  | { type: 'ADD_SUBSCRIPTION'; payload: Subscription }
  | { type: 'ADD_SUBSCRIPTIONS'; payload: Subscription[] }
  | { type: 'UPDATE_SUBSCRIPTION'; payload: Subscription }
  | { type: 'DELETE_SUBSCRIPTION'; payload: string }
  | { type: 'SET_CONTENT_FILTERS'; payload: ContentFilterRule[] }
  | { type: 'ADD_CONTENT_FILTER'; payload: ContentFilterRule }
  | { type: 'ADD_CONTENT_FILTERS'; payload: ContentFilterRule[] }
  | { type: 'UPDATE_CONTENT_FILTER'; payload: ContentFilterRule }
  | { type: 'DELETE_CONTENT_FILTER'; payload: string }
  | { type: 'SET_PROFILE'; payload: Subscription | null }
  | { type: 'SET_AR_PROFILE'; payload: Subscription | null }
  | { type: 'SET_API_KEY'; payload: string }
  | { type: 'SET_FAVORITES'; payload: FavoriteItem[] }
  | { type: 'ADD_FAVORITE'; payload: FavoriteItem }
  | { type: 'REMOVE_FAVORITE'; payload: string }
  | { type: 'SET_DRAFTS'; payload: SendDraft[] }
  | { type: 'UPSERT_DRAFT'; payload: SendDraft }
  | { type: 'REMOVE_DRAFT'; payload: string }
  | { type: 'SET_DATA_SOURCE_WEIGHTS'; payload: Record<string, number> }
  | { type: 'SET_HOME_TAB_WEIGHTS'; payload: Record<HomeTabId, number> }
  | { type: 'SET_HOME_TAB_HIDDEN'; payload: Record<HomeTabId, boolean> }
  | { type: 'SET_SIMPLE_MODE'; payload: SimpleModeSettings }
  | { type: 'SET_LOADING'; payload: boolean };

function appReducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'SET_SUBSCRIPTIONS':
      return { ...state, subscriptions: action.payload };
    case 'ADD_SUBSCRIPTION':
      return {
        ...state,
        subscriptions: [...state.subscriptions, action.payload],
      };
    case 'ADD_SUBSCRIPTIONS':
      if (action.payload.length === 0) return state;
      return {
        ...state,
        subscriptions: [...state.subscriptions, ...action.payload],
      };
    case 'UPDATE_SUBSCRIPTION':
      return {
        ...state,
        subscriptions: state.subscriptions.map((s) =>
          s.id === action.payload.id ? action.payload : s,
        ),
      };
    case 'DELETE_SUBSCRIPTION':
      return {
        ...state,
        subscriptions: state.subscriptions.filter((s) => s.id !== action.payload),
      };
    case 'SET_CONTENT_FILTERS':
      return { ...state, contentFilters: action.payload };
    case 'ADD_CONTENT_FILTER':
      return {
        ...state,
        contentFilters: [...state.contentFilters, action.payload],
      };
    case 'ADD_CONTENT_FILTERS':
      if (action.payload.length === 0) return state;
      return {
        ...state,
        contentFilters: [...state.contentFilters, ...action.payload],
      };
    case 'UPDATE_CONTENT_FILTER':
      return {
        ...state,
        contentFilters: state.contentFilters.map((f) =>
          f.id === action.payload.id ? action.payload : f,
        ),
      };
    case 'DELETE_CONTENT_FILTER':
      return {
        ...state,
        contentFilters: state.contentFilters.filter((f) => f.id !== action.payload),
      };
    case 'SET_PROFILE':
      return { ...state, profile: action.payload };
    case 'SET_AR_PROFILE':
      return { ...state, arProfile: action.payload };
    case 'SET_API_KEY':
      return { ...state, apiKey: action.payload };
    case 'SET_FAVORITES':
      return { ...state, favorites: action.payload };
    case 'ADD_FAVORITE':
      if (state.favorites.some((f) => f.item.id === action.payload.item.id)) {
        return state;
      }
      return {
        ...state,
        favorites: [action.payload, ...state.favorites],
      };
    case 'REMOVE_FAVORITE':
      return {
        ...state,
        favorites: state.favorites.filter((f) => f.item.id !== action.payload),
      };
    case 'SET_DRAFTS':
      return { ...state, drafts: action.payload };
    case 'UPSERT_DRAFT': {
      const next = action.payload;
      const exists = state.drafts.some((d) => d.id === next.id);
      const drafts = exists
        ? state.drafts.map((d) => (d.id === next.id ? next : d))
        : [next, ...state.drafts];
      return {
        ...state,
        drafts: [...drafts].sort((a, b) => b.updatedAt - a.updatedAt),
      };
    }
    case 'REMOVE_DRAFT':
      return {
        ...state,
        drafts: state.drafts.filter((d) => d.id !== action.payload),
      };
    case 'SET_DATA_SOURCE_WEIGHTS':
      return { ...state, dataSourceWeights: action.payload };
    case 'SET_HOME_TAB_WEIGHTS':
      return { ...state, homeTabWeights: action.payload };
    case 'SET_HOME_TAB_HIDDEN':
      return { ...state, homeTabHidden: action.payload };
    case 'SET_SIMPLE_MODE':
      return { ...state, simpleMode: action.payload };
    case 'SET_LOADING':
      return { ...state, isLoading: action.payload };
    default:
      return state;
  }
}

/* ------------------------------------------------------------------ */
/*  Context shape                                                      */
/* ------------------------------------------------------------------ */

interface AppContextType {
  state: AppState;
  addSubscription: (item: Subscription) => Promise<void>;
  addSubscriptions: (items: Subscription[]) => Promise<void>;
  updateSubscription: (item: Subscription) => Promise<void>;
  deleteSubscription: (id: string) => Promise<void>;
  addContentFilter: (item: ContentFilterRule) => Promise<void>;
  addContentFilters: (items: ContentFilterRule[]) => Promise<void>;
  updateContentFilter: (item: ContentFilterRule) => Promise<void>;
  deleteContentFilter: (id: string) => Promise<void>;
  saveProfile: (item: Subscription) => Promise<void>;
  updateProfile: (item: Subscription) => Promise<void>;
  deleteProfile: () => Promise<void>;
  saveArProfile: (item: Subscription) => Promise<void>;
  updateArProfile: (item: Subscription) => Promise<void>;
  deleteArProfile: () => Promise<void>;
  setApiKey: (key: string) => Promise<void>;
  addFavorite: (item: InputDataItem) => Promise<void>;
  removeFavorite: (id: string) => Promise<void>;
  isFavorite: (id: string) => boolean;
  upsertDraft: (draft: SendDraft) => Promise<void>;
  deleteDraft: (id: string) => Promise<void>;
  setDataSourceWeights: (weights: Record<string, number>) => Promise<void>;
  setHomeTabWeights: (weights: Record<HomeTabId, number>) => Promise<void>;
  setHomeTabHidden: (hidden: Record<HomeTabId, boolean>) => Promise<void>;
  setSimpleMode: (settings: SimpleModeSettings) => Promise<void>;
}

const AppContext = createContext<AppContextType | undefined>(undefined);

/* ------------------------------------------------------------------ */
/*  Provider                                                           */
/* ------------------------------------------------------------------ */

interface Props {
  children: ReactNode;
}

export const AppProvider: React.FC<Props> = ({ children }) => {
  const [state, dispatch] = useReducer(appReducer, initialState);
  const draftsRef = useRef(state.drafts);
  draftsRef.current = state.drafts;
  const profileRef = useRef(state.profile);
  profileRef.current = state.profile;

  /* ---------- 启动时从 AsyncStorage 加载持久化数据 ---------- */
  useEffect(() => {
    (async () => {
      try {
        await migrateLegacyStorage();
        const results = await AsyncStorage.multiGet([
          STORAGE_KEYS.SUBSCRIPTIONS,
          STORAGE_KEYS.CONTENT_FILTERS,
          STORAGE_KEYS.PROFILE,
          STORAGE_KEYS.AR_PROFILE,
          STORAGE_KEYS.API_KEY,
          STORAGE_KEYS.FAVORITES,
          STORAGE_KEYS.DRAFTS,
          STORAGE_KEYS.DATA_SOURCE_WEIGHTS,
          STORAGE_KEYS.HOME_TAB_WEIGHTS,
          STORAGE_KEYS.SIMPLE_MODE,
          STORAGE_KEYS.HOME_TAB_HIDDEN,
        ]);
        const subsValue = results[0]?.[1];
        const contentFiltersValue = results[1]?.[1];
        const profileValue = results[2]?.[1];
        const arProfileValue = results[3]?.[1];
        const apiKeyValue = results[4]?.[1];
        const favoritesValue = results[5]?.[1];
        const draftsValue = results[6]?.[1];
        const weightsValue = results[7]?.[1];
        const homeTabWeightsValue = results[8]?.[1];
        const simpleModeValue = results[9]?.[1];
        const homeTabHiddenValue = results[10]?.[1];
        if (subsValue) {
          const subs: Subscription[] = JSON.parse(subsValue);
          dispatch({
            type: 'SET_SUBSCRIPTIONS',
            payload: subs.map(normalizeSubscription),
          });
        }
        if (contentFiltersValue) {
          const parsed: unknown = JSON.parse(contentFiltersValue);
          const filters: ContentFilterRule[] = Array.isArray(parsed)
            ? parsed
                .map(normalizeContentFilterRule)
                .filter((f): f is ContentFilterRule => f !== null)
            : [];
          dispatch({ type: 'SET_CONTENT_FILTERS', payload: filters });
        }
        if (profileValue) {
          dispatch({
            type: 'SET_PROFILE',
            payload: normalizeSubscription(JSON.parse(profileValue)),
          });
        }
        if (arProfileValue) {
          dispatch({
            type: 'SET_AR_PROFILE',
            payload: normalizeSubscription(JSON.parse(arProfileValue)),
          });
        }
        if (apiKeyValue !== null) {
          dispatch({ type: 'SET_API_KEY', payload: apiKeyValue });
          API_CONFIG.ETHERSCAN_API_KEY = apiKeyValue;
        }
        if (favoritesValue) {
          const parsed: unknown = JSON.parse(favoritesValue);
          const favorites: FavoriteItem[] = Array.isArray(parsed)
            ? parsed.filter(
                (entry): entry is FavoriteItem =>
                  !!entry &&
                  typeof entry === 'object' &&
                  typeof (entry as FavoriteItem).favoritedAt === 'number' &&
                  !!(entry as FavoriteItem).item &&
                  typeof (entry as FavoriteItem).item.id === 'string',
              ).map((entry) =>
                entry.item.cacheMap
                  ? { ...entry, item: { ...entry.item, cacheMap: undefined } }
                  : entry,
              )
            : [];
          dispatch({ type: 'SET_FAVORITES', payload: favorites });
        }
        if (draftsValue) {
          const parsed: unknown = JSON.parse(draftsValue);
          const drafts: SendDraft[] = Array.isArray(parsed)
            ? parsed.filter(isSendDraft).sort((a, b) => b.updatedAt - a.updatedAt)
            : [];
          dispatch({ type: 'SET_DRAFTS', payload: drafts });
        }
        if (weightsValue) {
          const weights = JSON.parse(weightsValue);
          dispatch({ type: 'SET_DATA_SOURCE_WEIGHTS', payload: weights });
          dataSourceManager.updateWeights(weights);
        }
        if (homeTabWeightsValue) {
          const parsed = JSON.parse(homeTabWeightsValue);
          dispatch({
            type: 'SET_HOME_TAB_WEIGHTS',
            payload: normalizeHomeTabWeights(parsed),
          });
        }
        if (homeTabHiddenValue) {
          const parsed = JSON.parse(homeTabHiddenValue);
          dispatch({
            type: 'SET_HOME_TAB_HIDDEN',
            payload: normalizeHomeTabHidden(
              parsed && typeof parsed === 'object' ? parsed : null,
            ),
          });
        }
        if (simpleModeValue) {
          const parsed = JSON.parse(simpleModeValue);
          if (parsed && typeof parsed === 'object') {
            dispatch({
              type: 'SET_SIMPLE_MODE',
              payload: {
                hideTips: parsed.hideTips === true,
                useDefaultSettings: parsed.useDefaultSettings === true,
              },
            });
          }
        }
      } catch (error) {
        console.warn('Failed to load persisted data:', error);
      } finally {
        dispatch({ type: 'SET_LOADING', payload: false });
      }
    })();
  }, []);

  /* ---------- 订阅 CRUD ---------- */
  const addSubscription = useCallback(async (item: Subscription) => {
    dispatch({ type: 'ADD_SUBSCRIPTION', payload: item });
    // 获取最新列表需通过函数式更新，这里简化处理
  }, []);

  const addSubscriptions = useCallback(async (items: Subscription[]) => {
    if (items.length === 0) return;
    dispatch({ type: 'ADD_SUBSCRIPTIONS', payload: items });
  }, []);

  const updateSubscription = useCallback(async (item: Subscription) => {
    dispatch({ type: 'UPDATE_SUBSCRIPTION', payload: item });
  }, []);

  const deleteSubscription = useCallback(async (id: string) => {
    dispatch({ type: 'DELETE_SUBSCRIPTION', payload: id });
  }, []);

  /* ---------- 内容过滤器 CRUD ---------- */
  const addContentFilter = useCallback(async (item: ContentFilterRule) => {
    dispatch({ type: 'ADD_CONTENT_FILTER', payload: item });
  }, []);

  const addContentFilters = useCallback(async (items: ContentFilterRule[]) => {
    if (items.length === 0) return;
    dispatch({ type: 'ADD_CONTENT_FILTERS', payload: items });
  }, []);

  const updateContentFilter = useCallback(async (item: ContentFilterRule) => {
    dispatch({ type: 'UPDATE_CONTENT_FILTER', payload: item });
  }, []);

  const deleteContentFilter = useCallback(async (id: string) => {
    dispatch({ type: 'DELETE_CONTENT_FILTER', payload: id });
  }, []);

  /* ---------- 同步订阅列表到 AsyncStorage ---------- */
  useEffect(() => {
    if (!state.isLoading) {
      AsyncStorage.setItem(
        STORAGE_KEYS.SUBSCRIPTIONS,
        JSON.stringify(state.subscriptions),
      ).catch(console.warn);
    }
  }, [state.subscriptions, state.isLoading]);

  /* ---------- 同步内容过滤器到 AsyncStorage ---------- */
  useEffect(() => {
    if (!state.isLoading) {
      AsyncStorage.setItem(
        STORAGE_KEYS.CONTENT_FILTERS,
        JSON.stringify(state.contentFilters),
      ).catch(console.warn);
    }
  }, [state.contentFilters, state.isLoading]);

  /* ---------- Profile CRUD ---------- */
  /**
   * Leaving a full (write) wallet, by deleting it or replacing it with a read-only
   * address, must also delete its keys. The AR wallet depends on the ETH wallet.
   * Throws if the keys could not be removed; the profile is then left untouched.
   */
  const wipeWriteWalletKeys = useCallback(async () => {
    if (profileRef.current?.walletType !== 'write') return;
    await wipeWalletKeys();
    dispatch({ type: 'SET_AR_PROFILE', payload: null });
  }, []);

  const saveProfile = useCallback(async (item: Subscription) => {
    if (item.walletType !== 'write') {
      await wipeWriteWalletKeys();
    }
    dispatch({ type: 'SET_PROFILE', payload: item });
  }, [wipeWriteWalletKeys]);

  const updateProfile = useCallback(async (item: Subscription) => {
    dispatch({ type: 'SET_PROFILE', payload: item });
  }, []);

  const deleteProfile = useCallback(async () => {
    await wipeWriteWalletKeys();
    dispatch({ type: 'SET_PROFILE', payload: null });
  }, [wipeWriteWalletKeys]);

  /* ---------- AR Profile CRUD ---------- */
  const saveArProfile = useCallback(async (item: Subscription) => {
    dispatch({ type: 'SET_AR_PROFILE', payload: item });
  }, []);

  const updateArProfile = useCallback(async (item: Subscription) => {
    dispatch({ type: 'SET_AR_PROFILE', payload: item });
  }, []);

  const deleteArProfile = useCallback(async () => {
    dispatch({ type: 'SET_AR_PROFILE', payload: null });
  }, []);

  /* ---------- API Key ---------- */
  const setApiKey = useCallback(async (key: string) => {
    dispatch({ type: 'SET_API_KEY', payload: key });
    API_CONFIG.ETHERSCAN_API_KEY = key;
    // 更新 Key 时清除之前的跳过状态，让数据源有机会重新尝试
    dataSourceManager.clearSkipped();
  }, []);

  /* ---------- 本地收藏 CRUD ---------- */
  const addFavorite = useCallback(async (item: InputDataItem) => {
    dispatch({
      type: 'ADD_FAVORITE',
      payload: { item: { ...item, cacheMap: undefined }, favoritedAt: Date.now() },
    });
  }, []);

  const removeFavorite = useCallback(async (id: string) => {
    dispatch({ type: 'REMOVE_FAVORITE', payload: id });
  }, []);

  const isFavorite = useCallback(
    (id: string) => state.favorites.some((f) => f.item.id === id),
    [state.favorites],
  );

  /* ---------- 发送草稿 CRUD ---------- */
  const upsertDraft = useCallback(async (draft: SendDraft) => {
    const current = draftsRef.current;
    const exists = current.some((d) => d.id === draft.id);
    const next = (exists
      ? current.map((d) => (d.id === draft.id ? draft : d))
      : [draft, ...current]
    ).sort((a, b) => b.updatedAt - a.updatedAt);
    await AsyncStorage.setItem(STORAGE_KEYS.DRAFTS, JSON.stringify(next));
    dispatch({ type: 'UPSERT_DRAFT', payload: draft });
  }, []);

  const deleteDraft = useCallback(async (id: string) => {
    const next = draftsRef.current.filter((d) => d.id !== id);
    await AsyncStorage.setItem(STORAGE_KEYS.DRAFTS, JSON.stringify(next));
    dispatch({ type: 'REMOVE_DRAFT', payload: id });
  }, []);

  /* ---------- 数据源权重 ---------- */
  const setDataSourceWeights = useCallback(async (weights: Record<string, number>) => {
    dispatch({ type: 'SET_DATA_SOURCE_WEIGHTS', payload: weights });
    dataSourceManager.updateWeights(weights);
  }, []);

  const setHomeTabWeights = useCallback(async (weights: Record<HomeTabId, number>) => {
    dispatch({
      type: 'SET_HOME_TAB_WEIGHTS',
      payload: normalizeHomeTabWeights(weights),
    });
  }, []);

  const setHomeTabHidden = useCallback(async (hidden: Record<HomeTabId, boolean>) => {
    dispatch({
      type: 'SET_HOME_TAB_HIDDEN',
      payload: normalizeHomeTabHidden(hidden),
    });
  }, []);

  /* ---------- 简洁模式 ---------- */
  const setSimpleMode = useCallback(async (settings: SimpleModeSettings) => {
    dispatch({ type: 'SET_SIMPLE_MODE', payload: settings });
  }, []);

  /* ---------- 同步 Profile 到 AsyncStorage ---------- */
  useEffect(() => {
    if (state.isLoading) return;
    if (state.profile) {
      AsyncStorage.setItem(
        STORAGE_KEYS.PROFILE,
        JSON.stringify(state.profile),
      ).catch(console.warn);
    } else {
      AsyncStorage.removeItem(STORAGE_KEYS.PROFILE).catch(console.warn);
    }
  }, [state.profile, state.isLoading]);

  /* ---------- 同步 AR Profile 到 AsyncStorage ---------- */
  useEffect(() => {
    if (state.isLoading) return;
    if (state.arProfile) {
      AsyncStorage.setItem(
        STORAGE_KEYS.AR_PROFILE,
        JSON.stringify(state.arProfile),
      ).catch(console.warn);
    } else {
      AsyncStorage.removeItem(STORAGE_KEYS.AR_PROFILE).catch(console.warn);
    }
  }, [state.arProfile, state.isLoading]);

  /* ---------- 同步 API Key 到 AsyncStorage ---------- */
  useEffect(() => {
    if (!state.isLoading && state.apiKey !== undefined) {
      AsyncStorage.setItem(
        STORAGE_KEYS.API_KEY,
        state.apiKey, // 直接存字符串，不需要 JSON.stringify
      ).catch(console.warn);
    }
  }, [state.apiKey, state.isLoading]);

  /* ---------- 同步收藏列表到 AsyncStorage ---------- */
  useEffect(() => {
    if (!state.isLoading) {
      AsyncStorage.setItem(
        STORAGE_KEYS.FAVORITES,
        JSON.stringify(state.favorites),
      ).catch(console.warn);
    }
  }, [state.favorites, state.isLoading]);

  /* ---------- 同步草稿列表到 AsyncStorage ---------- */
  useEffect(() => {
    if (!state.isLoading) {
      AsyncStorage.setItem(
        STORAGE_KEYS.DRAFTS,
        JSON.stringify(state.drafts),
      ).catch(console.warn);
    }
  }, [state.drafts, state.isLoading]);

  /* ---------- 同步权重到 AsyncStorage ---------- */
  useEffect(() => {
    if (!state.isLoading) {
      AsyncStorage.setItem(
        STORAGE_KEYS.DATA_SOURCE_WEIGHTS,
        JSON.stringify(state.dataSourceWeights),
      ).catch(console.warn);
    }
  }, [state.dataSourceWeights, state.isLoading]);

  /* ---------- 同步首页标签权重到 AsyncStorage ---------- */
  useEffect(() => {
    if (!state.isLoading) {
      AsyncStorage.setItem(
        STORAGE_KEYS.HOME_TAB_WEIGHTS,
        JSON.stringify(state.homeTabWeights),
      ).catch(console.warn);
    }
  }, [state.homeTabWeights, state.isLoading]);

  /* ---------- 同步首页标签隐藏状态到 AsyncStorage ---------- */
  useEffect(() => {
    if (!state.isLoading) {
      AsyncStorage.setItem(
        STORAGE_KEYS.HOME_TAB_HIDDEN,
        JSON.stringify(state.homeTabHidden),
      ).catch(console.warn);
    }
  }, [state.homeTabHidden, state.isLoading]);

  /* ---------- 同步简洁模式到 AsyncStorage ---------- */
  useEffect(() => {
    if (!state.isLoading) {
      AsyncStorage.setItem(
        STORAGE_KEYS.SIMPLE_MODE,
        JSON.stringify(state.simpleMode),
      ).catch(console.warn);
    }
  }, [state.simpleMode, state.isLoading]);

  const value = useMemo<AppContextType>(
    () => ({
      state,
      addSubscription,
      addSubscriptions,
      updateSubscription,
      deleteSubscription,
      addContentFilter,
      addContentFilters,
      updateContentFilter,
      deleteContentFilter,
      saveProfile,
      updateProfile,
      deleteProfile,
      saveArProfile,
      updateArProfile,
      deleteArProfile,
      setApiKey,
      addFavorite,
      removeFavorite,
      isFavorite,
      upsertDraft,
      deleteDraft,
      setDataSourceWeights,
      setHomeTabWeights,
      setHomeTabHidden,
      setSimpleMode,
    }),
    [
      state,
      addSubscription,
      addSubscriptions,
      updateSubscription,
      deleteSubscription,
      addContentFilter,
      addContentFilters,
      updateContentFilter,
      deleteContentFilter,
      saveProfile,
      updateProfile,
      deleteProfile,
      saveArProfile,
      updateArProfile,
      deleteArProfile,
      setApiKey,
      addFavorite,
      removeFavorite,
      isFavorite,
      upsertDraft,
      deleteDraft,
      setDataSourceWeights,
      setHomeTabWeights,
      setHomeTabHidden,
      setSimpleMode,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
};

/* ------------------------------------------------------------------ */
/*  Hook                                                               */
/* ------------------------------------------------------------------ */

export const useAppContext = (): AppContextType => {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useAppContext must be used within an AppProvider');
  }
  return context;
};
