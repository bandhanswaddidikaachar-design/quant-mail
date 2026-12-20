/**
 * QuantMail Mobile - Primary Navigation Shell & Screen Implementations
 * High-performance Obsidian dark theme navigation with bottom tabs and modal stacks.
 */

import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  FlatList,
  TextInput,
  StyleSheet,
  ActivityIndicator,
  RefreshControl,
  Alert,
  Platform,
} from 'react-native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { BottomTabBar, createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { useNavigation, useRoute } from '@react-navigation/native';
import * as Haptics from 'expo-haptics';
import {
  Mail as MailIcon,
  Search as SearchIcon,
  Settings as SettingsIcon,
  Inbox as InboxIcon,
  Send as SendIcon,
  Star as StarIcon,
  Trash2 as TrashIcon,
  Archive as ArchiveIcon,
  ShieldCheck,
  ShieldAlert,
  Plus,
  ArrowLeft,
  Filter,
  Sparkles,
  User,
  Calendar as CalendarIcon,
  Users as PeopleIcon,
  Paperclip as FilesIcon,
} from 'lucide-react-native';

import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { spacing, radii, typography, buttonStyles } from '../theme/spacing';
import {
  Thread,
  Message,
  Account,
  Folder,
  Category,
  RootTabParamList,
  RootStackParamList,
} from '../types';
import { apiClient } from '../lib/api-client';
import { storage } from '../lib/storage';
import { registerPushNotifications } from '../lib/push';
import { ScrollChromeProvider, useScrollChrome } from '../lib/scroll-chrome';
import { rn } from '../lib/mail-utils';
import { OnboardingScreen } from '../screens/OnboardingScreen';
import { InboxScreen } from '../screens/InboxScreen';
import { ThreadScreen } from '../screens/ThreadScreen';
import { ComposeScreen as NotionComposeScreen } from '../screens/ComposeScreen';
import { SearchScreen as NotionSearchScreen } from '../screens/SearchScreen';
import { CalendarScreen } from '../screens/CalendarScreen';
import { EventDetailScreen } from '../screens/EventDetailScreen';
import { EventEditorScreen } from '../screens/EventEditorScreen';
import { PeopleScreen } from '../screens/PeopleScreen';
import { ContactDetailScreen } from '../screens/ContactDetailScreen';
import { ContactEditorScreen } from '../screens/ContactEditorScreen';
import { FilesScreen } from '../screens/FilesScreen';
import { FileViewerScreen } from '../screens/FileViewerScreen';
import { SettingsScreen as NotionSettingsScreen } from '../screens/SettingsScreen';

const Tab = createBottomTabNavigator<RootTabParamList>();
const Stack = createNativeStackNavigator<RootStackParamList>();

const FOLDERS: Folder[] = ['INBOX', 'SENT', 'DRAFTS', 'SNOOZED', 'ARCHIVE', 'TRASH', 'SPAM'];
const CATEGORIES: Category[] = ['PRIMARY', 'UPDATES', 'SOCIAL', 'PROMOTIONS', 'FORUMS'];

// ============================================================================
// Screen 1: Mail (Inbox & Folders)
// ============================================================================

