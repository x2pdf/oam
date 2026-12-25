import React, { useCallback, useState, useRef, useMemo, useEffect } from 'react';
import {
  View,
  FlatList,
  StyleSheet,
  ActivityIndicator,
  RefreshControl,
  TouchableOpacity,
  StatusBar,
  Platform,
} from 'react-native';
import { scrollFill } from '../theme/scroll';
import { useListColumnLayout } from '../theme/layout';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text, useTheme, Button, Snackbar, FAB, TextInput as PaperTextInput, Checkbox, Searchbar, IconButton } from 'react-native-paper';
import { useFocusEffect, useNavigation, useScrollToTop } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import TabPager, { TabPagerRef } from '../components/TabPager';
import { useTranslation } from 'react-i18next';
import { InputDataItem, RootStackParamList } from '../types';
import { useAppContext } from '../context/AppContext';
import { InputDataCard } from '../components/InputDataCard';
import { CopyableAddress } from '../components/CopyableAddress';
import { shortenAddress, BLACK_HOLE_ADDRESS } from '../utils/address';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { FILTER_STATE_KEY, getHomeTabOrder, type HomeTabId } from '../constants';
import { useThemePreference } from '../context/ThemeContext';
import { isBlackHoleAddress } from '../utils/address';
import { cacheService } from '../datasource/cacheService';
import { dataRepository } from '../datasource/DataRepository';
import {
  ALL_SEARCH_MEDIA_TYPES,
  SearchMediaType,
  searchLocalMessages,
} from '../datasource/messageSearch';
import { applyContentFilters } from '../utils/contentFilterApply';
import {
  isDesktopLockPolicy,
  usePasswordLockRemaining,
  useWalletSession,
} from '../wallet/WalletSessionContext';
import {
  getUnlockedWallet,
  isSessionUnlocked,
  INVALID_PASSWORD_ERROR,
  NO_KEYSTORE_ERROR,
  PASSWORD_LOCKED_ERROR,
} from '../wallet/session';
import { AppModal } from '../components/AppModal';
import { getHeaderChrome } from '../theme';
import { useOutlineFrameStyle } from '../theme/surfaces';
import { validatePaymentPasswordLength, PAYMENT_PASSWORD_MAX_LENGTH, PAYMENT_PASSWORD_KEYBOARD_TYPE } from '../wallet/passwordRules';

type NavProp = NativeStackNavigationProp<RootStackParamList>;

/* ------------------------------------------------------------------ */
/*  主页屏幕                                                           */
/* ------------------------------------------------------------------ */

function FilterCheckbox(props: React.ComponentProps<typeof Checkbox.Android>) {
  return (
    <View style={styles.filterCheckboxBox}>
      <View style={styles.filterCheckboxInner}>
        <Checkbox.Android {...props} />
      </View>
    </View>
  );
}

