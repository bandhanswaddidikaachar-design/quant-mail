import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Text, TouchableOpacity, View } from 'react-native';
// Deep import: the package entry also exports Node-only modules (node:sqlite).
import { sanitizeMailHtml } from '@quant-os/quant-mail/src/html-sanitizer';
import { makeStyles } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/spacing';
import { openExternalUrl, rn } from '../lib/mail-utils';
import { FALLBACK_IMAGE_RATIO, MAX_IMAGE_HEIGHT, imageRatio, isTrackingPixel } from '../lib/html-image';
import { quotedTailIndex, splitPlainQuoted } from '../lib/thread-reader';

export interface HtmlMessageViewProps {
  html?: string | null;
  text: string;
  allowRemoteImages: boolean;
  onBlockedImagesChange?: (count: number) => void;
  renderImageControls?: (hidden: number) => React.ReactNode;
  onOpenLink?: (url: string) => void;
}

interface InlineStyle {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  code?: boolean;
  link?: string;
}

interface InlineRun {
  text: string;
  style: InlineStyle;
}

type Block =
  | { kind: 'paragraph'; runs: InlineRun[]; quote?: boolean }
  | { kind: 'heading'; level: number; runs: InlineRun[] }
  | { kind: 'list'; ordered: boolean; marker: string; runs: InlineRun[] }
  | { kind: 'code'; text: string }
  | { kind: 'image'; uri: string; alt: string }
  | { kind: 'divider' };

interface ParsedDocument {
  blocks: Block[];
  truncated: boolean;
}

const MAX_BLOCKS = 1200;

const ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  hellip: '...',
  mdash: '-',
  ndash: '-',
  lsquo: "'",
  rsquo: "'",
  ldquo: '"',
  rdquo: '"',
  middot: '-',
  bull: '-',
  copy: '(c)',
  reg: '(r)',
  trade: '(tm)',
};

const SKIP_TAGS = new Set(['style', 'script', 'head', 'title', 'noscript', 'template']);
const BLOCK_TAGS = new Set([
  'p',
  'div',
  'section',
  'article',
  'header',
  'footer',
  'main',
  'aside',
  'table',
  'tbody',
  'thead',
  'tfoot',
  'tr',
  'td',
  'th',
  'center',
  'form',
  'address',
]);

function decodeEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, body: string) => {
    if (!body) return full;
    if (body.charAt(0) === '#') {
      const isHex = body.charAt(1) === 'x' || body.charAt(1) === 'X';
      const code = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
      if (!Number.isFinite(code) || code <= 0) return full;
      try {
        return String.fromCodePoint(code);
      } catch {
        return full;
      }
    }
    return ENTITIES[body.toLowerCase()] ?? full;
  });
}

function readAttr(attrs: string, name: string): string | null {
  const pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i');
  const match = pattern.exec(attrs);
  if (!match) return null;
  const value = match[1] ?? match[2] ?? match[3] ?? '';
  return decodeEntities(value).trim();
}

function styleKey(style: InlineStyle): string {
  return `${style.bold ? 'b' : ''}${style.italic ? 'i' : ''}${style.underline ? 'u' : ''}${
    style.code ? 'c' : ''
  }:${style.link ?? ''}`;
}

