// Type declarations for Expo & React Native modules when building in decoupled monorepo context

declare namespace React {
  export type ReactNode = any;
  export type ReactElement = any;
  export type FC<P = {}> = (props: P) => ReactNode;
  export type ComponentType<P = {}> = any;
}

declare module 'react' {
  export const createElement: any;
  export const Fragment: any;
  export const useState: <T>(initial: T | (() => T)) => [T, (value: T | ((prev: T) => T)) => void];
  export const useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => void;
  export const useMemo: <T>(factory: () => T, deps: readonly unknown[] | undefined) => T;
  export const useCallback: <T extends (...args: any[]) => any>(callback: T, deps: readonly unknown[]) => T;
  export const useRef: <T>(initial?: T) => { current: T };
  export interface Context<T> { Provider: any; Consumer: any; displayName?: string; __type?: T }
  export const createContext: <T>(defaultValue: T) => Context<T>;
  export const useContext: <T>(context: Context<T>) => T;
  export type ReactNode = any;
  export type ReactElement = any;
  export type FC<P = {}> = (props: P) => ReactNode;
  export type ComponentType<P = {}> = any;
  const React: {
    createElement: any;
    Fragment: any;
    useState: typeof useState;
    useEffect: typeof useEffect;
    useMemo: typeof useMemo;
    useCallback: typeof useCallback;
    useRef: typeof useRef;
    createContext: typeof createContext;
    useContext: typeof useContext;
  };
  export default React;
}

declare module '@quant-os/quant-mail' {
  export const sanitizeMailHtml: (html: string, options?: any) => { html: string; safeHtml?: string; text?: string; blockedImages?: number; blockedTrackersCount?: number };
  export const sanitizeHtmlForEmail: (html: string, options?: any) => { html: string; safeHtml?: string; text?: string; blockedImages?: number; blockedTrackersCount?: number };
}

declare module '@quant-os/quant-mail/src/html-sanitizer' {
  export const sanitizeMailHtml: (
    html: string,
    options?: { blockRemoteImages?: boolean },
  ) => { safeHtml: string; blockedTrackersCount: number; html?: string; blockedImages?: number };
}

declare module 'react-native' {
  export const View: any;
  export const Text: any;
  export const TouchableOpacity: any;
  export const ScrollView: any;
  export const FlatList: any;
  export const TextInput: any;
  export const StyleSheet: {
    create: <T extends Record<string, any>>(styles: T) => T;
  };
  export const Platform: {
    OS: 'ios' | 'android' | 'windows' | 'macos' | 'web';
    Version: string | number;
    select: <T>(specifics: { ios?: T; android?: T; web?: T; default?: T }) => T;
  };
  export const ActivityIndicator: any;
  export const KeyboardAvoidingView: any;
  export const BackHandler: {
    addEventListener: (event: 'hardwareBackPress', handler: () => boolean) => { remove: () => void };
  };
  export const RefreshControl: any;
  export const Modal: any;
  export const Alert: {
    alert: (title: string, message?: string, buttons?: any[], options?: any) => void;
  };
  export type ColorSchemeName = 'light' | 'dark' | null | undefined;
  export const useColorScheme: () => ColorSchemeName;
  export const Appearance: {
    getColorScheme: () => ColorSchemeName;
    addChangeListener: (listener: (prefs: { colorScheme: ColorSchemeName }) => void) => { remove: () => void };
  };
  export const AccessibilityInfo: {
    isHighTextContrastEnabled?: () => Promise<boolean>;
    isReduceMotionEnabled: () => Promise<boolean>;
  };
  export const AppState: {
    currentState: string;
    addEventListener: (
      event: 'change',
      handler: (state: string) => void,
    ) => { remove: () => void };
  };
  export type ViewStyle = any;
  export type TextStyle = any;
  export type ImageStyle = any;
}

declare module '@react-navigation/native' {
  export const NavigationContainer: any;
  export const useNavigation: <T = any>() => T;
  export const useRoute: <T = any>() => T;
  export const useFocusEffect: (effect: () => void | (() => void)) => void;
  export const UNSTABLE_usePreventRemove: (
    preventRemove: boolean,
    callback: (options: { data: { action: import('@react-navigation/routers').NavigationAction } }) => void,
  ) => void;
  export const DefaultTheme: any;
  export const DarkTheme: any;
}

