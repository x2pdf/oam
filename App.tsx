import React, { useEffect, useState } from 'react';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import './src/i18n'; // Initialize i18n
import { initArweaveCacheDatabase } from './src/arweave/list/cache/database';
import { initDatabase } from './src/storage/database';
import { hydratePasswordGuard } from './src/wallet/passwordGuard';
import { recoverPendingKeystoreChange } from './src/wallet/keystoreTransaction';
import { clearTempJwkFiles } from './src/arweave/wallet/backup/saveJwkJson';
import { loadCacheMap } from './src/adapter/cacheMapService';
import { getRemoteImageRoot } from './src/adapter/remoteImageStore';
import { Platform, AppState } from 'react-native';
import { AppProvider, useAppContext } from './src/context/AppContext';
import { ThemeProvider, useThemePreference } from './src/context/ThemeContext';
import { WalletSessionProvider } from './src/wallet/WalletSessionContext';
import { McpBridgeProvider } from './src/mcp/McpBridgeProvider';
import AppNavigator from './src/navigation/AppNavigator';
import SplashScreen from './src/components/SplashScreen';
import { ImageLightboxHost } from './src/components/ImageLightbox';
import { clearTempLogFiles, flushLogs } from './src/utils/logger';
import { initializeUploadManager } from './src/arweave/upload/uploadManager';

const SPLASH_MIN_DURATION_MS = 2000;

function AppContent() {
  const { state } = useAppContext();
  const { isDark } = useThemePreference();
  const [minDurationElapsed, setMinDurationElapsed] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setMinDurationElapsed(true), SPLASH_MIN_DURATION_MS);
    return () => clearTimeout(timer);
  }, []);

  const showSplash = state.isLoading || !minDurationElapsed;

  if (showSplash) {
    return <SplashScreen />;
  }

  return (
    <>
      <StatusBar style={isDark ? 'light' : 'dark'} />
      <AppNavigator />
      <ImageLightboxHost />
    </>
  );
}

/**
 * OAM (Onchain Attachment Message) — 应用根组件
 *
 * Provider 层次（由外到内）：
 *   SafeAreaProvider → ThemeProvider → AppProvider → WalletSessionProvider → AppContent
 */
export default function App() {
  useEffect(() => {
    // Buffered log lines must survive being backgrounded or killed.
    const onAppStateChange = (nextState: string) => {
      if (nextState !== 'active') void flushLogs();
    };
    const subscription = AppState.addEventListener('change', onAppStateChange);
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    // Web OPFS has a small handle pool; open cache DBs sequentially.
    void (async () => {
      try {
        // Restore the persisted wrong-password counter before any password prompt can open.
        await hydratePasswordGuard();
        // Finish/roll back a keystore change interrupted by a crash.
        await recoverPendingKeystoreChange().catch((e) => {
          console.warn('Failed to recover pending keystore change:', e);
        });
        // A JWK backup copy left in the cache by an interrupted share must not linger.
        await clearTempJwkFiles().catch(() => {});
        await clearTempLogFiles().catch(() => {});
        await initDatabase();
        await loadCacheMap();
        if (Platform.OS !== 'web') {
          await getRemoteImageRoot().catch(() => {});
        }
        await initArweaveCacheDatabase();
      } catch (e) {
        console.warn('Failed to initialize cache database:', e);
      }
      // Resume an upload that was interrupted while the app was backgrounded or
      // killed. The signed transaction is on disk, so no password is needed.
      await initializeUploadManager().catch((e) => {
        console.warn('Failed to initialize the upload manager:', e);
      });
    })();
  }, []);

  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <AppProvider>
          <McpBridgeProvider>
            <WalletSessionProvider>
              <AppContent />
            </WalletSessionProvider>
          </McpBridgeProvider>
        </AppProvider>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}