function parseHtml(html: string): ParsedDocument {
  const blocks: Block[] = [];
  const runs: InlineRun[] = [];
  let runKey = '';
  let bold = 0;
  let italic = 0;
  let underline = 0;
  let codeDepth = 0;
  let preDepth = 0;
  let quoteDepth = 0;
  let skipDepth = 0;
  let heading: number | null = null;
  let codeBuffer = '';
  let truncated = false;
  const links: string[] = [];
  const listStack: Array<{ ordered: boolean; index: number }> = [];

  const currentStyle = (): InlineStyle => {
    const style: InlineStyle = {};
    if (bold > 0) style.bold = true;
    if (italic > 0) style.italic = true;
    if (underline > 0) style.underline = true;
    if (codeDepth > 0) style.code = true;
    const link = links[links.length - 1];
    if (link) style.link = link;
    return style;
  };

  const append = (raw: string): void => {
    if (skipDepth > 0 || !raw) return;
    if (preDepth > 0) {
      codeBuffer += raw;
      return;
    }
    const text = raw.replace(/\r/g, '').replace(/\s+/g, ' ');
    if (!text) return;
    const style = currentStyle();
    const key = styleKey(style);
    const last = runs[runs.length - 1];
    if (last && runKey === key) {
      last.text += text;
    } else {
      runs.push({ text, style });
      runKey = key;
    }
  };

  const appendBreak = (): void => {
    if (skipDepth > 0) return;
    if (preDepth > 0) {
      codeBuffer += '\n';
      return;
    }
    runs.push({ text: '\n', style: currentStyle() });
    runKey = '';
  };

  const pushBlock = (block: Block): void => {
    if (blocks.length >= MAX_BLOCKS) {
      truncated = true;
      return;
    }
    blocks.push(block);
  };

  const flush = (): void => {
    if (preDepth > 0) return;
    if (runs.length === 0) {
      runKey = '';
      return;
    }
    const first = runs[0];
    const last = runs[runs.length - 1];
    if (first) first.text = first.text.replace(/^\s+/, '');
    if (last) last.text = last.text.replace(/\s+$/, '');
    const trimmed = runs.filter((run) => run.text.length > 0).map((run) => ({ ...run }));
    runs.length = 0;
    runKey = '';
    if (trimmed.length === 0) return;
    if (heading !== null) {
      pushBlock({ kind: 'heading', level: heading, runs: trimmed });
      return;
    }
    const list = listStack[listStack.length - 1];
    if (list) {
      pushBlock({
        kind: 'list',
        ordered: list.ordered,
        marker: list.ordered ? `${list.index}.` : '-',
        runs: trimmed,
      });
      return;
    }
    pushBlock({ kind: 'paragraph', runs: trimmed, quote: quoteDepth > 0 });
  };

  const tokenPattern = /<[^>]*>|[^<]+/g;
  let token: RegExpExecArray | null = tokenPattern.exec(html);
  while (token) {
    const raw = token[0];
    if (!raw.startsWith('<')) {
      append(decodeEntities(raw));
      token = tokenPattern.exec(html);
      continue;
    }

    const closing = /^<\s*\//.test(raw);
    const selfClosing = /\/\s*>$/.test(raw);
    const nameMatch = /^<\s*\/?\s*([a-zA-Z][a-zA-Z0-9:-]*)/.exec(raw);
    if (nameMatch) {
      const tag = (nameMatch[1] ?? '').toLowerCase();
      const attrs = raw.replace(/^<\s*\/?\s*[a-zA-Z][a-zA-Z0-9:-]*/, '').replace(/\/?\s*>$/, '');

      if (SKIP_TAGS.has(tag)) {
        if (closing) skipDepth = Math.max(0, skipDepth - 1);
        else if (!selfClosing) skipDepth += 1;
        token = tokenPattern.exec(html);
        continue;
      }

      if (tag === 'pre') {
        if (closing) {
          preDepth = Math.max(0, preDepth - 1);
          if (preDepth === 0 && codeBuffer.trim()) {
            pushBlock({ kind: 'code', text: codeBuffer.replace(/\n{3,}/g, '\n\n').trim() });
            codeBuffer = '';
          }
        } else if (!selfClosing) {
          flush();
          preDepth += 1;
          codeBuffer = '';
        }
        token = tokenPattern.exec(html);
        continue;
      }

      if (tag === 'br') {
        if (!closing) appendBreak();
      } else if (tag === 'hr') {
        if (!closing) {
          flush();
          pushBlock({ kind: 'divider' });
        }
      } else if (tag === 'img') {
        if (!closing) {
          const src = readAttr(attrs, 'src');
          if (src && /^https?:\/\//i.test(src)) {
            flush();
            pushBlock({ kind: 'image', uri: src, alt: readAttr(attrs, 'alt') ?? '' });
          }
        }
      } else if (/^h[1-6]$/.test(tag)) {
        if (closing) {
          flush();
          heading = null;
        } else {
          flush();
          heading = Number.parseInt(tag.slice(1), 10);
        }
      } else if (tag === 'blockquote') {
        flush();
        quoteDepth = Math.max(0, quoteDepth + (closing ? -1 : 1));
      } else if (tag === 'ul' || tag === 'ol') {
        flush();
        if (closing) {
          if (listStack.length > 0) listStack.pop();
        } else if (!selfClosing) {
          listStack.push({ ordered: tag === 'ol', index: 0 });
        }
      } else if (tag === 'li') {
        flush();
        if (!closing) {
          const list = listStack[listStack.length - 1];
          if (list) list.index += 1;
          else listStack.push({ ordered: false, index: 1 });
        }
      } else if (tag === 'a') {
        if (closing) {
          links.pop();
        } else {
          const href = readAttr(attrs, 'href');
          if (href && /^(https?:\/\/|mailto:)/i.test(href)) links.push(href);
        }
        runKey = '';
      } else if (tag === 'strong' || tag === 'b') {
        bold = Math.max(0, bold + (closing ? -1 : 1));
        runKey = '';
      } else if (tag === 'em' || tag === 'i') {
        italic = Math.max(0, italic + (closing ? -1 : 1));
        runKey = '';
      } else if (tag === 'u') {
        underline = Math.max(0, underline + (closing ? -1 : 1));
        runKey = '';
      } else if (tag === 'code') {
        if (preDepth === 0) codeDepth = Math.max(0, codeDepth + (closing ? -1 : 1));
        runKey = '';
      } else if (BLOCK_TAGS.has(tag)) {
        flush();
      }
    }

    token = tokenPattern.exec(html);
  }

  flush();
  if (codeBuffer.trim()) {
    pushBlock({ kind: 'code', text: codeBuffer.trim() });
  }
  return { blocks, truncated };
}