export function MailScreen() {
  const { colors } = useTheme();
  const styles = useStyles();
  const navigation = useNavigation<any>();
  const [threads, setThreads] = useState<Thread[]>([]);
  const [activeFolder, setActiveFolder] = useState<Folder>('INBOX');
  const [activeCategory, setActiveCategory] = useState<Category | 'ALL'>('ALL');
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [activeAccount, setActiveAccount] = useState<Account | null>(null);

  const loadData = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);

    try {
      const [accs, activeId] = await Promise.all([
        storage.getAccounts(),
        storage.getActiveAccountId(),
      ]);

      let currentAccs = accs;
      if (accs.length === 0) {
        try {
          currentAccs = await apiClient.getAccounts();
          await storage.saveAccounts(currentAccs);
        } catch {
          // Fallback to offline
        }
      }
      setAccounts(currentAccs);
      const active = currentAccs.find((a) => a.accountId === activeId) || currentAccs[0] || null;
      setActiveAccount(active);

      // Fetch threads with fallback to offline storage
      try {
        const fetched = await apiClient.getThreads({
          folder: activeFolder,
          category: activeCategory === 'ALL' ? undefined : activeCategory,
          accountId: active?.accountId,
        });
        setThreads(fetched);
        await storage.saveOfflineThreads(fetched, activeFolder);
      } catch {
        const offline = await storage.getOfflineThreads(activeFolder);
        setThreads(offline);
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [activeFolder, activeCategory]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const toggleFlag = async (thread: Thread) => {
    try {
      await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      const updated = await apiClient.updateThread(thread.threadId, {
        flagged: !thread.flagged,
      });
      setThreads((prev) =>
        prev.map((t) => (t.threadId === thread.threadId ? { ...t, flagged: updated.flagged } : t))
      );
    } catch (err: any) {
      Alert.alert('Error', err.message || 'Could not update star status');
    }
  };

  const renderThreadItem = ({ item }: { item: Thread }) => {
    const isUnread = item.unread;
    const isLegit = item.phishingVerdict === 'LEGITIMATE';
    const isPhishing = item.phishingVerdict === 'PHISHING';

    return (
      <TouchableOpacity
        style={[styles.threadItem, isUnread && styles.threadItemUnread]}
        activeOpacity={0.7}
        onPress={() => {
          navigation.navigate('ThreadDetail', {
            threadId: item.threadId,
            subject: item.subject,
          });
        }}
      >
        <View style={styles.threadItemHeader}>
          <View style={styles.senderContainer}>
            <Text style={[styles.senderText, isUnread && styles.textBold]} numberOfLines={1}>
              {item.primarySender}
            </Text>
            {item.category && item.category !== 'PRIMARY' && (
              <View
                style={[
                  styles.categoryPill,
                  { backgroundColor: colors.categories[item.category] || colors.accent },
                ]}
              >
                <Text style={styles.categoryPillText}>{item.category}</Text>
              </View>
            )}
          </View>
          <View style={styles.threadHeaderRight}>
            <Text style={styles.timestampText}>
              {new Date(item.lastMessageAt).toLocaleDateString([], {
                month: 'short',
                day: 'numeric',
              })}
            </Text>
            <TouchableOpacity
              onPress={() => toggleFlag(item)}
              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
              style={styles.starButton}
            >
              <StarIcon
                size={16}
                color={item.flagged ? colors.secondaryAccent : colors.border}
                fill={item.flagged ? colors.secondaryAccent : 'transparent'}
              />
            </TouchableOpacity>
          </View>
        </View>

        <Text style={[styles.subjectText, isUnread && styles.textBold]} numberOfLines={1}>
          {item.subject || '(No Subject)'}
        </Text>

        <Text style={styles.snippetText} numberOfLines={2}>
          {item.snippet}
        </Text>

        <View style={styles.threadFooter}>
          <View style={styles.securityBadge}>
            {isLegit ? (
              <ShieldCheck size={13} color={colors.security.legitimate} />
            ) : isPhishing ? (
              <ShieldAlert size={13} color={colors.security.phishing} />
            ) : (
              <ShieldCheck size={13} color={colors.security.suspicious} />
            )}
            <Text
              style={[
                styles.securityText,
                {
                  color: isLegit
                    ? colors.security.legitimate
                    : isPhishing
                    ? colors.security.phishing
                    : colors.security.suspicious,
                },
              ]}
            >
              {item.phishingVerdict}
            </Text>
          </View>

          {item.messageCount > 1 && (
            <View style={styles.countBadge}>
              <Text style={styles.countBadgeText}>{item.messageCount} msgs</Text>
            </View>
          )}
        </View>
      </TouchableOpacity>
    );
  };

  return (
    <View style={styles.screenContainer}>
      {/* Top Header Bar */}
      <View style={styles.mailTopBar}>
        <View style={styles.accountSelector}>
          <User size={16} color={colors.accent} />
          <Text style={styles.accountEmailText} numberOfLines={1}>
            {activeAccount?.email || 'All Inboxes'}
          </Text>
        </View>
        <TouchableOpacity
          style={styles.iconButton}
          onPress={() => navigation.navigate('AccountConnect')}
        >
          <Plus size={18} color={colors.text} />
        </TouchableOpacity>
      </View>

      {/* Folders Horizontal Selector */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.filterScroller}
      >
        {FOLDERS.map((folder) => {
          const isActive = activeFolder === folder;
          return (
            <TouchableOpacity
              key={folder}
              style={[styles.folderChip, isActive && styles.folderChipActive]}
              onPress={() => {
                setActiveFolder(folder);
                Haptics.selectionAsync();
              }}
            >
              <Text style={[styles.folderChipText, isActive && styles.folderChipTextActive]}>
                {folder}
              </Text>
            </TouchableOpacity>
          );
        })}
      </ScrollView>

      {/* Categories Sub-Filter */}
      {activeFolder === 'INBOX' && (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.categoryScroller}
        >
          <TouchableOpacity
            style={[styles.categoryChip, activeCategory === 'ALL' && styles.categoryChipActive]}
            onPress={() => {
              setActiveCategory('ALL');
              Haptics.selectionAsync();
            }}
          >
            <Text
              style={[
                styles.categoryChipText,
                activeCategory === 'ALL' && styles.categoryChipTextActive,
              ]}
            >
              All Mail
            </Text>
          </TouchableOpacity>
          {CATEGORIES.map((cat) => {
            const isActive = activeCategory === cat;
            return (
              <TouchableOpacity
                key={cat}
                style={[styles.categoryChip, isActive && styles.categoryChipActive]}
                onPress={() => {
                  setActiveCategory(cat);
                  Haptics.selectionAsync();
                }}
              >
                <Text
                  style={[
                    styles.categoryChipText,
                    isActive && styles.categoryChipTextActive,
                    isActive && { color: colors.categories[cat] || colors.accent },
                  ]}
                >
                  {cat}
                </Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      )}

      {/* Thread List */}
      {loading ? (
        <View style={styles.centerBox}>
          <ActivityIndicator size="large" color={colors.accent} />
          <Text style={styles.loadingText}>Synchronizing mail...</Text>
        </View>
      ) : threads.length === 0 ? (
        <View style={styles.centerBox}>
          <InboxIcon size={44} color={colors.border} />
          <Text style={styles.emptyTitle}>Folder Empty</Text>
          <Text style={styles.emptySubtitle}>No messages in {activeFolder}</Text>
        </View>
      ) : (
        <FlatList
          data={threads}
          keyExtractor={(item: Thread) => item.threadId}
          renderItem={renderThreadItem}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => loadData(true)}
              tintColor={colors.accent}
              colors={[colors.accent]}
            />
          }
          contentContainerStyle={styles.listContent}
        />
      )}

      {/* Floating Compose Button */}
      <TouchableOpacity
        style={styles.fab}
        activeOpacity={0.85}
        onPress={() => navigation.navigate('Compose')}
      >
        <SendIcon size={20} color={colors.text} />
        <Text style={styles.fabText}>Compose</Text>
      </TouchableOpacity>
    </View>
  );
}

// ============================================================================
// Screen 2: Search (Full-Text FTS5)
// ============================================================================

export function SearchScreen() {
  const { colors } = useTheme();
  const styles = useStyles();
  const navigation = useNavigation<any>();
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Thread[]>([]);
  const [searching, setSearching] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [flaggedOnly, setFlaggedOnly] = useState(false);

  const executeSearch = async (searchQuery: string) => {
    if (!searchQuery.trim()) {
      setResults([]);
      return;
    }
    setSearching(true);
    try {
      const res = await apiClient.getThreads({
        q: searchQuery.trim(),
        unreadOnly: unreadOnly || undefined,
        flaggedOnly: flaggedOnly || undefined,
        limit: 40,
      });
      setResults(res);
    } catch (err: any) {
      Alert.alert('Search Error', err.message || 'FTS5 search failed');
    } finally {
      setSearching(false);
    }
  };

  return (
    <View style={styles.screenContainer}>
      <View style={styles.searchHeader}>
        <View style={styles.searchInputWrapper}>
          <SearchIcon size={18} color={colors.muted} style={styles.searchIcon} />
          <TextInput
            style={styles.searchInput}
            placeholder="Search all headers, senders, snippets..."
            placeholderTextColor={colors.muted}
            value={query}
            onChangeText={(txt: string) => {
              setQuery(txt);
              executeSearch(txt);
            }}
            returnKeyType="search"
            onSubmitEditing={() => executeSearch(query)}
            autoCapitalize="none"
            autoCorrect={false}
          />
        </View>

        {/* Search Quick Filters */}
        <View style={styles.searchFiltersRow}>
          <TouchableOpacity
            style={[styles.searchFilterChip, unreadOnly && styles.searchFilterChipActive]}
            onPress={() => {
              setUnreadOnly(!unreadOnly);
              executeSearch(query);
            }}
          >
            <Text
              style={[
                styles.searchFilterChipText,
                unreadOnly && styles.searchFilterChipTextActive,
              ]}
            >
              Unread Only
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.searchFilterChip, flaggedOnly && styles.searchFilterChipActive]}
            onPress={() => {
              setFlaggedOnly(!flaggedOnly);
              executeSearch(query);
            }}
          >
            <Text
              style={[
                styles.searchFilterChipText,
                flaggedOnly && styles.searchFilterChipTextActive,
              ]}
            >
              Starred Only
            </Text>
          </TouchableOpacity>
        </View>
      </View>

      {searching ? (
        <View style={styles.centerBox}>
          <ActivityIndicator size="small" color={colors.accent} />
          <Text style={styles.loadingText}>Searching index...</Text>
        </View>
      ) : results.length === 0 ? (
        <View style={styles.centerBox}>
          <SearchIcon size={40} color={colors.border} />
          <Text style={styles.emptyTitle}>
            {query.trim() ? 'No Matching Threads' : 'Fast FTS5 Search'}
          </Text>
          <Text style={styles.emptySubtitle}>
            {query.trim()
              ? 'Try searching by sender name, subject, or domain.'
              : 'Search indexed messages across all connected accounts.'}
          </Text>
        </View>
      ) : (
        <FlatList
          data={results}
          keyExtractor={(item: Thread) => item.threadId}
          renderItem={({ item }: { item: Thread }) => (
            <TouchableOpacity
              style={styles.threadItem}
              onPress={() =>
                navigation.navigate('ThreadDetail', {
                  threadId: item.threadId,
                  subject: item.subject,
                })
              }
            >
              <View style={styles.threadItemHeader}>
                <Text style={styles.senderText} numberOfLines={1}>
                  {item.primarySender}
                </Text>
                <Text style={styles.timestampText}>
                  {new Date(item.lastMessageAt).toLocaleDateString()}
                </Text>
              </View>
              <Text style={[styles.subjectText, item.unread && styles.textBold]} numberOfLines={1}>
                {item.subject}
              </Text>
              <Text style={styles.snippetText} numberOfLines={2}>
                {item.snippet}
              </Text>
            </TouchableOpacity>
          )}
          contentContainerStyle={styles.listContent}
        />
      )}
    </View>
  );
}

