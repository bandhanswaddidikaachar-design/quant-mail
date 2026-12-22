import React, { useMemo } from 'react';
import { Platform, Text, View } from 'react-native';
import { makeStyles } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/spacing';
import { openExternalUrl } from '../lib/mail-utils';
import {
  parseQuantyMarkdown,
  type QuantyBlockNode,
  type QuantyInlineNode,
} from '../lib/quanty-markdown';

/**
 * Renders assistant text through the pure token parser. Every string is drawn by a React
 * Native <Text>; no HTML, WebView or entity decoding is involved. Links only open after the
 * parser's https/mailto allowlist has accepted them.
 */
export function QuantyMarkdown({ text, textStyle, live }: {
  text: string;
  textStyle?: unknown;
  /** Marks the text blocks as a polite live region (Android; iOS is announced by the host). */
  live?: boolean;
}): React.ReactNode {
  const region = live ? ('polite' as const) : undefined;
  const styles = useStyles();
  const blocks = useMemo(() => parseQuantyMarkdown(text), [text]);

  const inline = (nodes: QuantyInlineNode[], keyPrefix: string): React.ReactNode[] =>
    nodes.map((node, index) => {
      const key = `${keyPrefix}-${index}`;
      switch (node.kind) {
        case 'text':
          return <Text key={key}>{node.text}</Text>;
        case 'strong':
          return <Text key={key} style={styles.strong}>{inline(node.children, key)}</Text>;
        case 'emphasis':
          return <Text key={key} style={styles.emphasis}>{inline(node.children, key)}</Text>;
        case 'code':
          return <Text key={key} style={styles.inlineCode}>{node.text}</Text>;
        case 'link':
          return (
            <Text
              key={key}
              style={styles.link}
              accessibilityRole="link"
              onPress={() => { void openExternalUrl(node.href); }}
            >
              {inline(node.children, key)}
            </Text>
          );
      }
    });

  const block = (node: QuantyBlockNode, index: number): React.ReactNode => {
    const key = `b${index}`;
    switch (node.kind) {
      case 'paragraph':
        return <Text key={key} selectable accessibilityLiveRegion={region} style={[styles.body, textStyle]}>{inline(node.children, key)}</Text>;
      case 'heading':
        return (
          <Text key={key} selectable accessibilityRole="header" accessibilityLiveRegion={region} style={[styles.body, styles.heading]}>
            {inline(node.children, key)}
          </Text>
        );
      case 'code':
        return (
          <View key={key} style={styles.codeBlock}>
            <Text selectable style={styles.codeText}>{node.text}</Text>
          </View>
        );
      case 'list':
        return (
          <View key={key} style={styles.list}>
            {node.items.map((item, i) => (
              <View key={`${key}-${i}`} style={styles.listRow}>
                <Text style={[styles.body, styles.marker]}>{node.ordered ? `${node.start + i}.` : '\u2022'}</Text>
                <Text selectable accessibilityLiveRegion={region} style={[styles.body, styles.listText, textStyle]}>{inline(item, `${key}-${i}`)}</Text>
              </View>
            ))}
          </View>
        );
    }
  };

  return <View style={styles.root}>{blocks.map(block)}</View>;
}

const useStyles = makeStyles((colors) => ({
  root: { gap: spacing.sm },
  body: {
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    lineHeight: typography.lineHeights.sm,
  },
  heading: {
    fontSize: typography.fontSizes.base,
    lineHeight: typography.lineHeights.base,
    fontWeight: typography.fontWeights.bold,
  },
  strong: { fontWeight: typography.fontWeights.bold },
  emphasis: { fontStyle: 'italic' as const },
  link: { color: colors.accent, textDecorationLine: 'underline' as const },
  inlineCode: {
    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
    backgroundColor: colors.surfaceElevated,
  },
  codeBlock: {
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    backgroundColor: colors.surfaceElevated,
    padding: spacing.sm,
  },
  codeText: {
    color: colors.text,
    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
    fontSize: typography.fontSizes.xs,
    lineHeight: typography.lineHeights.xs,
  },
  list: { gap: spacing.xs },
  listRow: { flexDirection: 'row', gap: spacing.sm },
  marker: { minWidth: 16, textAlign: 'right' as const },
  listText: { flex: 1 },
}));