function headingStyle(level: number): { fontSize: number; lineHeight: number } {
  if (level <= 1) return { fontSize: 23, lineHeight: 30 };
  if (level === 2) return { fontSize: 20, lineHeight: 27 };
  if (level === 3) return { fontSize: 18, lineHeight: 24 };
  return { fontSize: 16, lineHeight: 22 };
}

/**
 * Remote image at its natural aspect ratio (bounded), never taller than MAX_IMAGE_HEIGHT.
 * Only mounted when remote images are allowed, so nothing is fetched while they are blocked.
 */
function MessageImage({
  uri,
  alt,
  styles,
}: {
  uri: string;
  alt: string;
  styles: ReturnType<typeof useStyles>;
}): React.ReactNode {
  const [ratio, setRatio] = useState<number>(FALLBACK_IMAGE_RATIO);
  const [hidden, setHidden] = useState(false);
  const [failed, setFailed] = useState(false);

  if (hidden) return null;
  return (
    <View style={styles.imageWrap}>
      {failed ? (
        <Text style={styles.imageCaption}>{alt ? `Image could not be loaded: ${alt}` : 'Image could not be loaded'}</Text>
      ) : (
        <rn.Image
          source={{ uri }}
          style={[styles.image, { aspectRatio: ratio }]}
          resizeMode="contain"
          accessibilityLabel={alt || 'Remote image'}
          onLoad={(event: { nativeEvent?: { source?: { width?: number; height?: number } } }) => {
            const width = event?.nativeEvent?.source?.width;
            const height = event?.nativeEvent?.source?.height;
            if (isTrackingPixel(width, height)) {
              setHidden(true);
              return;
            }
            const next = imageRatio(width, height);
            if (next !== null) setRatio(next);
          }}
          onError={() => setFailed(true)}
        />
      )}
      {alt && !failed ? <Text style={styles.imageCaption}>{alt}</Text> : null}
    </View>
  );
}

function blockPlainText(block: Block): string {
  if (block.kind === 'paragraph' || block.kind === 'heading' || block.kind === 'list') {
    return block.runs.map((run) => run.text).join('');
  }
  if (block.kind === 'code') return block.text;
  return '';
}

