import React, { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppContext } from '../../context/AppContext';
import { useThemePreference } from '../../context/ThemeContext';
import { CheckboxChoiceList } from '../../components/CheckboxChoiceList';
import { SettingsPageShell } from './SettingsPageShell';

const SELECT_ALL = 'selectAll';
const HIDE_TIPS = 'hideTips';
const USE_DEFAULT_SETTINGS = 'useDefaultSettings';

export default function SimpleModeScreen() {
  const { state, setSimpleMode } = useAppContext();
  const { setThemeMode } = useThemePreference();
  const { t } = useTranslation();
  const { simpleMode } = state;

  const allSelected = simpleMode.hideTips && simpleMode.useDefaultSettings;

  const selectedValues = useMemo(() => {
    const values: string[] = [];
    if (allSelected) values.push(SELECT_ALL);
    if (simpleMode.hideTips) values.push(HIDE_TIPS);
    if (simpleMode.useDefaultSettings) values.push(USE_DEFAULT_SETTINGS);
    return values;
  }, [allSelected, simpleMode.hideTips, simpleMode.useDefaultSettings]);

  const applySettings = useCallback(
    (hideTips: boolean, useDefaultSettings: boolean) => {
      void setSimpleMode({ hideTips, useDefaultSettings });
      if (useDefaultSettings) {
        void setThemeMode('auto');
      }
    },
    [setSimpleMode, setThemeMode],
  );

  const handleToggle = useCallback(
    (value: string) => {
      if (value === SELECT_ALL) {
        applySettings(!allSelected, !allSelected);
        return;
      }
      if (value === HIDE_TIPS) {
        applySettings(!simpleMode.hideTips, simpleMode.useDefaultSettings);
        return;
      }
      if (value === USE_DEFAULT_SETTINGS) {
        applySettings(simpleMode.hideTips, !simpleMode.useDefaultSettings);
      }
    },
    [allSelected, applySettings, simpleMode.hideTips, simpleMode.useDefaultSettings],
  );

  return (
    <SettingsPageShell>
      <CheckboxChoiceList
        selectedValues={selectedValues}
        onToggle={handleToggle}
        options={[
          { value: SELECT_ALL, label: t('profile.simpleModeSelectAll') },
          { value: HIDE_TIPS, label: t('profile.simpleModeHideTips') },
          { value: USE_DEFAULT_SETTINGS, label: t('profile.simpleModeUseDefaultSettings') },
        ]}
      />
    </SettingsPageShell>
  );
}
