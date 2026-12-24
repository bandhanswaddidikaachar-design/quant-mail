/**
 * QuantMail Mobile - File viewer: image preview (authenticated), metadata, open message, open in browser.
 * Contract: $TEMP/kilo/qm-engines-contract.md.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Platform, ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { openExternalUrl, rn } from '../lib/mail-utils';
import { FileItem, fileContentSource, getFile } from '../lib/api-files';
import type { AuthedImageSource } from '../lib/api-people';
import { HeaderBar, StateView, errorText } from '../components/calendar/common';
import { IconAlert, IconExternal, IconMail } from '../components/calendar/icons';
import { FileTypeIcon, formatBytes, formatFileDate, senderLabel } from '../components/files/FileParts';

const useStyles = makeStyles((c) => ({
  root: { flex: 1, backgroundColor: c.background },
  scroll: { paddingBottom: 48 },
  preview: {
    backgroundColor: c.surface,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 240,
  },
  previewHint: { color: c.textSecondary, fontSize: 14, marginTop: 10, textAlign: 'center', paddingHorizontal: 24 },
  info: { padding: 16 },
  name: { color: c.text, fontSize: 18, fontWeight: '600' },
  meta: { color: c.textSecondary, fontSize: 14, marginTop: 4 },
  row: { flexDirection: 'row', paddingHorizontal: 16, paddingVertical: 8 },
  label: { width: 90, color: c.muted, fontSize: 14 },
  value: { flex: 1, color: c.text, fontSize: 14 },
  actions: { paddingHorizontal: 16, paddingTop: 12 },
  btn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    borderRadius: 8,
    marginBottom: 10,
  },
  primary: { backgroundColor: c.accent },
  secondary: { borderWidth: 1, borderColor: c.border, backgroundColor: c.surface },
  btnText: { fontSize: 15, fontWeight: '600', marginLeft: 8 },
  error: { color: c.danger, fontSize: 14, paddingHorizontal: 16, paddingTop: 8 },
  retryBtn: { minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16, marginTop: 4 },
  retryText: { color: c.accent, fontSize: 15, fontWeight: '600' },
}));

export function FileViewerScreen(props: { navigation?: any; route?: any }): React.ReactElement {
  const styles = useStyles();
  const { colors } = useTheme();
  const navigation = props.navigation;
  const params = props.route?.params ?? {};
  const fileId: string | undefined = params.fileId;

  const [file, setFile] = useState<FileItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [source, setSource] = useState<AuthedImageSource | null>(null);
  const [imageFailed, setImageFailed] = useState(false);
  const [imageLoading, setImageLoading] = useState(true);
  const [actionError, setActionError] = useState<string | null>(null);
  const [aspect, setAspect] = useState(4 / 3);

  // The preview is secondary to the file's metadata: a failure here must never replace the screen.
  const loadPreview = useCallback(async () => {
    if (!fileId) return;
    // Drop the previous source so a failed Image is unmounted and its stale onError cannot fire
    // against the new source.
    setSource(null);
    setImageFailed(false);
    setImageLoading(true);
    try {
      setSource(await fileContentSource(fileId));
    } catch {
      setSource(null);
      setImageFailed(true);
      setImageLoading(false);
    }
  }, [fileId]);

  const load = useCallback(async () => {
    if (!fileId) {
      setError('This file could not be found.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    let loadedFile: FileItem;
    try {
      loadedFile = await getFile(fileId);
      setFile(loadedFile);
    } catch (e) {
      setError(errorText(e));
      setLoading(false);
      return;
    }
    // loadPreview never rejects, so a content failure cannot reach the whole-screen error branch.
    if (loadedFile.kind === 'image' && loadedFile.hasContent) await loadPreview();
    setLoading(false);
  }, [fileId, loadPreview]);

  useEffect(() => {
    void load();
  }, [load]);

  const openMessage = () => {
    if (!file) return;
    navigation?.navigate('ThreadDetail', { threadId: file.threadId, subject: file.subject || '(No subject)' });
  };

  // The content route only accepts the Authorization header, so the bytes are fetched here and
  // handed to the browser as a blob URL. The session token never goes into a URL.
  const canOpenInBrowser = Platform.OS === 'web' && typeof URL !== 'undefined' && 'createObjectURL' in URL;
  const openInBrowser = async () => {
    if (!fileId) return;
    setActionError(null);
    try {
      const { uri, headers } = await fileContentSource(fileId);
      const res = await fetch(uri, { headers });
      if (!res.ok) throw new Error(res.status === 404 ? 'The content of this file is not available.' : `Download failed (${res.status}).`);
      const blobUrl = (URL as any).createObjectURL(await res.blob());
      const ok = await openExternalUrl(blobUrl);
      if (!ok) setActionError('Could not open this file.');
      setTimeout(() => (URL as any).revokeObjectURL(blobUrl), 60000);
    } catch (e) {
      setActionError(errorText(e));
    }
  };

  const title = file?.filename || params.filename || 'File';
  const header = <HeaderBar onBack={() => navigation?.goBack?.()} title={title} />;

  if (loading || error || !file) {
    return (
      <View style={styles.root}>
        {header}
        <StateView loading={loading} error={error} onRetry={() => void load()} />
      </View>
    );
  }

  const Image = rn.Image;
  const showImage = file.kind === 'image' && file.hasContent && source && !imageFailed;
  // An image whose content request is still in flight (initial load or a preview retry).
  const previewPending = file.kind === 'image' && file.hasContent && !source && !imageFailed;
  const width = rn.Dimensions?.get?.('window')?.width ?? 360;

  return (
    <View style={styles.root}>
      {header}
      <ScrollView contentContainerStyle={styles.scroll}>
        <View style={styles.preview}>
          {showImage ? (
            <View style={{ width, height: Math.min(width / aspect, 520), alignItems: 'center', justifyContent: 'center' }}>
              <Image
                source={source}
                resizeMode="contain"
                style={{ width: '100%', height: '100%' }}
                onLoad={(e: any) => {
                  setImageLoading(false);
                  const w = e?.nativeEvent?.source?.width;
                  const h = e?.nativeEvent?.source?.height;
                  if (w > 0 && h > 0) setAspect(w / h);
                }}
                onError={() => {
                  setImageFailed(true);
                  setImageLoading(false);
                }}
                accessibilityLabel={file.filename}
              />
              {imageLoading ? (
                <View style={{ position: 'absolute' }}>
                  <ActivityIndicator color={colors.accent} />
                </View>
              ) : null}
            </View>
          ) : (
            <View style={{ alignItems: 'center', paddingVertical: 32 }}>
              <FileTypeIcon kind={file.kind} size={80} />
              {!file.hasContent ? (
                <Text style={styles.previewHint}>The content of this file is not available.</Text>
              ) : previewPending ? (
                <View accessible accessibilityLabel="Loading preview" accessibilityLiveRegion="polite">
                  <ActivityIndicator color={colors.accent} />
                </View>
              ) : imageFailed ? (
                <>
                  <Text style={styles.previewHint} accessibilityRole="alert">The preview could not be loaded.</Text>
                  <TouchableOpacity
                    style={styles.retryBtn}
                    onPress={() => void loadPreview()}
                    accessibilityRole="button"
                    accessibilityLabel="Retry preview"
                  >
                    <Text style={styles.retryText}>Try again</Text>
                  </TouchableOpacity>
                </>
              ) : (
                <Text style={styles.previewHint}>No preview for this file type.</Text>
              )}
            </View>
          )}
        </View>

        <View style={styles.info}>
          <Text style={styles.name}>{file.filename}</Text>
          <Text style={styles.meta}>
            {formatBytes(file.sizeBytes)} - {formatFileDate(file.date)}
          </Text>
        </View>

        <View style={styles.row}>
          <Text style={styles.label}>{file.direction === 'sent' ? 'Sent by' : 'From'}</Text>
          <Text style={styles.value}>
            {senderLabel(file)}
            {file.direction !== 'sent' && file.from?.name && file.from.address ? ` <${file.from.address}>` : ''}
          </Text>
        </View>
        <View style={styles.row}>
          <Text style={styles.label}>Message</Text>
          <Text style={styles.value}>{file.subject || '(No subject)'}</Text>
        </View>
        <View style={styles.row}>
          <Text style={styles.label}>Type</Text>
          <Text style={styles.value}>{file.contentType || 'Unknown'}</Text>
        </View>

        <View style={styles.actions}>
          <TouchableOpacity style={[styles.btn, styles.primary]} onPress={openMessage} accessibilityLabel="Open message">
            <IconMail size={18} color="#FFFFFF" />
            <Text style={[styles.btnText, { color: '#FFFFFF' }]}>Open message</Text>
          </TouchableOpacity>
          {file.hasContent && canOpenInBrowser ? (
            <TouchableOpacity style={[styles.btn, styles.secondary]} onPress={() => void openInBrowser()} accessibilityLabel="Open in browser">
              <IconExternal size={18} color={colors.text} />
              <Text style={[styles.btnText, { color: colors.text }]}>Open in browser</Text>
            </TouchableOpacity>
          ) : null}
        </View>
        {actionError ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16 }}>
            <IconAlert size={16} color={colors.danger} />
            <Text style={styles.error}>{actionError}</Text>
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}

export default FileViewerScreen;