export function HtmlMessageView({
  html,
  text,
  allowRemoteImages,
  onBlockedImagesChange,
  renderImageControls,
  onOpenLink,
}: HtmlMessageViewProps): React.ReactNode {
  const styles = useStyles();
  const [showQuoted, setShowQuoted] = useState(false);
  const prepared = useMemo(() => {
    const source = (html ?? '').trim();
    if (!source) {
      const split = splitPlainQuoted(text ?? '');
      const blocks: Block[] = split.visible.trim()
        ? [{ kind: 'paragraph', runs: [{ text: split.visible, style: {} }] }]
        : [];
      const folded: Block[] = split.quoted
        ? [{ kind: 'paragraph', quote: true, runs: [{ text: split.quoted, style: {} }] }]
        : [];
      return { document: { blocks: [...blocks, ...folded], truncated: false }, blocked: 0, hidden: 0, foldAt: split.quoted ? blocks.length : -1 };
    }
    const trackerScan = sanitizeMailHtml(source, { blockRemoteImages: false });
    const renderable = allowRemoteImages
      ? trackerScan
      : sanitizeMailHtml(source, { blockRemoteImages: true });
    const document = parseHtml(renderable.safeHtml ?? renderable.html ?? '');
    const foldAt = quotedTailIndex(
      document.blocks.map((block) => ({
        quote: block.kind === 'paragraph' && block.quote === true,
        text: blockPlainText(block),
      })),
    );
    const blocked = trackerScan.blockedTrackersCount ?? trackerScan.blockedImages ?? 0;
    // Only offer to load images that explicit consent can reveal. Tracking pixels
    // remain blocked in both modes. Reuse this expanded message's two scans.
    const hidden = Math.max(0, (renderable.blockedTrackersCount ?? 0) - blocked);
    return { document, blocked, hidden, foldAt };
  }, [html, text, allowRemoteImages]);

  const blockedCallback = useRef<((count: number) => void) | undefined>(onBlockedImagesChange);

  useEffect(() => {
    blockedCallback.current = onBlockedImagesChange;
  }, [onBlockedImagesChange]);

  useEffect(() => {
    if (blockedCallback.current) blockedCallback.current(prepared.blocked ?? 0);
  }, [prepared.blocked]);

  const handleLink = async (url: string): Promise<void> => {
    if (onOpenLink) {
      onOpenLink(url);
      return;
    }
    const opened = await openExternalUrl(url);
    if (!opened) {
      Alert.alert('Link blocked', 'Only secure http, https, and mailto links can be opened.');
    }
  };

  const renderRuns = (runs: InlineRun[]): React.ReactNode =>
    runs.map((run, index) => {
      const style = [
        run.style.bold ? styles.bold : null,
        run.style.italic ? styles.italic : null,
        run.style.underline ? styles.underline : null,
        run.style.code ? styles.inlineCode : null,
        run.style.link ? styles.link : null,
      ];
      if (run.style.link) {
        return (
          <Text
            key={`${index}-${run.text.slice(0, 8)}`}
            style={style}
            onPress={() => {
              void handleLink(run.style.link ?? '');
            }}
          >
            {run.text}
          </Text>
        );
      }
      return (
        <Text key={`${index}-${run.text.slice(0, 8)}`} style={style}>
          {run.text}
        </Text>
      );
    });

  const controls = allowRemoteImages || prepared.hidden > 0 ? renderImageControls?.(prepared.hidden) : null;
  if (prepared.document.blocks.length === 0) {
    return (
      <View style={styles.container}>
        {controls ?? <Text style={styles.empty}>This message has no displayable body.</Text>}
      </View>
    );
  }

  const renderBlock = (block: Block, index: number): React.ReactNode => {
    if (block.kind === 'heading') {
      return (
        <Text key={index} selectable style={[styles.heading, headingStyle(block.level)]}>
          {renderRuns(block.runs)}
        </Text>
      );
    }
    if (block.kind === 'paragraph') {
      if (block.quote) {
        return (
          <View key={index} style={styles.quote}>
            <Text selectable style={[styles.paragraph, styles.quoteText]}>
              {renderRuns(block.runs)}
            </Text>
          </View>
        );
      }
      return (
        <Text key={index} selectable style={styles.paragraph}>
          {renderRuns(block.runs)}
        </Text>
      );
    }
    if (block.kind === 'list') {
      return (
        <View key={index} style={styles.listRow}>
          <Text style={styles.listMarker}>{block.marker}</Text>
          <Text selectable style={[styles.paragraph, styles.listText]}>
            {renderRuns(block.runs)}
          </Text>
        </View>
      );
    }
    if (block.kind === 'code') {
      return (
        <View key={index} style={styles.codeBlock}>
          <Text selectable style={styles.codeText}>
            {block.text}
          </Text>
        </View>
      );
    }
    if (block.kind === 'image') {
      if (!allowRemoteImages) return null;
      return <MessageImage key={`${index}-${block.uri}`} uri={block.uri} alt={block.alt} styles={styles} />;
    }
    return <View key={index} style={styles.divider} />;
  };

  const blocks = prepared.document.blocks;
  const foldAt = prepared.foldAt;
  const head = foldAt >= 0 ? blocks.slice(0, foldAt) : blocks;
  const folded = foldAt >= 0 ? blocks.slice(foldAt) : [];

  return (
    <View style={styles.container}>
      {controls}
      {head.map((block, index) => renderBlock(block, index))}
      {folded.length > 0 ? (
        <>
          <TouchableOpacity
            style={styles.quoteToggle}
            onPress={() => setShowQuoted((value) => !value)}
            accessibilityRole="button"
            accessibilityLabel={showQuoted ? 'Hide quoted text' : 'Show quoted text'}
            accessibilityState={{ expanded: showQuoted }}
          >
            <Text style={styles.quoteToggleText}>{showQuoted ? 'Hide quoted text' : '••• Show quoted text'}</Text>
          </TouchableOpacity>
          {showQuoted ? folded.map((block, index) => renderBlock(block, head.length + index)) : null}
        </>
      ) : null}
      {prepared.document.truncated ? (
        <Text style={styles.truncated}>Message truncated for performance.</Text>
      ) : null}
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  container: {
    gap: spacing.sm,
  },
  paragraph: {
    color: colors.text,
    fontSize: typography.fontSizes.base,
    lineHeight: typography.lineHeights.base,
  },
  heading: {
    color: colors.text,
    fontWeight: typography.fontWeights.bold,
    marginTop: spacing.xs,
  },
  bold: {
    fontWeight: typography.fontWeights.bold,
  },
  italic: {
    fontStyle: 'italic',
  },
  underline: {
    textDecorationLine: 'underline',
  },
  inlineCode: {
    fontFamily: 'monospace',
    backgroundColor: colors.surfaceElevated,
    color: colors.secondaryAccent,
    fontSize: typography.fontSizes.sm,
  },
  link: {
    color: colors.accent,
    textDecorationLine: 'underline',
  },
  quoteToggle: {
    minHeight: 44,
    alignSelf: 'flex-start',
    justifyContent: 'center',
    paddingHorizontal: spacing.xs,
  },
  quoteToggleText: {
    color: colors.accent,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  quote: {
    borderLeftWidth: 3,
    borderLeftColor: colors.border,
    paddingLeft: spacing.md,
    paddingVertical: spacing.xxs,
  },
  quoteText: {
    color: colors.textSecondary,
  },
  listRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  listMarker: {
    color: colors.muted,
    fontSize: typography.fontSizes.base,
    lineHeight: typography.lineHeights.base,
    minWidth: 16,
  },
  listText: {
    flex: 1,
  },
  codeBlock: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    padding: spacing.md,
  },
  codeText: {
    color: colors.textSecondary,
    fontFamily: 'monospace',
    fontSize: typography.fontSizes.sm,
    lineHeight: typography.lineHeights.sm,
  },
  imageWrap: {
    borderRadius: radii.md,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    backgroundColor: colors.surface,
    padding: spacing.sm,
  },
  image: {
    width: '100%',
    maxHeight: MAX_IMAGE_HEIGHT,
    borderRadius: radii.sm,
  },
  imageCaption: {
    color: colors.muted,
    fontSize: typography.fontSizes.tiny,
    marginTop: spacing.xs,
  },
  divider: {
    height: 1,
    backgroundColor: colors.borderSubtle,
    marginVertical: spacing.xs,
  },
  empty: {
    color: colors.muted,
    fontSize: typography.fontSizes.sm,
    fontStyle: 'italic',
  },
  truncated: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
    fontStyle: 'italic',
    marginTop: spacing.sm,
  },
}));


