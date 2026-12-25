import React, { useCallback, useMemo, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Button, Checkbox, Text, TextInput, useTheme } from 'react-native-paper';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import { useAppContext } from '../../context/AppContext';
import {
  getHiddenHomeTabIds,
  getHomeTabOrder,
  normalizeHomeTabHidden,
  normalizeHomeTabWeights,
  type HomeTabId,
} from '../../constants';
import { RootStackParamList } from '../../types';
import { SettingsPageShell } from './SettingsPageShell';

const HOME_TAB_LABEL_KEYS: Record<HomeTabId, string> = {
  square: 'home.tabs.square',
  following: 'home.tabs.following',
  messages: 'home.tabs.messages',
  self: 'home.tabs.home',
};

type Props = NativeStackScreenProps<RootStackParamList, 'HomeTabWeights'>;

export default function HomeTabWeightsScreen({ navigation }: Props) {
  const theme = useTheme();
  const { t } = useTranslation();
  const { state, setHomeTabWeights, setHomeTabHidden } = useAppContext();
  const [localHomeTabWeights, setLocalHomeTabWeights] = useState(() =>
    normalizeHomeTabWeights(state.homeTabWeights),
  );
  const [localHomeTabHidden, setLocalHomeTabHidden] = useState(() =>
    normalizeHomeTabHidden(state.homeTabHidden),
  );
  const tabOrder = useMemo(
    () => getHomeTabOrder(localHomeTabWeights, localHomeTabHidden),
    [localHomeTabWeights, localHomeTabHidden],
  );
  const hiddenTabIds = useMemo(
    () => getHiddenHomeTabIds(localHomeTabHidden),
    [localHomeTabHidden],
  );

  const updateLocalHomeTabWeight = (id: HomeTabId, val: string) => {
    const num = parseInt(val, 10);
    if (!isNaN(num)) {
      setLocalHomeTabWeights((prev) => ({ ...prev, [id]: num }));
    } else if (val === '') {
      setLocalHomeTabWeights((prev) => ({ ...prev, [id]: 1 }));
    }
  };

  const toggleLocalHomeTabHidden = (id: HomeTabId) => {
    if (id === 'messages') return;
    setLocalHomeTabHidden((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleSave = useCallback(async () => {
    await Promise.all([
      setHomeTabWeights(normalizeHomeTabWeights(localHomeTabWeights)),
      setHomeTabHidden(normalizeHomeTabHidden(localHomeTabHidden)),
    ]);
    navigation.goBack();
  }, [localHomeTabWeights, localHomeTabHidden, setHomeTabWeights, setHomeTabHidden, navigation]);

  const renderHideToggle = (id: HomeTabId, checked: boolean) => (
    <Pressable
      onPress={() => toggleLocalHomeTabHidden(id)}
      style={styles.hideToggle}
      accessibilityRole="checkbox"
      accessibilityState={{ checked }}
      accessibilityLabel={`${t('profile.homeTabHide')} ${t(HOME_TAB_LABEL_KEYS[id])}`}
    >
      <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
        {t('profile.homeTabHide')}
      </Text>
      <View pointerEvents="none">
        <Checkbox status={checked ? 'checked' : 'unchecked'} />
      </View>
    </Pressable>
  );

  return (
    <SettingsPageShell>
      {tabOrder.map((id) => (
        <View key={id} style={styles.weightItem}>
          <View style={styles.weightHeader}>
            <Text variant="titleSmall" style={{ color: theme.colors.onSurface }}>
              {t(HOME_TAB_LABEL_KEYS[id])}
            </Text>
            {id !== 'messages' && renderHideToggle(id, false)}
          </View>
          <TextInput
            mode="outlined"
            dense
            label={t('profile.weightLabel')}
            value={String(localHomeTabWeights[id])}
            onChangeText={(val) => updateLocalHomeTabWeight(id, val)}
            keyboardType="numeric"
            style={styles.weightInput}
          />
        </View>
      ))}
      {hiddenTabIds.length > 0 && (
        <View style={styles.hiddenSection}>
          <Text
            variant="titleSmall"
            style={[styles.hiddenTitle, { color: theme.colors.onSurface }]}
          >
            {t('profile.homeTabHiddenTitle')}
          </Text>
          {hiddenTabIds.map((id) => (
            <View key={id} style={styles.hiddenItem}>
              <Text variant="titleSmall" style={{ color: theme.colors.onSurface }}>
                {t(HOME_TAB_LABEL_KEYS[id])}
              </Text>
              {renderHideToggle(id, true)}
            </View>
          ))}
          <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
            {t('profile.homeTabHiddenHint')}
          </Text>
        </View>
      )}
      <Text variant="bodySmall" style={{ marginTop: 8, color: theme.colors.onSurfaceVariant }}>
        {t('profile.homeTabWeightHint')}
      </Text>
      <Button mode="contained" onPress={() => void handleSave()} style={styles.saveButton}>
        {t('common.save')}
      </Button>
    </SettingsPageShell>
  );
}

const styles = StyleSheet.create({
  weightItem: {
    marginBottom: 16,
  },
  weightHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 4,
    minHeight: 36,
  },
  hideToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 12,
  },
  weightInput: {
    height: 40,
  },
  hiddenSection: {
    marginBottom: 8,
  },
  hiddenTitle: {
    marginBottom: 4,
  },
  hiddenItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 44,
  },
  saveButton: {
    marginTop: 16,
    borderRadius: 8,
  },
});