declare module '@react-navigation/native-stack' {
  export const createNativeStackNavigator: <T = any>() => {
    Navigator: any;
    Screen: any;
    Group: any;
  };
}

declare module '@react-navigation/bottom-tabs' {
  export const BottomTabBar: any;
  export const createBottomTabNavigator: <T = any>() => {
    Navigator: any;
    Screen: any;
    Group: any;
  };
}

declare module 'expo' {
  export function registerRootComponent(component: (...args: any[]) => any): void;
}

declare module 'expo-status-bar' {
  export const StatusBar: any;
}

declare module 'expo-clipboard' {
  export const setStringAsync: (text: string) => Promise<boolean>;
  export const getStringAsync: () => Promise<string>;
}

declare module 'expo-haptics' {
  export enum ImpactFeedbackStyle {
    Light = 'light',
    Medium = 'medium',
    Heavy = 'heavy',
  }
  export enum NotificationFeedbackType {
    Success = 'success',
    Warning = 'warning',
    Error = 'error',
  }
  export const impactAsync: (style?: ImpactFeedbackStyle | string) => Promise<void>;
  export const notificationAsync: (type?: NotificationFeedbackType | string) => Promise<void>;
  export const selectionAsync: () => Promise<void>;
}

declare module 'react-native-safe-area-context' {
  export const SafeAreaProvider: any;
  export const SafeAreaView: any;
  export const useSafeAreaInsets: () => { top: number; bottom: number; left: number; right: number };
}

declare module 'react-native-svg' {
  const Svg: any;
  export default Svg;
  export const Circle: any;
  export const Defs: any;
  export const LinearGradient: any;
  export const Path: any;
  export const Rect: any;
  export const Stop: any;
}

declare module 'react-native-screens' {
  export const enableScreens: (shouldEnableScreens?: boolean) => void;
}

declare module '@react-native-async-storage/async-storage' {
  const AsyncStorage: {
    getItem: (key: string) => Promise<string | null>;
    setItem: (key: string, value: string) => Promise<void>;
    removeItem: (key: string) => Promise<void>;
    clear: () => Promise<void>;
    getAllKeys: () => Promise<readonly string[]>;
    multiGet: (keys: readonly string[]) => Promise<readonly [string, string | null][]>;
    multiSet: (keyValuePairs: [string, string][]) => Promise<void>;
    multiRemove: (keys: readonly string[]) => Promise<void>;
  };
  export default AsyncStorage;
}

declare module 'lucide-react-native' {
  export const Moon: any;
  export const Sun: any;
  export const Bell: any;
  export const Info: any;
  export const Server: any;
  export const Mail: any;
  export const Search: any;
  export const Terminal: any;
  export const Settings: any;
  export const Inbox: any;
  export const Send: any;
  export const Star: any;
  export const Trash2: any;
  export const Archive: any;
  export const Clock: any;
  export const AlertTriangle: any;
  export const ShieldCheck: any;
  export const ShieldAlert: any;
  export const Key: any;
  export const Globe: any;
  export const Webhook: any;
  export const RefreshCw: any;
  export const Plus: any;
  export const ArrowLeft: any;
  export const Check: any;
  export const Copy: any;
  export const ExternalLink: any;
  export const ChevronRight: any;
  export const Filter: any;
  export const Sparkles: any;
  export const Code: any;
  export const Sliders: any;
  export const User: any;
  export const Users: any;
  export const CheckCircle: any;
  export const XCircle: any;
  export const Paperclip: any;
  export const Shield: any;
  export const Circle: any;
  export const CircleCheck: any;
  export const SlidersHorizontal: any;
  export const SquarePen: any;
  export const X: any;
  export const ChevronDown: any;
  export const CheckCheck: any;
  export const Calendar: any;
  export const Video: any;
  export const MapPin: any;
  export const FileText: any;
  export const UserPlus: any;
  export const HelpCircle: any;
  export const Tag: any;
  export const Briefcase: any;
  export const Phone: any;
  export const ChevronLeft: any;
  export const CircleHelp: any;
  export const Eye: any;
  export const EyeOff: any;
  export const KeyRound: any;
  export const Laptop: any;
  export const LogOut: any;
  export const Monitor: any;
  export const Smartphone: any;
}