// ============================================================================
// Modal Screen: Thread Detail
// ============================================================================

export function ThreadDetailScreen() {
  const { colors } = useTheme();
  const styles = useStyles();
  const route = useRoute<any>();
  const navigation = useNavigation<any>();
  const { threadId, subject } = route.params || {};

  const [thread, setThread] = useState<Thread | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState(true);
  const [aiSummary, setAiSummary] = useState<string | null>(null);
  const [aiLoading, setAiLoading] = useState(false);

  const fetchDetail = useCallback(async () => {
    setLoading(true);
    try {
      const data = await apiClient.getThread(threadId);
      setThread(data.thread);
      setMessages(data.messages);
    } catch (err: any) {
      Alert.alert('Error', err.message || 'Could not load conversation thread');
    } finally {
      setLoading(false);
    }
  }, [threadId]);

  useEffect(() => {
    fetchDetail();
  }, [fetchDetail]);

  const requestAiSummary = async () => {
    setAiLoading(true);
    try {
      const res = await apiClient.aiAssist({
        threadId,
        action: 'SUMMARIZE_THREAD',
      });
      setAiSummary(res.summary || res.result);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (err: any) {
      Alert.alert('AI Error', err.message || 'Failed to generate thread summary');
    } finally {
      setAiLoading(false);
    }
  };

  const handleArchive = async () => {
    try {
      await apiClient.updateThread(threadId, { folder: 'ARCHIVE' });
      navigation.goBack();
    } catch (err: any) {
      Alert.alert('Error', err.message);
    }
  };

  const handleTrash = async () => {
    try {
      await apiClient.updateThread(threadId, { folder: 'TRASH' });
      navigation.goBack();
    } catch (err: any) {
      Alert.alert('Error', err.message);
    }
  };

  return (
    <View style={styles.screenContainer}>
      <View style={styles.detailHeader}>
        <TouchableOpacity style={styles.backButton} onPress={() => navigation.goBack()}>
          <ArrowLeft size={20} color={colors.text} />
        </TouchableOpacity>
        <Text style={styles.detailHeaderTitle} numberOfLines={1}>
          {subject || 'Thread'}
        </Text>
        <View style={styles.detailActions}>
          <TouchableOpacity onPress={handleArchive} style={styles.iconButton}>
            <ArchiveIcon size={18} color={colors.text} />
          </TouchableOpacity>
          <TouchableOpacity onPress={handleTrash} style={styles.iconButton}>
            <TrashIcon size={18} color={colors.danger} />
          </TouchableOpacity>
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.detailContent}>
        {/* Security Assessment Card */}
        {thread && (
          <View style={styles.securityAlertCard}>
            <ShieldCheck size={16} color={colors.security.legitimate} />
            <Text style={styles.securityAlertText}>
              Security Assessment: {thread.phishingVerdict} (Risk Score:{' '}
              {thread.highestPhishingRisk}/100)
            </Text>
          </View>
        )}

        {/* AI Summarizer Trigger */}
        <TouchableOpacity
          style={styles.aiButton}
          onPress={requestAiSummary}
          disabled={aiLoading}
        >
          <Sparkles size={16} color={colors.secondaryAccent} />
          <Text style={styles.aiButtonText}>
            {aiLoading ? 'Synthesizing with Quanty AI...' : 'Summarize Thread'}
          </Text>
        </TouchableOpacity>

        {aiSummary && (
          <View style={styles.aiResultCard}>
            <Text style={styles.aiResultTitle}>Executive Summary</Text>
            <Text style={styles.aiResultBody}>{aiSummary}</Text>
          </View>
        )}

        {/* Messages in Conversation */}
        {loading ? (
          <ActivityIndicator size="large" color={colors.accent} style={{ marginTop: 40 }} />
        ) : (
          messages.map((msg) => (
            <View key={msg.id} style={styles.messageCard}>
              <View style={styles.messageHeader}>
                <View>
                  <Text style={styles.messageSender}>{msg.fromName || msg.from}</Text>
                  <Text style={styles.messageRecipients}>To: {msg.to.join(', ')}</Text>
                </View>
                <Text style={styles.timestampText}>
                  {new Date(msg.sentAt).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </Text>
              </View>

              <Text style={styles.messageBody}>{msg.body}</Text>
            </View>
          ))
        )}
      </ScrollView>

      {/* Reply Action Footer */}
      <View style={styles.replyFooter}>
        <TouchableOpacity
          style={buttonStyles.primary}
          onPress={() =>
            navigation.navigate('Compose', {
              threadId,
              subject: `Re: ${subject}`,
              to: messages[0]?.from ? [messages[0].from] : [],
            })
          }
        >
          <Text style={styles.buttonText}>Reply</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

// ============================================================================
// Modal Screen: Compose Mail
// ============================================================================

export function ComposeScreen() {
  const { colors } = useTheme();
  const styles = useStyles();
  const route = useRoute<any>();
  const navigation = useNavigation<any>();
  const params = route.params || {};

  const [to, setTo] = useState<string>(params.to ? params.to.join(', ') : '');
  const [subject, setSubject] = useState<string>(params.subject || '');
  const [body, setBody] = useState<string>(params.body || '');
  const [sending, setSending] = useState(false);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState<string>('');

  useEffect(() => {
    if (params.to && params.to.length > 0) {
      setTo(params.to.join(', '));
    }
    if (typeof params.subject === 'string') {
      setSubject(params.subject);
    }
    if (typeof params.body === 'string') {
      setBody(params.body);
    }
  }, [params.to, params.subject, params.body]);

  useEffect(() => {
    (async () => {
      const accs = await storage.getAccounts();
      setAccounts(accs);
      if (accs.length > 0) {
        setSelectedAccountId(accs[0].accountId);
      }
    })();
  }, []);

  const handleSend = async () => {
    const toRecipients = to.split(',').map((s) => s.trim()).filter(Boolean);
    if (toRecipients.length === 0) {
      Alert.alert('Validation', 'Please provide at least one recipient email address.');
      return;
    }
    if (!subject.trim()) {
      Alert.alert('Validation', 'Subject cannot be empty.');
      return;
    }

    setSending(true);
    try {
      const activeAcc = accounts.find((a) => a.accountId === selectedAccountId) || accounts[0];
      await apiClient.sendEmail({
        accountId: selectedAccountId || 'primary-account',
        from: activeAcc?.email || 'user@quantmail.in',
        to: toRecipients,
        subject: subject.trim(),
        body: body.trim(),
        threadId: params.threadId,
        inReplyTo: params.inReplyTo,
      });

      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      navigation.goBack();
    } catch (err: any) {
      Alert.alert('Send Error', err.message || 'Failed to dispatch email');
    } finally {
      setSending(false);
    }
  };

  return (
    <View style={styles.screenContainer}>
      <View style={styles.composeHeader}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backButton}>
          <ArrowLeft size={20} color={colors.text} />
        </TouchableOpacity>
        <Text style={styles.composeTitle}>New Message</Text>
        <TouchableOpacity
          style={[buttonStyles.mox, styles.sendButtonHeader]}
          onPress={handleSend}
          disabled={sending}
        >
          {sending ? (
            <ActivityIndicator size="small" color={colors.text} />
          ) : (
            <Text style={styles.buttonText}>Send</Text>
          )}
        </TouchableOpacity>
      </View>

      <ScrollView contentContainerStyle={styles.composeContent}>
        <View style={styles.composeInputRow}>
          <Text style={styles.composeLabel}>To:</Text>
          <TextInput
            style={styles.composeInput}
            value={to}
            onChangeText={setTo}
            placeholder="recipient@example.com"
            placeholderTextColor={colors.muted}
            keyboardType="email-address"
            autoCapitalize="none"
          />
        </View>

        <View style={styles.composeInputRow}>
          <Text style={styles.composeLabel}>Subject:</Text>
          <TextInput
            style={styles.composeInput}
            value={subject}
            onChangeText={setSubject}
            placeholder="Subject line"
            placeholderTextColor={colors.muted}
          />
        </View>

        <TextInput
          style={styles.bodyTextArea}
          value={body}
          onChangeText={setBody}
          placeholder="Compose message in Sovereign Markdown or plain text..."
          placeholderTextColor={colors.muted}
          multiline
          textAlignVertical="top"
        />
      </ScrollView>
    </View>
  );
}

// ============================================================================
// Modal Screen: Account Connect
// ============================================================================

export function AccountConnectScreen() {
  const { colors } = useTheme();
  const styles = useStyles();
  const navigation = useNavigation<any>();
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [provider, setProvider] = useState<'QUANT_MOX' | 'GMAIL' | 'OUTLOOK' | 'IMAP'>('QUANT_MOX');
  const [password, setPassword] = useState('');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('993');
  const [connecting, setConnecting] = useState(false);

  const handleConnect = async () => {
    if (!email.trim() || !displayName.trim()) {
      Alert.alert('Validation', 'Provide both email address and display name.');
      return;
    }

    setConnecting(true);
    try {
      const created = await apiClient.createAccount({
        email: email.trim(),
        displayName: displayName.trim(),
        provider,
        password: password || undefined,
        host: host || undefined,
        port: port ? parseInt(port, 10) : undefined,
      });

      const existing = await storage.getAccounts();
      const updated = [...existing, created];
      await storage.saveAccounts(updated);
      await storage.setActiveAccountId(created.accountId);

      Alert.alert('Connected', `Account ${created.email} configured successfully.`);
      navigation.goBack();
    } catch (err: any) {
      Alert.alert('Connection Failed', err.message || 'Could not verify account credentials');
    } finally {
      setConnecting(false);
    }
  };

  return (
    <ScrollView style={styles.screenContainer} contentContainerStyle={styles.connectContent}>
      <View style={styles.composeHeader}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backButton}>
          <ArrowLeft size={20} color={colors.text} />
        </TouchableOpacity>
        <Text style={styles.composeTitle}>Connect Account</Text>
      </View>

      <Text style={styles.sectionHeader}>Choose Provider</Text>
      <View style={styles.providerSelectRow}>
        {(['QUANT_MOX', 'IMAP', 'GMAIL', 'OUTLOOK'] as const).map((p) => (
          <TouchableOpacity
            key={p}
            style={[styles.providerOption, provider === p && styles.providerOptionActive]}
            onPress={() => setProvider(p)}
          >
            <Text
              style={[
                styles.providerOptionText,
                provider === p && styles.providerOptionTextActive,
              ]}
            >
              {p.replace('_', ' ')}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      <Text style={styles.inputLabel}>Display Name</Text>
      <TextInput
        style={styles.formInput}
        placeholder="Ada Lovelace"
        placeholderTextColor={colors.muted}
        value={displayName}
        onChangeText={setDisplayName}
      />

      <Text style={styles.inputLabel}>Email Address</Text>
      <TextInput
        style={styles.formInput}
        placeholder="ada@quantmail.in"
        placeholderTextColor={colors.muted}
        value={email}
        onChangeText={setEmail}
        autoCapitalize="none"
        keyboardType="email-address"
      />

      <Text style={styles.inputLabel}>Password / App Token</Text>
      <TextInput
        style={styles.formInput}
        placeholder="Credentials (encrypted with AES-256-GCM)"
        placeholderTextColor={colors.muted}
        value={password}
        onChangeText={setPassword}
        secureTextEntry
      />

      {provider === 'IMAP' && (
        <View>
          <Text style={styles.inputLabel}>IMAP Host</Text>
          <TextInput
            style={styles.formInput}
            placeholder="imap.mailserver.com"
            placeholderTextColor={colors.muted}
            value={host}
            onChangeText={setHost}
            autoCapitalize="none"
          />
          <Text style={styles.inputLabel}>Port</Text>
          <TextInput
            style={styles.formInput}
            placeholder="993"
            placeholderTextColor={colors.muted}
            value={port}
            onChangeText={setPort}
            keyboardType="numeric"
          />
        </View>
      )}

      <TouchableOpacity
        style={[buttonStyles.primary, { marginTop: spacing.xl }]}
        onPress={handleConnect}
        disabled={connecting}
      >
        {connecting ? (
          <ActivityIndicator size="small" color={colors.text} />
        ) : (
          <Text style={styles.buttonText}>Authenticate & Sync</Text>
        )}
      </TouchableOpacity>
    </ScrollView>
  );
}

// ============================================================================
// Route adapters for the standalone screens in ../screens
// ============================================================================

function InboxRoute() {
  const navigation = useNavigation<any>();
  return <InboxScreen navigation={navigation} />;
}

function ThreadRoute() {
  const navigation = useNavigation<any>();
  const route = useRoute<any>();
  return <ThreadScreen navigation={navigation} route={route} />;
}

function ComposeRoute() {
  const navigation = useNavigation<any>();
  const route = useRoute<any>();
  return <NotionComposeScreen navigation={navigation} route={route} />;
}

// ============================================================================
// Main Tab Navigator
// ============================================================================

function AnimatedTabBar(props: any) {
  const { chromeAnim, chromeHidden, setChromeHidden } = useScrollChrome();
  const { colors } = useTheme();
  const translateY = chromeAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0, 96],
  });
  const opacity = chromeAnim.interpolate({
    inputRange: [0, 0.85, 1],
    outputRange: [1, 0.35, 0],
  });
  return (
    <rn.Animated.View
      pointerEvents={chromeHidden ? 'none' : 'auto'}
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        transform: [{ translateY }],
        opacity,
        backgroundColor: colors.tabBarBackground,
        borderTopColor: colors.border,
        borderTopWidth: 0.5,
      }}
      onTouchStart={() => setChromeHidden(false)}
    >
      <BottomTabBar {...props} />
    </rn.Animated.View>
  );
}