export default function HomeScreen() {
  const theme = useTheme();
  const { fontScale } = useThemePreference();
  const navigation = useNavigation<NavProp>();
  const insets = useSafeAreaInsets();
  const { centered, cardWidth, listContentStyle, columnStyle } = useListColumnLayout();
  const outlineFrameStyle = useOutlineFrameStyle();
  const { state } = useAppContext();
  const { t } = useTranslation();
  const { apiKey, profile, subscriptions, isLoading: contextLoading, homeTabWeights, homeTabHidden } = state;
  const contentFilters = state.contentFilters;
  const { unlocked, unlock, lock } = useWalletSession();
  const isWriteWallet = profile?.walletType === 'write';

  const headerChrome = getHeaderChrome(theme);
  const tabActiveColor = theme.dark ? theme.colors.onSurface : '#FFFFFF';
  const tabInactiveColor = theme.dark ? theme.colors.onSurfaceVariant : 'rgba(255, 255, 255, 0.7)';
  const tabIndicatorColor = theme.dark ? theme.colors.primary : '#FFFFFF';

  const tabLabels = useMemo(() => ({
    square: t('home.tabs.square'),
    following: t('home.tabs.following'),
    messages: t('home.tabs.messages'),
    self: t('home.tabs.home'),
  } satisfies Record<HomeTabId, string>), [t]);

  const orderedTabIds = useMemo(
    () => getHomeTabOrder(homeTabWeights, homeTabHidden),
    [homeTabWeights, homeTabHidden],
  );
  const orderedTabIdsRef = useRef(orderedTabIds);
  orderedTabIdsRef.current = orderedTabIds;
  const leftmostTabId = orderedTabIds[0] ?? 'messages';

  // ── 仓库状态订阅 ──
  const [repoState, setRepoState] = useState(() => ({
    square: dataRepository.getState('square'),
    following: dataRepository.getState('following'),
    messages: dataRepository.getState('messages'),
    self: dataRepository.getState('self'),
  }));

  useEffect(() => {
    return dataRepository.subscribe((tabId) => {
      setRepoState(prev => ({
        ...prev,
        [tabId]: dataRepository.getState(tabId),
      }));
    });
  }, []);

  // ── 筛选状态 ──
  const [showFilterSent, setShowFilterSent] = useState(true);
  const [showFilterReceived, setShowFilterReceived] = useState(true);
  const [messageSearchVisible, setMessageSearchVisible] = useState(false);
  const [messageSearchQuery, setMessageSearchQuery] = useState('');
  const [messageSearchResults, setMessageSearchResults] = useState<InputDataItem[]>([]);
  const [messageSearchLoading, setMessageSearchLoading] = useState(false);

  const [searchMediaTypes, setSearchMediaTypes] =
    useState<SearchMediaType[]>(ALL_SEARCH_MEDIA_TYPES);
  const toggleSearchMediaType = useCallback((type: SearchMediaType) => {
    setSearchMediaTypes((prev) =>
      prev.includes(type) ? prev.filter((t) => t !== type) : [...prev, type],
    );
  }, []);

  const handleToggleMessageSearch = useCallback(() => {
    setMessageSearchVisible((prev) => {
      if (prev) setMessageSearchQuery('');
      return !prev;
    });
  }, []);
  const [showSquareAll, setShowSquareAll] = useState(false);
  const [showSquareUtf8, setShowSquareUtf8] = useState(true);
  const [showSquareOamp, setShowSquareOamp] = useState(true);
  const [showSquareRaw, setShowSquareRaw] = useState(true);
  const [filtersLoaded, setFiltersLoaded] = useState(false);

  const [activeTabId, setActiveTabId] = useState<HomeTabId | null>(null);
  const [activatedTabs, setActivatedTabs] = useState<Set<HomeTabId>>(new Set());

  const resolvedActiveTabId =
    activeTabId && orderedTabIds.includes(activeTabId) ? activeTabId : leftmostTabId;
  const pagerRef = useRef<TabPagerRef>(null);
  const activeTabIdRef = useRef<HomeTabId>(resolvedActiveTabId);
  activeTabIdRef.current = resolvedActiveTabId;
  const isWriteWalletRef = useRef(isWriteWallet);
  const skipAutoPromptRef = useRef(false);
  const homeFocusedRef = useRef(true);
  const prevUnlockedRef = useRef(unlocked);
  const classifyGenRef = useRef(0);

  const [snackbarVisible, setSnackbarVisible] = useState(false);
  const [snackbarMessage, setSnackbarMessage] = useState('');
  const [dialogVisible, setDialogVisible] = useState(false);
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [password, setPassword] = useState('');
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [unlocking, setUnlocking] = useState(false);
  const passwordLockRemainingMs = usePasswordLockRemaining(passwordVisible);
  const passwordLocked = passwordLockRemainingMs > 0;

  // 使用 Ref 存储分页参数和状态，避免 loadData 身份变化触发重复请求
  const flatListRefs = useRef<Partial<Record<HomeTabId, FlatList | null>>>({});
  const scrollToTopRef = useRef({
    scrollToTop: () => {
      flatListRefs.current[activeTabIdRef.current]?.scrollToOffset({
        offset: 0,
        animated: true,
      });
    },
  });
  useScrollToTop(scrollToTopRef);

  const initialLoadDoneRef = useRef(false);
  const prevFollowingKeyRef = useRef<string | null>(null);
  const loadMoreCooldownRef = useRef<Partial<Record<HomeTabId, number>>>({});
  const selfDataLenBeforeLoadRef = useRef(0);
  const selfSkipAutoLoadRef = useRef(false);

  // 消息标签页合并显示已发送 + 收到（按 id 去重）
  const messagesData = useMemo(() => {
    const data = repoState.messages.data;
    const map = new Map<string, InputDataItem>();
    data.forEach(item => {
      const isSent = (item.from || '').toLowerCase() === (profile?.address || '').toLowerCase();
      const isInbox = (item.to || '').toLowerCase() === (profile?.address || '').toLowerCase();
      if (showFilterSent && isSent) map.set(item.id, item);
      else if (showFilterReceived && isInbox) map.set(item.id, item);
    });
    return Array.from(map.values()).sort((a, b) => b.timestamp - a.timestamp);
  }, [repoState.messages.data, profile?.address, showFilterSent, showFilterReceived]);

  const displayedMessagesData = useMemo(() => {
    const q = messageSearchQuery.trim();
    if (q) return messageSearchResults;
    return messagesData;
  }, [messageSearchQuery, messageSearchResults, messagesData]);

  const messageSearchActive = messageSearchVisible && messageSearchQuery.trim().length > 0;

  // 广场 OAMP 筛选：仅包含 OAMP 类型的内容
  const oampFilteredData = useMemo(() => {
    return repoState.square.data.filter(item =>
      item.contentKind === 'OAMP' || item.contentKind === 'OAMP_ENCRYPTED'
    );
  }, [repoState.square.data]);

  // 广场 UTF-8 筛选：contentKind 为 UTF-8 的交易
  const utf8FilteredData = useMemo(() => {
    return repoState.square.data.filter(item => item.contentKind === 'UTF-8');
  }, [repoState.square.data]);

  // 广场 RAW 筛选：contentKind 为 RAW 的交易
  const rawFilteredData = useMemo(() => {
    return repoState.square.data.filter(item => item.contentKind === 'RAW');
  }, [repoState.square.data]);

  // 根据广场勾选项决定当前显示的数据，再套用内容过滤
  const displayedSquareData = useMemo(() => {
    const squareData = repoState.square.data;
    let result: InputDataItem[];
    if (showSquareAll) {
      result = squareData;
    } else {
      const map = new Map<string, InputDataItem>();
      if (showSquareUtf8) utf8FilteredData.forEach(i => map.set(i.id, i));
      if (showSquareOamp) oampFilteredData.forEach(i => map.set(i.id, i));
      if (showSquareRaw) rawFilteredData.forEach(i => map.set(i.id, i));
      result = Array.from(map.values()).sort((a, b) =>
        b.timestamp - a.timestamp
      );
    }
    return applyContentFilters(result, contentFilters);
  }, [
    repoState.square.data,
    showSquareAll,
    showSquareUtf8,
    showSquareOamp,
    showSquareRaw,
    utf8FilteredData,
    oampFilteredData,
    rawFilteredData,
    contentFilters,
  ]);

  // 关注页：窗口内 from/to 任一落在关注列表、且 input 非空的交易，再套用内容过滤
  const displayedFollowingData = useMemo(() => {
    const followingRawData = repoState.following.data;
    const subSet = new Set(subscriptions.map(s => s.address.toLowerCase()));
    const following = followingRawData.filter(item =>
      subSet.has((item.from || '').toLowerCase()) || subSet.has((item.to || '').toLowerCase()),
    );
    return applyContentFilters(following, contentFilters);
  }, [repoState.following.data, subscriptions, contentFilters]);

  const messagesFiltersActive = showFilterSent || showFilterReceived;
  const squareFiltersActive =
    showSquareAll || showSquareUtf8 || showSquareOamp || showSquareRaw;

  useEffect(() => {
    const q = messageSearchQuery.trim();
    if (!q || !profile?.address || !messagesFiltersActive) {
      setMessageSearchResults([]);
      setMessageSearchLoading(false);
      return;
    }

    setMessageSearchLoading(true);
    let cancelled = false;
    const timer = setTimeout(() => {
      searchLocalMessages({
        userAddress: profile.address,
        query: q,
        showSent: showFilterSent,
        showReceived: showFilterReceived,
        mediaTypes: searchMediaTypes,
      })
        .then((results) => {
          if (!cancelled) {
            setMessageSearchResults(results);
            setMessageSearchLoading(false);
          }
        })
        .catch((err) => {
          console.warn('Message search failed:', err);
          if (!cancelled) {
            setMessageSearchResults([]);
            setMessageSearchLoading(false);
          }
        });
    }, 300);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    messageSearchQuery,
    profile?.address,
    showFilterSent,
    showFilterReceived,
    messagesFiltersActive,
    searchMediaTypes,
  ]);
  const prevMessagesFiltersActiveRef = useRef(messagesFiltersActive);
  const prevSquareFiltersActiveRef = useRef(squareFiltersActive);

  const triggerRefresh = useCallback((tabId: HomeTabId) => {
    if (tabId === 'messages' && !messagesFiltersActive) return;
    if (tabId === 'square' && !squareFiltersActive) return;

    dataRepository.refresh(tabId, profile?.address, subscriptions).catch(err => {
      console.warn(`Refresh failed for ${tabId}:`, err);
    });
  }, [profile?.address, subscriptions, messagesFiltersActive, squareFiltersActive]);

  const triggerLoadMore = useCallback((tabId: HomeTabId) => {
    if (tabId === 'messages' && !messagesFiltersActive) return;
    if (tabId === 'square' && !squareFiltersActive) return;

    loadMoreCooldownRef.current[tabId] = Date.now();
    if (tabId === 'self') {
      selfDataLenBeforeLoadRef.current = dataRepository.getState('self').data.length;
    }

    dataRepository.loadMore(tabId, profile?.address, subscriptions).catch(err => {
      console.warn(`LoadMore failed for ${tabId}:`, err);
    });
  }, [profile?.address, subscriptions, messagesFiltersActive, squareFiltersActive]);

  // ── 筛选状态持久化 ──
  useEffect(() => {
    AsyncStorage.getItem(FILTER_STATE_KEY).then(raw => {
      if (raw) {
        try {
          const s = JSON.parse(raw);
          if (typeof s.showFilterSent === 'boolean') setShowFilterSent(s.showFilterSent);
          if (typeof s.showFilterReceived === 'boolean') setShowFilterReceived(s.showFilterReceived);
          if (typeof s.showSquareAll === 'boolean') setShowSquareAll(s.showSquareAll);
          if (typeof s.showSquareUtf8 === 'boolean') setShowSquareUtf8(s.showSquareUtf8);
          if (typeof s.showSquareOamp === 'boolean') setShowSquareOamp(s.showSquareOamp);
          if (typeof s.showSquareRaw === 'boolean') setShowSquareRaw(s.showSquareRaw);
        } catch { /* ignore */ }
      }
      setFiltersLoaded(true);
    }).catch(() => setFiltersLoaded(true));
  }, []);

  useEffect(() => {
    if (!filtersLoaded) return;
    AsyncStorage.setItem(FILTER_STATE_KEY, JSON.stringify({
      showFilterSent, showFilterReceived,
      showSquareAll, showSquareUtf8, showSquareOamp, showSquareRaw,
    })).catch(() => {});

    const messagesNow = showFilterSent || showFilterReceived;
    const squareNow = showSquareAll || showSquareUtf8 || showSquareOamp || showSquareRaw;
    const messagesWas = prevMessagesFiltersActiveRef.current;
    const squareWas = prevSquareFiltersActiveRef.current;
    prevMessagesFiltersActiveRef.current = messagesNow;
    prevSquareFiltersActiveRef.current = squareNow;

    if (!messagesWas && messagesNow) {
      triggerRefresh('messages');
    }
    if (!squareWas && squareNow) {
      triggerRefresh('square');
    }
  }, [
    showFilterSent,
    showFilterReceived,
    showSquareAll,
    showSquareUtf8,
    showSquareOamp,
    showSquareRaw,
    filtersLoaded,
    triggerRefresh,
  ]);

  useEffect(() => {
    isWriteWalletRef.current = isWriteWallet;
  }, [isWriteWallet]);

  useEffect(() => {
    const selfState = repoState.self;
    if (selfState.loadingMore || selfDataLenBeforeLoadRef.current === 0) return;

    const grew = selfState.data.length > selfDataLenBeforeLoadRef.current;
    if (!grew && selfState.data.length < 5) {
      selfSkipAutoLoadRef.current = true;
    } else if (grew) {
      selfSkipAutoLoadRef.current = false;
    }
    selfDataLenBeforeLoadRef.current = 0;
  }, [repoState.self.loadingMore, repoState.self.data.length]);

  useEffect(() => {
    const wasUnlocked = prevUnlockedRef.current;
    prevUnlockedRef.current = unlocked;

    if (wasUnlocked && !unlocked) {
      // Reprocess all data to wipe decrypted content
      dataRepository.reprocessAll(profile?.address);

      if (
        homeFocusedRef.current &&
        activeTabIdRef.current === 'self' &&
        isWriteWalletRef.current &&
        !skipAutoPromptRef.current
      ) {
        setPasswordVisible(true);
      }
      return;
    }

    if (!wasUnlocked && unlocked) {
      dataRepository.reprocessAll(profile?.address);
      if (activeTabIdRef.current === 'self' && profile?.address) {
        selfSkipAutoLoadRef.current = false;
        dataRepository.loadMore('self', profile.address, subscriptions).catch(err => {
          console.warn('LoadMore failed for self after unlock:', err);
        });
      }
    }
  }, [unlocked, profile?.address, subscriptions]);

  const activateTab = useCallback(async (tabId: HomeTabId) => {
    if (activatedTabs.has(tabId)) return;
    setActivatedTabs(prev => new Set(prev).add(tabId));

    // 1. Initial load from cache
    await dataRepository.initializeTab(tabId, profile?.address, subscriptions);
    // 2. Trigger network refresh
    triggerRefresh(tabId);
  }, [activatedTabs, profile?.address, subscriptions, triggerRefresh]);

  const applyTabIndex = useCallback((next: number) => {
    const nextId = orderedTabIdsRef.current[next];
    if (!nextId || nextId === activeTabIdRef.current) return;
    const fromId = activeTabIdRef.current;
    activeTabIdRef.current = nextId;
    setActiveTabId(nextId);

    // Activate tab on demand
    activateTab(nextId);

    if (nextId === 'self') {
      skipAutoPromptRef.current = false;
      if (isWriteWalletRef.current && !isSessionUnlocked()) {
        setPasswordVisible(true);
      }
    } else if (fromId === 'self' && isDesktopLockPolicy()) {
      skipAutoPromptRef.current = false;
      setPasswordVisible(false);
      setPassword('');
      setPasswordError(null);
      lock();
    }
  }, [lock, activateTab]);

  const handleUnlock = async () => {
    if (passwordLocked) return;
    if (!password) {
      setPasswordError(t('send.passwordLabel'));
      return;
    }
    const lengthRuleKey = validatePaymentPasswordLength(password);
    if (lengthRuleKey) {
      setPasswordError(t(lengthRuleKey));
      return;
    }
    setUnlocking(true);
    setPasswordError(null);
    try {
      await unlock(password);
      skipAutoPromptRef.current = false;
      setPasswordVisible(false);
      setPassword('');
    } catch (e: any) {
      if (e?.name === NO_KEYSTORE_ERROR) {
        setPasswordError(t('send.noPrivateKey'));
      } else if (e?.name === PASSWORD_LOCKED_ERROR) {
        setPasswordError(null);
      } else if (e?.name === INVALID_PASSWORD_ERROR) {
        setPasswordError(t('home.passwordIncorrect'));
      } else {
        setPasswordError(t('home.passwordIncorrect'));
      }
    } finally {
      setUnlocking(false);
    }
  };

  const dismissPasswordDialog = () => {
    if (unlocking) return;
    skipAutoPromptRef.current = true;
    setPasswordVisible(false);
    setPassword('');
    setPasswordError(null);
  };

  useEffect(() => {
    if (contextLoading || !filtersLoaded || initialLoadDoneRef.current) return;
    initialLoadDoneRef.current = true;

    (async () => {
      // Preload cache for all tabs so non-default tabs (e.g. messages) are ready on cold start.
      await Promise.all(
        orderedTabIds.map((tabId) =>
          dataRepository.initializeTab(tabId, profile?.address, subscriptions),
        ),
      );
      setActivatedTabs((prev) => new Set(prev).add(leftmostTabId));
      triggerRefresh(leftmostTabId);
    })();
  }, [
    contextLoading,
    filtersLoaded,
    leftmostTabId,
    orderedTabIds,
    profile?.address,
    subscriptions,
    triggerRefresh,
  ]);

  useEffect(() => {
    if (contextLoading || activeTabId != null) return;
    setActiveTabId(leftmostTabId);
  }, [contextLoading, activeTabId, leftmostTabId]);

  // 当前标签被隐藏时，回退到剩余标签中最靠左的一个并激活它
  useEffect(() => {
    if (contextLoading || activeTabId == null) return;
    if (activeTabId === resolvedActiveTabId) return;
    const fromId = activeTabId;
    setActiveTabId(resolvedActiveTabId);
    activeTabIdRef.current = resolvedActiveTabId;
    activateTab(resolvedActiveTabId);
    if (fromId === 'self' && isDesktopLockPolicy()) {
      skipAutoPromptRef.current = false;
      setPasswordVisible(false);
      setPassword('');
      setPasswordError(null);
      lock();
    }
  }, [contextLoading, activeTabId, resolvedActiveTabId, activateTab, lock]);

  useEffect(() => {
    if (
      resolvedActiveTabId === 'self' &&
      homeFocusedRef.current &&
      isWriteWallet &&
      !isSessionUnlocked() &&
      !skipAutoPromptRef.current
    ) {
      setPasswordVisible(true);
    }
  }, [resolvedActiveTabId, isWriteWallet]);

  const followingQueryKey = useMemo(
    () => subscriptions.map(s => s.address.trim().toLowerCase()).filter(Boolean).sort().join(','),
    [subscriptions],
  );

  useEffect(() => {
    if (!initialLoadDoneRef.current) return;
    if (!orderedTabIdsRef.current.includes('following')) return;
    if (prevFollowingKeyRef.current === null) {
      prevFollowingKeyRef.current = followingQueryKey;
      return;
    }
    if (prevFollowingKeyRef.current === followingQueryKey) return;
    prevFollowingKeyRef.current = followingQueryKey;
    triggerRefresh('following');
  }, [followingQueryKey, triggerRefresh]);

  useFocusEffect(
    useCallback(() => {
      homeFocusedRef.current = true;
      if (
        activeTabIdRef.current === 'self' &&
        isWriteWalletRef.current &&
        !isSessionUnlocked()
      ) {
        skipAutoPromptRef.current = false;
        setPasswordVisible(true);
      }
      return () => {
        homeFocusedRef.current = false;
        if (isDesktopLockPolicy()) {
          skipAutoPromptRef.current = false;
          setPasswordVisible(false);
          setPassword('');
          setPasswordError(null);
          lock();
        }
      };
    }, [lock]),
  );

  const skipPageEventRef = useRef(false);

  useEffect(() => {
    skipPageEventRef.current = true;
    const timer = setTimeout(() => {
      skipPageEventRef.current = false;
    }, 400);
    return () => clearTimeout(timer);
  }, [orderedTabIds]);

  const onTabPress = (index: number) => {
    skipPageEventRef.current = false;
    applyTabIndex(index);
    pagerRef.current?.setPage(index);
  };

  const onPageSelected = (e: any) => {
    if (skipPageEventRef.current) return;
    applyTabIndex(e.nativeEvent.position);
  };

  const showCopiedSnackbar = useCallback(() => {
    setSnackbarMessage(t('common.copied'));
    setSnackbarVisible(true);
  }, [t]);

  const handleItemPress = useCallback(
    (item: InputDataItem) => {
      navigation.navigate('InputDataDetail', { item });
    },
    [navigation],
  );

  const handleInteraction = useCallback((item: InputDataItem) => {
    if (!profile) {
      setSnackbarMessage(t('home.noAddressError'));
      setSnackbarVisible(true);
      return;
    }
    if (profile.walletType === 'read') {
      setDialogVisible(true);
      return;
    }
    navigation.navigate('Interaction', { item });
  }, [profile, t, navigation]);

  const renderItem = useCallback(
    ({ item }: { item: InputDataItem }) => (
      <InputDataCard
        item={item}
        cardWidth={cardWidth}
        onPress={() => handleItemPress(item)}
        onInteraction={handleInteraction}
      />
    ),
    [cardWidth, handleItemPress, handleInteraction],
  );

  const keyExtractor = useCallback((item: InputDataItem) => item.id, []);

  const renderList = (data: InputDataItem[], tabId: HomeTabId) => {
    const isSquareList = tabId === 'square';
    const isFollowingList = tabId === 'following';
    const isMessagesList = tabId === 'messages';
    const isSelfList = tabId === 'self';
    const state = repoState[tabId];
    const filtersInactive =
      (isMessagesList && !messagesFiltersActive) || (isSquareList && !squareFiltersActive);
    const isMessageSearchActive = isMessagesList && messageSearchActive;
    const displayData = filtersInactive ? [] : data;

    if (!isSquareList && !isFollowingList && !profile?.address) {
      return (
        <View style={styles.centerContainer}>
          <Text variant="bodyLarge" style={{ color: theme.colors.error, textAlign: 'center', padding: 20 }}>
            {t('home.noAddressError')}
          </Text>
        </View>
      );
    }

    if (isSelfList && profile?.address && !isWriteWallet) {
      return (
        <View style={styles.centerContainer}>
          <Text variant="bodyLarge" style={{ color: theme.colors.onSurfaceVariant, textAlign: 'center', padding: 20 }}>
            {t('home.readOnlyCannotDecrypt')}
          </Text>
        </View>
      );
    }

    if (isSelfList && isWriteWallet && !unlocked) {
      return (
        <View style={styles.centerContainer}>
          <Text variant="bodyLarge" style={{ color: theme.colors.onSurfaceVariant, textAlign: 'center', padding: 20 }}>
            {t('home.unlockHint')}
          </Text>
          <Button mode="contained" onPress={() => {
            skipAutoPromptRef.current = false;
            setPasswordError(null);
            setPasswordVisible(true);
          }}>
            {t('home.unlockButton')}
          </Button>
        </View>
      );
    }

    if (!filtersInactive && state.loading && displayData.length === 0 && !isMessageSearchActive) {
      return (
        <View style={styles.centerContainer}>
          <ActivityIndicator size="large" color={theme.colors.primary} />
          <Text style={{ marginTop: 12 }}>{t('home.loadingData', { tab: tabLabels[tabId] })}</Text>
        </View>
      );
    }

    return (
      <FlatList
        ref={(ref) => { flatListRefs.current[tabId] = ref; }}
        style={scrollFill}
        data={displayData}
        renderItem={renderItem}
        keyExtractor={keyExtractor}
        contentContainerStyle={[
          styles.listContent,
          listContentStyle,
          displayData.length === 0 && { flexGrow: 1 },
        ]}
        showsVerticalScrollIndicator={false}
        ItemSeparatorComponent={() => <View style={styles.separator} />}
        refreshControl={
          Platform.OS !== 'web' ? (
            <RefreshControl
              refreshing={state.refreshing}
              onRefresh={() => triggerRefresh(tabId)}
              colors={[theme.colors.primary]}
              tintColor={theme.colors.primary}
              enabled={true}
            />
          ) : undefined
        }
        onEndReached={() => {
          if (isMessageSearchActive) return;
          if (!state.hasMore || state.loadingMore || state.refreshing || state.loading) return;

          const lastTrigger = loadMoreCooldownRef.current[tabId] ?? 0;
          if (Date.now() - lastTrigger < 500) return;

          if (tabId === 'self' && displayData.length < 5 && selfSkipAutoLoadRef.current) return;

          triggerLoadMore(tabId);
        }}
        onEndReachedThreshold={0.2}
        ListFooterComponent={
          !filtersInactive && displayData.length > 0 && !isMessageSearchActive ? (
            <View style={styles.footerContainer}>
              {state.loadingMore ? (
                <ActivityIndicator size="small" color={theme.colors.primary} />
              ) : state.hasMore ? (
                <Button mode="text" onPress={() => triggerLoadMore(tabId)}>
                  {t('home.loadMore')}
                </Button>
              ) : !state.hasMore && displayData.length > 0 ? (
                <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
                  {t('home.noMoreData')}
                </Text>
              ) : null}
            </View>
          ) : null
        }
        ListEmptyComponent={
          filtersInactive ? null : (
            <View style={styles.emptyContainer}>
              {state.loadingMore ? (
                <>
                  <ActivityIndicator size="small" color={theme.colors.primary} />
                  <Text variant="bodyMedium" style={{ marginTop: 12 }}>
                    {t('home.loadingData', { tab: tabLabels[tabId] })}
                  </Text>
                </>
              ) : isMessageSearchActive ? (
                messageSearchLoading ? (
                  <>
                    <ActivityIndicator size="small" color={theme.colors.primary} />
                    <Text variant="bodyMedium" style={{ marginTop: 12 }}>
                      {t('home.messagesSearching')}
                    </Text>
                  </>
                ) : (
                  <Text variant="bodyMedium">
                    {t('home.messagesSearchNoResult')}
                  </Text>
                )
              ) : (
                <>
                  <Text variant="bodyMedium">
                    {isFollowingList && subscriptions.length === 0
                      ? t('subscriptions.noSubscriptions')
                      : isFollowingList
                        ? t('home.followingEmpty')
                        : t('home.noMessages')}
                  </Text>
                  {state.hasMore ? (
                    <Button
                      mode="text"
                      onPress={() => triggerLoadMore(tabId)}
                      style={{ marginTop: 8 }}
                    >
                      {t('home.loadMore')}
                    </Button>
                  ) : null}
                </>
              )}
            </View>
          )
        }
        ListHeaderComponent={
          <View>
            {isMessagesList && (
              <View style={[columnStyle, outlineFrameStyle, styles.filterFrame]}>
                <View style={[styles.filterRow, styles.messagesFilterRow]}>
                  <View style={styles.messageSearchSide} />
                  <View style={styles.filterCheckboxes}>
                    <TouchableOpacity
                      style={styles.filterItem}
                      onPress={() => setShowFilterSent(prev => !prev)}
                    >
                      <FilterCheckbox
                        status={showFilterSent ? 'checked' : 'unchecked'}
                        onPress={() => setShowFilterSent(prev => !prev)}
                        uncheckedColor={theme.colors.outline}
                      />
                      <Text variant="labelSmall" style={{ fontSize: Math.round(11 * fontScale) }}>{t('home.tabs.filterSent')}</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.filterItem}
                      onPress={() => setShowFilterReceived(prev => !prev)}
                    >
                      <FilterCheckbox
                        status={showFilterReceived ? 'checked' : 'unchecked'}
                        onPress={() => setShowFilterReceived(prev => !prev)}
                        uncheckedColor={theme.colors.outline}
                      />
                      <Text variant="labelSmall" style={{ fontSize: Math.round(11 * fontScale) }}>{t('home.tabs.filterReceived')}</Text>
                    </TouchableOpacity>
                  </View>
                  <View style={styles.messageSearchSide}>
                    <IconButton
                      icon={messageSearchVisible ? 'close' : 'magnify'}
                      iconColor={theme.colors.onSurface}
                      size={18}
                      style={styles.messageSearchButton}
                      accessibilityLabel={t('home.messagesSearchPlaceholder')}
                      onPress={handleToggleMessageSearch}
                    />
                  </View>
                </View>
                {messageSearchVisible && (
                  <Searchbar
                    placeholder={t('home.messagesSearchPlaceholder')}
                    onChangeText={setMessageSearchQuery}
                    value={messageSearchQuery}
                    style={[
                      styles.messageSearchBar,
                      { backgroundColor: theme.colors.elevation.level2 },
                    ]}
                    inputStyle={[
                      styles.messageSearchBarInput,
                      { fontSize: Math.round(14 * fontScale) },
                    ]}
                    loading={messageSearchLoading}
                    autoFocus
                  />
                )}
                {messageSearchVisible && (
                  <View style={styles.filterRow}>
                    {([
                      ['text', 'home.tabs.filterMediaText'],
                      ['image', 'home.tabs.filterMediaImage'],
                      ['video', 'home.tabs.filterMediaVideo'],
                      ['other', 'home.tabs.filterMediaOther'],
                    ] as [SearchMediaType, string][]).map(([type, labelKey]) => {
                      const checked = searchMediaTypes.includes(type);
                      return (
                        <TouchableOpacity
                          key={type}
                          style={styles.filterItem}
                          onPress={() => toggleSearchMediaType(type)}
                        >
                          <FilterCheckbox
                            status={checked ? 'checked' : 'unchecked'}
                            onPress={() => toggleSearchMediaType(type)}
                            uncheckedColor={theme.colors.outline}
                          />
                          <Text variant="labelSmall" style={{ fontSize: Math.round(11 * fontScale) }}>{t(labelKey)}</Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                )}
                {!messagesFiltersActive && (
                  <Text
                    variant="bodyMedium"
                    style={[styles.noFiltersHint, { color: theme.colors.onSurfaceVariant }]}
                  >
                    {t('home.noFiltersSelected')}
                  </Text>
                )}
              </View>
            )}
            {isSquareList && (
              <View style={[columnStyle, outlineFrameStyle, styles.filterFrame]}>
                <View style={styles.filterRow}>
                  <TouchableOpacity
                    style={styles.filterItem}
                    onPress={() => setShowSquareAll(prev => !prev)}
                  >
                    <FilterCheckbox
                      status={showSquareAll ? 'checked' : 'unchecked'}
                      onPress={() => setShowSquareAll(prev => !prev)}
                      uncheckedColor={theme.colors.outline}
                    />
                    <Text variant="labelSmall" style={{ fontSize: Math.round(11 * fontScale) }}>{t('home.tabs.filterAll')}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.filterItem}
                    onPress={() => setShowSquareUtf8(prev => !prev)}
                  >
                    <FilterCheckbox
                      status={showSquareUtf8 ? 'checked' : 'unchecked'}
                      onPress={() => setShowSquareUtf8(prev => !prev)}
                      uncheckedColor={theme.colors.outline}
                    />
                    <Text variant="labelSmall" style={{ fontSize: Math.round(11 * fontScale) }}>{t('home.tabs.filterUTF8')}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.filterItem}
                    onPress={() => setShowSquareOamp(prev => !prev)}
                  >
                    <FilterCheckbox
                      status={showSquareOamp ? 'checked' : 'unchecked'}
                      onPress={() => setShowSquareOamp(prev => !prev)}
                      uncheckedColor={theme.colors.outline}
                    />
                    <Text variant="labelSmall" style={{ fontSize: Math.round(11 * fontScale) }}>{t('home.tabs.filterOAMP')}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.filterItem}
                    onPress={() => setShowSquareRaw(prev => !prev)}
                  >
                    <FilterCheckbox
                      status={showSquareRaw ? 'checked' : 'unchecked'}
                      onPress={() => setShowSquareRaw(prev => !prev)}
                      uncheckedColor={theme.colors.outline}
                    />
                    <Text variant="labelSmall" style={{ fontSize: Math.round(11 * fontScale) }}>{t('home.tabs.filterRAW')}</Text>
                  </TouchableOpacity>
                </View>
                {!squareFiltersActive && (
                  <Text
                    variant="bodyMedium"
                    style={[styles.noFiltersHint, { color: theme.colors.onSurfaceVariant }]}
                  >
                    {t('home.noFiltersSelected')}
                  </Text>
                )}
              </View>
            )}
            {/* headerRow 已隐藏
            <View style={[styles.headerRow, columnStyle]}>
              <View>
                {(isSelfList || isMessagesList) && profile?.address && (
                  <CopyableAddress
                    address={profile.address}
                    variant="labelSmall"
                    style={{ color: theme.colors.primary }}
                    onCopied={showCopiedSnackbar}
                  >
                    {shortenAddress(profile.address)}
                  </CopyableAddress>
                )}
                {isSquareList && (
                  showSquareAll ? (
                    <CopyableAddress
                      address={BLACK_HOLE_ADDRESS}
                      variant="labelSmall"
                      style={{ color: theme.colors.secondary }}
                      onCopied={showCopiedSnackbar}
                    >
                      {t('home.sentTo')}: {t('send.recipientBlackHole')} {subscriptions.length > 0 ? `+ ${subscriptions.length} ${t('nav.subscriptions')}` : ''}
                    </CopyableAddress>
                  ) : (
                    <View style={{ flexDirection: 'row', gap: 8 }}>
                      {showSquareOamp && (
                        <Text variant="labelSmall" style={{ color: theme.colors.onSurfaceVariant }}>
                          {t('home.tabs.filterOAMP')}
                        </Text>
                      )}
                      {showSquareUtf8 && (
                        <Text variant="labelSmall" style={{ color: theme.colors.onSurfaceVariant }}>
                          {t('home.tabs.filterUTF8')}
                        </Text>
                      )}
                      {showSquareRaw && (
                        <Text variant="labelSmall" style={{ color: theme.colors.onSurfaceVariant }}>
                          {t('home.tabs.filterRAW')}
                        </Text>
                      )}
                    </View>
                  )
                )}
              </View>
              <Text
                variant="bodySmall"
                style={{ color: theme.colors.onSurfaceVariant }}
              >
                {t('home.totalItems', { count: data.length })}
              </Text>
            </View>
            */}
          </View>
        }
      />
    );
  };

  const activeTabIndex = Math.max(0, orderedTabIds.indexOf(resolvedActiveTabId));

  const [activeRefreshing, setActiveRefreshing] = useState(false);
  useEffect(() => {
    setActiveRefreshing(!!repoState[resolvedActiveTabId].refreshing);
  }, [resolvedActiveTabId, repoState]);

  const onFabPress = () => {
    if (!profile) {
      setSnackbarMessage(t('home.noAddressError'));
      setSnackbarVisible(true);
      return;
    }

    if (profile.walletType === 'read') {
      setDialogVisible(true);
    } else {
      navigation.navigate('SendData');
    }
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <StatusBar barStyle="light-content" backgroundColor={headerChrome.backgroundColor} translucent />
      {/* 自定义 TabBar */}
      <View style={{ backgroundColor: headerChrome.backgroundColor, paddingTop: insets.top }}>
        <View style={[
          styles.tabBar,
          { backgroundColor: headerChrome.backgroundColor, borderBottomColor: theme.colors.outline + '20' },
          centered && { width: '50%', alignSelf: 'center' },
        ]}>
          {orderedTabIds.map((tabId, index) => (
            <TouchableOpacity
              key={tabId}
              onPress={() => onTabPress(index)}
              style={[
                styles.tabItem,
                resolvedActiveTabId === tabId && { borderBottomColor: tabIndicatorColor },
              ]}
            >
              <Text
                style={[
                  styles.tabText,
                  { color: resolvedActiveTabId === tabId ? tabActiveColor : tabInactiveColor, fontSize: Math.round(14 * fontScale) },
                  resolvedActiveTabId === tabId && styles.activeTabText,
                ]}
              >
                {tabLabels[tabId]}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      </View>

      <TabPager
        key={orderedTabIds.join('-')}
        ref={pagerRef}
        style={styles.pagerView}
        initialPage={activeTabIndex}
        onPageSelected={onPageSelected}
      >
        {orderedTabIds.map((tabId) => (
          <View key={tabId} style={scrollFill}>
            {tabId === 'square' && renderList(displayedSquareData, 'square')}
            {tabId === 'following' && renderList(displayedFollowingData, 'following')}
            {tabId === 'messages' && renderList(displayedMessagesData, 'messages')}
            {tabId === 'self' && renderList(repoState.self.data, 'self')}
          </View>
        ))}
      </TabPager>

      {repoState[resolvedActiveTabId].error && (
        <View style={[styles.errorBar, { backgroundColor: theme.colors.errorContainer }]}>
          <Text style={{ color: theme.colors.onErrorContainer, flex: 1 }}>{repoState[resolvedActiveTabId].error}</Text>
          <Button onPress={() => triggerRefresh(resolvedActiveTabId)}>{t('home.retry')}</Button>
        </View>
      )}

      <Snackbar
        visible={snackbarVisible}
        onDismiss={() => setSnackbarVisible(false)}
        duration={3000}
        style={styles.snackbar}
        action={
          !apiKey
            ? {
                label: t('home.goToSettings'),
                onPress: () => {
                  navigation.navigate('Profile' as any);
                },
              }
            : undefined
        }
      >
        {snackbarMessage}
      </Snackbar>

      <AppModal
        visible={dialogVisible}
        onDismiss={() => setDialogVisible(false)}
        title={t('common.tip')}
        actions={[{ label: t('common.ok'), onPress: () => setDialogVisible(false) }]}
      >
        <Text variant="bodyMedium">
          {t('home.readOnlyWalletTip')}
        </Text>
      </AppModal>

      <AppModal
        visible={passwordVisible}
        onDismiss={dismissPasswordDialog}
        dismissable={!unlocking}
        title={t('send.passwordTitle')}
        actions={[
          { label: t('common.cancel'), onPress: dismissPasswordDialog, disabled: unlocking },
          {
            label: t('common.ok'),
            onPress: handleUnlock,
            loading: unlocking,
            disabled: unlocking || passwordLocked,
          },
        ]}
      >
        <Text variant="bodyMedium" style={{ marginBottom: 12 }}>
          {t('home.unlockHint')}
        </Text>
        <PaperTextInput
          label={t('send.passwordLabel')}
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
          error={!!passwordError || passwordLocked}
          disabled={unlocking || passwordLocked}
        />
        {passwordLocked ? (
          <Text variant="bodySmall" style={{ color: theme.colors.error, marginTop: 8 }}>
            {t('home.passwordLocked', { seconds: Math.ceil(passwordLockRemainingMs / 1000) })}
          </Text>
        ) : passwordError ? (
          <Text variant="bodySmall" style={{ color: theme.colors.error, marginTop: 8 }}>
            {passwordError}
          </Text>
        ) : null}
      </AppModal>

      <FAB
        icon={activeRefreshing ? 'autorenew' : 'refresh'}
        style={[styles.fabRefresh, { backgroundColor: theme.colors.secondaryContainer }, centered && { marginRight: '25%' }]}
        onPress={() => triggerRefresh(resolvedActiveTabId)}
        disabled={activeRefreshing}
        color={theme.colors.onSecondaryContainer}
        small
      />
      <FAB
        icon="plus"
        style={[styles.fab, { backgroundColor: theme.colors.primary }, centered && { marginRight: '25%' }]}
        onPress={onFabPress}
        color="white"
        small
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  tabBar: {
    flexDirection: 'row',
    height: 48,
    borderBottomWidth: 1,
  },
  tabItem: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    borderBottomWidth: 2,
    borderBottomColor: 'transparent',
  },
  tabText: {
    fontSize: 14,
    fontWeight: '500',
  },
  activeTabText: {
    fontWeight: '700',
  },
  pagerView: {
    flex: 1,
    minHeight: 0,
  },
  centerContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  emptyContainer: {
    padding: 40,
    alignItems: 'center',
  },
  errorBar: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 8,
    paddingHorizontal: 16,
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
  },
  listContent: {
    paddingTop: 12,
    paddingBottom: 24,
  },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  filterFrame: {
    marginBottom: 12,
  },
  noFiltersHint: {
    textAlign: 'center',
    paddingTop: 8,
    paddingBottom: 4,
    paddingHorizontal: 12,
  },
  filterRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    paddingVertical: 3,
    paddingHorizontal: 8,
    gap: 10,
    borderRadius: 12,
    overflow: 'hidden',
  },
  messagesFilterRow: {
    alignSelf: 'stretch',
    width: '100%',
    justifyContent: 'space-between',
    paddingHorizontal: 0,
  },
  filterCheckboxes: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
  },
  messageSearchSide: {
    width: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  messageSearchButton: {
    margin: 0,
    width: 28,
    height: 28,
  },
  messageSearchBar: {
    marginHorizontal: 4,
    marginBottom: 4,
    elevation: 0,
  },
  messageSearchBarInput: {
    fontSize: 14,
  },
  filterItem: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  filterCheckboxBox: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterCheckboxInner: {
    transform: [{ scale: 0.75 }],
  },
  separator: {
    height: 12,
  },
  footerContainer: {
    paddingVertical: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  snackbar: {
    bottom: 20,
  },
  fab: {
    position: 'absolute',
    margin: 16,
    right: 0,
    bottom: 0,
  },
  fabRefresh: {
    position: 'absolute',
    margin: 16,
    right: 0,
    bottom: 56,
  },
});

