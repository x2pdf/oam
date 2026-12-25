import React from 'react';
import { StyleProp, StyleSheet, TextStyle, View, ViewStyle } from 'react-native';
import { Text, TouchableRipple, useTheme } from 'react-native-paper';
import { Ionicons } from '@expo/vector-icons';

export type CheckboxChoiceOption = {
  value: string;
  label: string;
};

type Props = {
  selectedValues: readonly string[];
  onToggle: (value: string) => void;
  options: readonly CheckboxChoiceOption[];
  itemStyle?: StyleProp<ViewStyle>;
  labelStyle?: StyleProp<TextStyle>;
};

/**
 * Cross-platform multi-select list.
 * Matches RadioChoiceList row layout, with a visible checkbox on every platform.
 */
export function CheckboxChoiceList({
  selectedValues,
  onToggle,
  options,
  itemStyle,
  labelStyle,
}: Props) {
  const theme = useTheme();

  return (
    <View>
      {options.map((option) => {
        const selected = selectedValues.includes(option.value);
        return (
          <TouchableRipple
            key={option.value}
            onPress={() => onToggle(option.value)}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: selected }}
            borderless
          >
            <View style={[styles.item, itemStyle]}>
              <Text
                variant="bodyLarge"
                style={[styles.label, { color: theme.colors.onSurface }, labelStyle]}
              >
                {option.label}
              </Text>
              <View
                style={[
                  styles.checkboxOuter,
                  {
                    borderColor: selected
                      ? theme.colors.primary
                      : theme.colors.onSurfaceVariant,
                    backgroundColor: selected ? theme.colors.primary : 'transparent',
                  },
                ]}
              >
                {selected ? (
                  <Ionicons name="checkmark" size={15} color={theme.colors.onPrimary} />
                ) : null}
              </View>
            </View>
          </TouchableRipple>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 8,
    minHeight: 48,
  },
  label: {
    flexShrink: 1,
    flexGrow: 1,
    paddingRight: 12,
  },
  checkboxOuter: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