function MainTabNavigatorInner() {
  const { colors } = useTheme();
  const { setChromeHidden } = useScrollChrome();
  return (
    <Tab.Navigator
      tabBar={(props: any) => <AnimatedTabBar {...props} />}
      screenListeners={{
        tabPress: () => setChromeHidden(false),
      }}
      screenOptions={{
        headerShown: false,
        tabBarStyle: {
          backgroundColor: 'transparent',
          borderTopWidth: 0,
          elevation: 0,
        },
        tabBarActiveTintColor: colors.tabBarActive,
        tabBarInactiveTintColor: colors.tabBarInactive,
        tabBarLabelStyle: {
          fontSize: 10,
          fontWeight: '600',
        },
      }}
    >
      <Tab.Screen
        name="Mail"
        component={InboxRoute}
        options={{
          tabBarLabel: 'Mail',
          tabBarIcon: ({ color, size }: { color: string; size: number }) => (
            <MailIcon size={size} color={color} />
          ),
        }}
      />
      <Tab.Screen
        name="Calendar"
        component={CalendarScreen}
        options={{
          tabBarLabel: 'Calendar',
          tabBarIcon: ({ color, size }: { color: string; size: number }) => (
            <CalendarIcon size={size} color={color} />
          ),
        }}
      />
      <Tab.Screen
        name="People"
        component={PeopleScreen}
        options={{
          tabBarLabel: 'People',
          tabBarIcon: ({ color, size }: { color: string; size: number }) => (
            <PeopleIcon size={size} color={color} />
          ),
        }}
      />
      <Tab.Screen
        name="Files"
        component={FilesScreen}
        options={{
          tabBarLabel: 'Files',
          tabBarIcon: ({ color, size }: { color: string; size: number }) => (
            <FilesIcon size={size} color={color} />
          ),
        }}
      />
      <Tab.Screen
        name="Search"
        component={NotionSearchScreen}
        options={{
          tabBarLabel: 'Search',
          tabBarIcon: ({ color, size }: { color: string; size: number }) => (
            <SearchIcon size={size} color={color} />
          ),
        }}
      />
      <Tab.Screen
        name="Settings"
        component={NotionSettingsScreen}
        options={{
          // Hidden from the tab bar (Outlook-style); reached from the folder drawer gear/avatar.
          tabBarLabel: 'Settings',
          tabBarButton: () => null,
          tabBarItemStyle: { display: 'none' },
          tabBarIcon: ({ color, size }: { color: string; size: number }) => (
            <SettingsIcon size={size} color={color} />
          ),
        }}
      />
    </Tab.Navigator>
  );
}

