import React from 'react';
import { TouchableOpacity } from 'react-native';
import { Sparkles } from 'lucide-react-native';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { radii } from '../theme/spacing';

/**
 * The Quanty entry point at the right end of the search pill. The pill (native-5) renders it in its
 * `trailing` slot and passes the callback; the pill never opens Quanty itself. 44x44 touch target.
 */
export function QuantyPillButton({ onPress }: { onPress: () => void }): React.ReactNode {
  const styles = useStyles();
  const { colors } = useTheme();
  return (
    <TouchableOpacity
      style={styles.button}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel="Ask Quanty"
      accessibilityHint="Opens the Quanty assistant"
    >
      <Sparkles size={20} color={colors.brand} />
    </TouchableOpacity>
  );
}

const useStyles = makeStyles((colors) => ({
  button: {
    width: 44,
    height: 44,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.brandSubtle,
  },
}));