export function MainTabNavigator() {
  return (
    <ScrollChromeProvider>
      <MainTabNavigatorInner />
    </ScrollChromeProvider>
  );
}

// ============================================================================
// Root Stack Navigator
// ============================================================================

export function RootNavigator() {
  const { colors } = useTheme();
  const styles = useStyles();
  const [isAuthenticated, setIsAuthenticated] = useState<boolean | null>(null);

  useEffect(() => {
    let isMounted = true;
    // Trust a stored token only after the server confirms it. A rejected token is
    // cleared by restoreSession; a network failure keeps the cached session (offline).
    apiClient
      .restoreSession()
      .then((user) => {
        if (isMounted) {
          setIsAuthenticated(!!user);
          if (user) void registerPushNotifications();
        }
      })
      .catch(async () => {
        const token = await storage.getAuthToken();
        if (isMounted) {
          setIsAuthenticated(!!token);
          if (token) void registerPushNotifications();
        }
      });

    const unsubscribe = storage.onAuthChange((token) => {
      if (isMounted) {
        setIsAuthenticated(!!token);
        if (token) void registerPushNotifications();
      }
    });

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, []);

  if (isAuthenticated === null) {
    return (
      <View style={[styles.screenContainer, styles.loadingCenter]}>
        <ActivityIndicator size="large" color={colors.accent} />
      </View>
    );
  }

  if (!isAuthenticated) {
    // Storing a session token notifies onAuthChange above, which switches to the app.
    return <OnboardingScreen />;
  }

  return (
    <Stack.Navigator
      screenOptions={{
        headerShown: false,
        contentStyle: { backgroundColor: colors.background },
      }}
    >
      <Stack.Screen name="MainTabs" component={MainTabNavigator} />
      <Stack.Screen name="ThreadDetail" component={ThreadRoute} />
      <Stack.Screen name="EventDetail" component={EventDetailScreen} />
      <Stack.Screen name="EventEditor" component={EventEditorScreen} options={{ presentation: 'modal' }} />
      <Stack.Screen name="ContactDetail" component={ContactDetailScreen} />
      <Stack.Screen name="ContactEditor" component={ContactEditorScreen} options={{ presentation: 'modal' }} />
      <Stack.Screen name="FileViewer" component={FileViewerScreen} />
      <Stack.Screen
        name="Compose"
        component={ComposeRoute}
        options={{ presentation: 'modal' }}
      />
      <Stack.Screen
        name="AccountConnect"
        component={AccountConnectScreen}
        options={{ presentation: 'modal' }}
      />
    </Stack.Navigator>
  );
}

// ============================================================================
// Stylesheet - Obsidian Design Tokens
// ============================================================================

const useStyles = makeStyles((colors) => ({
  screenContainer: {
    flex: 1,
    backgroundColor: colors.background,
  },
  mailTopBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: spacing.base,
    paddingTop: spacing.md,
    paddingBottom: spacing.sm,
    backgroundColor: colors.background,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  accountSelector: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surface,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.md,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: colors.border,
  },
  accountEmailText: {
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.medium,
    marginLeft: spacing.sm,
  },
  iconButton: {
    padding: spacing.sm,
    borderRadius: radii.md,
  },
  filterScroller: {
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.sm,
    gap: spacing.sm,
  },
  folderChip: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.full,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  folderChipActive: {
    backgroundColor: colors.surfaceActive,
    borderColor: colors.accent,
  },
  folderChipText: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.medium,
  },
  folderChipTextActive: {
    color: colors.text,
    fontWeight: typography.fontWeights.semibold,
  },
  categoryScroller: {
    paddingHorizontal: spacing.base,
    paddingBottom: spacing.sm,
    gap: spacing.xs,
  },
  categoryChip: {
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xxs,
    borderRadius: radii.sm,
    backgroundColor: colors.surface,
  },
  categoryChipActive: {
    backgroundColor: colors.surfaceElevated,
  },
  categoryChipText: {
    color: colors.muted,
    fontSize: typography.fontSizes.tiny,
    fontWeight: typography.fontWeights.medium,
  },
  categoryChipTextActive: {
    color: colors.text,
  },
  listContent: {
    paddingHorizontal: spacing.base,
    paddingBottom: 90,
  },
  threadItem: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    borderRadius: radii.lg,
    padding: spacing.md,
    marginBottom: spacing.sm,
  },
  threadItemUnread: {
    borderColor: colors.border,
    backgroundColor: colors.surfaceElevated,
  },
  threadItemHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: spacing.xs,
  },
  senderContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    marginRight: spacing.sm,
  },
  senderText: {
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.medium,
  },
  textBold: {
    fontWeight: typography.fontWeights.bold,
  },
  threadHeaderRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  timestampText: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
  },
  starButton: {
    padding: spacing.xxs,
  },
  subjectText: {
    color: colors.text,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.medium,
    marginBottom: spacing.xs,
  },
  snippetText: {
    color: colors.textSecondary,
    fontSize: typography.fontSizes.sm,
    lineHeight: typography.lineHeights.sm,
    marginBottom: spacing.sm,
  },
  threadFooter: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  securityBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  securityText: {
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.medium,
  },
  categoryPill: {
    paddingHorizontal: spacing.xs,
    paddingVertical: spacing.xxs,
    borderRadius: radii.xs,
    marginLeft: spacing.xs,
  },
  categoryPillText: {
    color: colors.textInverse,
    fontSize: typography.fontSizes.tiny,
    fontWeight: typography.fontWeights.bold,
  },
  countBadge: {
    backgroundColor: colors.surfaceActive,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xxs,
    borderRadius: radii.full,
  },
  countBadgeText: {
    color: colors.muted,
    fontSize: typography.fontSizes.tiny,
  },
  centerBox: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: spacing.xl,
  },
  loadingText: {
    color: colors.muted,
    marginTop: spacing.md,
    fontSize: typography.fontSizes.sm,
  },
  emptyTitle: {
    color: colors.text,
    fontSize: typography.fontSizes.lg,
    fontWeight: typography.fontWeights.bold,
    marginTop: spacing.md,
  },
  emptySubtitle: {
    color: colors.muted,
    fontSize: typography.fontSizes.sm,
    marginTop: spacing.xs,
    textAlign: 'center',
  },
  fab: {
    position: 'absolute',
    bottom: 24,
    right: 20,
    backgroundColor: colors.secondaryAccent,
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.lg,
    borderRadius: radii.full,
    elevation: 4,
    gap: spacing.sm,
  },
  fabText: {
    color: colors.text,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.semibold,
  },
  searchHeader: {
    padding: spacing.base,
    backgroundColor: colors.background,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  searchInputWrapper: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
  },
  searchIcon: {
    marginRight: spacing.sm,
  },
  searchInput: {
    flex: 1,
    color: colors.text,
    fontSize: typography.fontSizes.base,
    paddingVertical: spacing.md,
  },
  searchFiltersRow: {
    flexDirection: 'row',
    marginTop: spacing.sm,
    gap: spacing.sm,
  },
  searchFilterChip: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.sm,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  searchFilterChipActive: {
    borderColor: colors.accent,
    backgroundColor: colors.surfaceElevated,
  },
  searchFilterChipText: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
  },
  searchFilterChipTextActive: {
    color: colors.accent,
    fontWeight: typography.fontWeights.semibold,
  },
  devHeader: {
    padding: spacing.base,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  devTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  devTitle: {
    color: colors.text,
    fontSize: typography.fontSizes.xl,
    fontWeight: typography.fontWeights.bold,
  },
  devSubtitle: {
    color: colors.muted,
    fontSize: typography.fontSizes.sm,
    marginTop: spacing.xxs,
  },
  analyticsRow: {
    flexDirection: 'row',
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.md,
    gap: spacing.sm,
  },
  statBox: {
    flex: 1,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    padding: spacing.sm,
    alignItems: 'center',
  },
  statValue: {
    color: colors.text,
    fontSize: typography.fontSizes.md,
    fontWeight: typography.fontWeights.bold,
  },
  statLabel: {
    color: colors.muted,
    fontSize: typography.fontSizes.tiny,
    marginTop: spacing.xxs,
  },
  devTabRow: {
    flexDirection: 'row',
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  devTab: {
    flex: 1,
    paddingVertical: spacing.md,
    alignItems: 'center',
  },
  devTabActive: {
    borderBottomWidth: 2,
    borderBottomColor: colors.secondaryAccent,
  },
  devTabText: {
    color: colors.muted,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.medium,
  },
  devTabTextActive: {
    color: colors.text,
    fontWeight: typography.fontWeights.bold,
  },
  devContent: {
    padding: spacing.base,
  },
  keyAlertCard: {
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.secondaryAccent,
    borderRadius: radii.lg,
    padding: spacing.base,
    marginBottom: spacing.base,
  },
  keyAlertTitle: {
    color: colors.secondaryAccent,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.bold,
  },
  keyAlertSubtitle: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
    marginTop: spacing.xxs,
  },
  codeSnippetRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: colors.background,
    padding: spacing.md,
    borderRadius: radii.md,
    marginTop: spacing.sm,
  },
  codeText: {
    color: colors.accent,
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: typography.fontSizes.xs,
    flex: 1,
  },
  actionCard: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.lg,
    padding: spacing.base,
    marginBottom: spacing.base,
  },
  cardHeader: {
    color: colors.text,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.semibold,
    marginBottom: spacing.sm,
  },
  inputWithButton: {
    gap: spacing.sm,
  },
  formInput: {
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    color: colors.text,
    padding: spacing.md,
    fontSize: typography.fontSizes.sm,
  },
  buttonText: {
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  revokeButton: {
    paddingVertical: spacing.xxs,
    paddingHorizontal: spacing.sm,
    backgroundColor: colors.dangerSubtle,
    borderRadius: radii.sm,
  },
  revokeText: {
    color: colors.danger,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.medium,
  },
  keyPrefixText: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
    marginTop: spacing.xs,
  },
  verifyButton: {
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xxs,
    borderRadius: radii.xs,
    borderWidth: 1,
    borderColor: colors.border,
  },
  verifyButtonSuccess: {
    borderColor: colors.success,
    backgroundColor: colors.successSubtle,
  },
  verifyButtonText: {
    color: colors.muted,
    fontSize: typography.fontSizes.tiny,
  },
  verifyButtonTextSuccess: {
    color: colors.success,
    fontWeight: typography.fontWeights.bold,
  },
  dnsSection: {
    marginTop: spacing.sm,
    paddingTop: spacing.sm,
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle,
  },
  dnsTitle: {
    color: colors.textSecondary,
    fontSize: typography.fontSizes.xs,
    marginBottom: spacing.xs,
  },
  dnsRecordRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginVertical: spacing.xxs,
  },
  dnsTypePill: {
    color: colors.accent,
    fontSize: typography.fontSizes.tiny,
    fontWeight: typography.fontWeights.bold,
    width: 45,
  },
  dnsHost: {
    color: colors.text,
    fontSize: typography.fontSizes.xs,
    flex: 1,
  },
  dnsValue: {
    color: colors.muted,
    fontSize: typography.fontSizes.tiny,
    flex: 1,
  },
  sectionHeader: {
    color: colors.text,
    fontSize: typography.fontSizes.md,
    fontWeight: typography.fontWeights.bold,
    marginTop: spacing.base,
    marginBottom: spacing.sm,
  },
  inputLabel: {
    color: colors.textSecondary,
    fontSize: typography.fontSizes.xs,
    marginTop: spacing.sm,
    marginBottom: spacing.xs,
  },
  detailHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.base,
    paddingTop: spacing.md,
    paddingBottom: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  backButton: {
    padding: spacing.sm,
    marginRight: spacing.sm,
  },
  detailHeaderTitle: {
    flex: 1,
    color: colors.text,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.bold,
  },
  detailActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  detailContent: {
    padding: spacing.base,
    paddingBottom: 80,
  },
  securityAlertCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    borderRadius: radii.md,
    gap: spacing.sm,
    marginBottom: spacing.md,
  },
  securityAlertText: {
    color: colors.text,
    fontSize: typography.fontSizes.xs,
  },
  aiButton: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.secondaryAccent,
    borderRadius: radii.md,
    padding: spacing.md,
    gap: spacing.sm,
    justifyContent: 'center',
    marginBottom: spacing.md,
  },
  aiButtonText: {
    color: colors.secondaryAccent,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  aiResultCard: {
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  aiResultTitle: {
    color: colors.secondaryAccent,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.bold,
    marginBottom: spacing.xs,
  },
  aiResultBody: {
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    lineHeight: typography.lineHeights.base,
  },
  messageCard: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    borderRadius: radii.lg,
    padding: spacing.base,
    marginBottom: spacing.md,
  },
  messageHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: spacing.md,
  },
  messageSender: {
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.bold,
  },
  messageRecipients: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
    marginTop: spacing.xxs,
  },
  messageBody: {
    color: colors.text,
    fontSize: typography.fontSizes.base,
    lineHeight: typography.lineHeights.base,
  },
  replyFooter: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: colors.surface,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    padding: spacing.base,
  },
  composeHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.base,
    paddingTop: spacing.md,
    paddingBottom: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  composeTitle: {
    color: colors.text,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.bold,
    flex: 1,
    marginLeft: spacing.sm,
  },
  sendButtonHeader: {
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.md,
  },
  composeContent: {
    padding: spacing.base,
    flex: 1,
  },
  composeInputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
    paddingVertical: spacing.sm,
  },
  composeLabel: {
    color: colors.muted,
    fontSize: typography.fontSizes.sm,
    width: 65,
  },
  composeInput: {
    flex: 1,
    color: colors.text,
    fontSize: typography.fontSizes.sm,
  },
  bodyTextArea: {
    flex: 1,
    color: colors.text,
    fontSize: typography.fontSizes.base,
    paddingTop: spacing.md,
    lineHeight: typography.lineHeights.base,
  },
  connectContent: {
    padding: spacing.base,
  },
  providerSelectRow: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginBottom: spacing.md,
  },
  providerOption: {
    flex: 1,
    paddingVertical: spacing.sm,
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.sm,
  },
  providerOptionActive: {
    borderColor: colors.accent,
    backgroundColor: colors.surfaceElevated,
  },
  providerOptionText: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
  },
  providerOptionTextActive: {
    color: colors.text,
    fontWeight: typography.fontWeights.bold,
  },
  loadingCenter: {
    justifyContent: 'center',
    alignItems: 'center',
  },
}));
