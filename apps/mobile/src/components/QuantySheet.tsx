import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, KeyboardAvoidingView, Modal, Platform, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { makeStyles } from '../theme/ThemeProvider';
import { radii, spacing } from '../theme/spacing';
import { rn } from '../lib/mail-utils';
import { keyboardLift } from '../lib/keyboard-padding';
import {
  applyHandleAction,
  clampDragHeight,
  handleActions,
  handleValue,
  isDrag,
  motionPlan,
  settleSnap,
  shouldGrowForAnswer,
  snapForKeyboard,
  snapHeights,
  toggleSnap,
  type SheetSnap,
} from '../lib/quanty-sheet';

interface QuantySheetProps {
  /** Called once the sheet has finished closing (animation done). */
  onRequestClose: () => void;
  /**
   * Bump this number to grow the sheet to full screen (used when the first answer arrives). It only
   * has an effect while the sheet is at half and has not grown before (see shouldGrowForAnswer).
   */
  growSignal?: number;
  /** The body. Receives a function that closes the sheet with its animation. */
  children: (requestClose: () => void) => React.ReactNode;
}

/**
 * Bottom sheet for Quanty: opens at half height, drags up to full screen, drags or flicks down to
 * close. Only RN Animated and PanResponder are used (no new dependency). Heights, thresholds and
 * the keyboard rule are pure and tested in lib/quanty-sheet.ts.
 *
 * Not device-verified: the gesture feel, the iOS keyboard lift and the Android resize behavior.
 */
export function QuantySheet({ onRequestClose, growSignal = 0, children }: QuantySheetProps): React.ReactNode {
  const styles = useStyles();
  const insets = useSafeAreaInsets();

  const [windowHeight, setWindowHeight] = useState(() => rn.Dimensions.get('window').height);
  const [ready, setReady] = useState(false);
  const [snap, setSnap] = useState<SheetSnap>('half');
  const [nonce, setNonce] = useState(0);
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const keyboardRef = useRef(0);
  const [reduceMotion, setReduceMotion] = useState(false);

  // On iOS the KeyboardAvoidingView pads the overlay, so the sheet must fit in what is left. On
  // Android the window itself resizes (softwareKeyboardLayoutMode resize) and onLayout reports it.
  const obstruction = keyboardLift(Platform.OS, keyboardHeight);
  const heights = snapHeights({ windowHeight: windowHeight - obstruction, insetTop: insets.top });

  const height = useRef(new rn.Animated.Value(0)).current;
  const current = useRef(0);
  const heightsRef = useRef(heights);
  heightsRef.current = heights;
  const snapRef = useRef<SheetSnap>(snap);
  snapRef.current = snap;
  const dragging = useRef(false);
  const dragStart = useRef(0);
  const closeRef = useRef(onRequestClose);
  closeRef.current = onRequestClose;
  const reduceRef = useRef(reduceMotion);
  reduceRef.current = reduceMotion;
  const alive = useRef(true);
  const closing = useRef(false);

  useEffect(() => {
    const id = height.addListener(({ value }: { value: number }) => {
      current.current = value;
    });
    return () => height.removeListener(id);
  }, [height]);

  useEffect(() => {
    alive.current = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((on: boolean) => { if (alive.current) setReduceMotion(on); })
      .catch(() => undefined);
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const show = rn.Keyboard.addListener(showEvent, (event: { endCoordinates?: { height?: number } }) => {
      keyboardRef.current = event?.endCoordinates?.height ?? 0;
      setKeyboardHeight(keyboardRef.current);
      setSnap((value) => snapForKeyboard(value, true));
    });
    const hide = rn.Keyboard.addListener(hideEvent, () => {
      keyboardRef.current = 0;
      setKeyboardHeight(0);
    });
    return () => {
      alive.current = false;
      height.stopAnimation();
      show.remove();
      hide.remove();
    };
  }, [height]);

  const animateTo = useCallback((target: SheetSnap, done?: () => void) => {
    const toHeight = heightsRef.current[target];
    const plan = motionPlan(reduceRef.current, current.current, toHeight);
    height.stopAnimation();
    if (plan.durationMs === 0) {
      height.setValue(toHeight);
      done?.();
      return;
    }
    const animation = plan.spring
      ? rn.Animated.spring(height, { toValue: toHeight, friction: 9, tension: 80, useNativeDriver: false })
      : rn.Animated.timing(height, {
        toValue: toHeight,
        duration: plan.durationMs,
        easing: rn.Easing.out(rn.Easing.cubic),
        useNativeDriver: false,
      });
    animation.start(({ finished }: { finished: boolean }) => {
      if (finished) done?.();
    });
  }, [height]);

  // Settle at the current snap whenever the snap, a release or the available height changes.
  useEffect(() => {
    if (!ready || dragging.current) return;
    if (snap === 'closed') {
      if (closing.current) return;
      closing.current = true;
      animateTo('closed', () => { if (alive.current) closeRef.current(); });
      return;
    }
    animateTo(snap);
  }, [snap, nonce, heights.half, heights.full, ready, animateTo]);

  const requestClose = useCallback(() => {
    setSnap('closed');
    setNonce((value) => value + 1);
  }, []);

  // First answer of the conversation: grow to full once (Gmail Gemini pattern).
  const grewRef = useRef(false);
  const seenGrow = useRef(growSignal);
  useEffect(() => {
    if (growSignal === seenGrow.current) return;
    seenGrow.current = growSignal;
    if (!shouldGrowForAnswer({ snap: snapRef.current, alreadyGrew: grewRef.current })) return;
    grewRef.current = true;
    setSnap('full');
    setNonce((value) => value + 1);
  }, [growSignal]);

  const pan = useRef(rn.PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: (_event: unknown, gesture: { dy: number }) => isDrag(gesture.dy),
    onPanResponderGrant: () => {
      dragging.current = true;
      height.stopAnimation((value: number) => { dragStart.current = value; });
    },
    onPanResponderMove: (_event: unknown, gesture: { dy: number }) => {
      height.setValue(clampDragHeight(dragStart.current - gesture.dy, heightsRef.current));
    },
    onPanResponderRelease: (_event: unknown, gesture: { dy: number; vy: number }) => {
      dragging.current = false;
      if (!isDrag(gesture.dy)) {
        setSnap((value) => toggleSnap(value));
      } else {
        setSnap(settleSnap({
          height: current.current,
          velocityUp: -gesture.vy,
          start: snapRef.current,
        }, heightsRef.current));
      }
      setNonce((value) => value + 1);
    },
    onPanResponderTerminate: () => {
      dragging.current = false;
      setNonce((value) => value + 1);
    },
  })).current;

  const scrimOpacity = height.interpolate({
    inputRange: [0, Math.max(1, heights.half)],
    outputRange: [0, 1],
    extrapolate: 'clamp',
  });

  const actions = handleActions(snap);

  return (
    <Modal
      visible
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={requestClose}
    >
      <KeyboardAvoidingView
        style={styles.fill}
        enabled={Platform.OS === 'ios'}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View
          style={styles.fill}
          onLayout={(event: { nativeEvent: { layout: { height: number } } }) => {
            const next = event.nativeEvent.layout.height;
            if (next > 0) setWindowHeight(next + keyboardLift(Platform.OS, keyboardRef.current));
            setReady(true);
          }}
        >
          <rn.Animated.View style={[styles.scrim, { opacity: scrimOpacity }]}>
            <TouchableOpacity
              style={styles.fill}
              activeOpacity={1}
              onPress={requestClose}
              accessible={false}
              importantForAccessibility="no"
            />
          </rn.Animated.View>

          <rn.Animated.View
            style={[styles.sheet, { height }]}
            accessibilityViewIsModal
            onAccessibilityEscape={requestClose}
          >
            <View
              {...pan.panHandlers}
              style={styles.handleZone}
              accessible
              accessibilityRole="button"
              accessibilityLabel="Quanty sheet size"
              accessibilityValue={{ text: handleValue(snap) }}
              accessibilityActions={actions.map((action) => ({ name: action.name, label: action.label }))}
              onAccessibilityAction={(event: { nativeEvent: { actionName: string } }) => {
                const name = event.nativeEvent.actionName;
                if (name === 'dismiss') {
                  requestClose();
                  return;
                }
                setSnap((value) => applyHandleAction(value, name));
                setNonce((value) => value + 1);
              }}
            >
              <View style={styles.grabber} />
            </View>
            <View style={styles.body}>{children(requestClose)}</View>
          </rn.Animated.View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const useStyles = makeStyles((colors) => ({
  fill: { flex: 1 },
  scrim: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: colors.overlay,
  },
  sheet: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    overflow: 'hidden',
    borderTopLeftRadius: radii.xl,
    borderTopRightRadius: radii.xl,
    backgroundColor: colors.background,
    borderTopWidth: 1,
    borderColor: colors.borderSubtle,
  },
  handleZone: {
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    paddingTop: spacing.xs,
    backgroundColor: colors.surfaceElevated,
  },
  grabber: {
    width: 40,
    height: 5,
    borderRadius: radii.full,
    backgroundColor: colors.border,
  },
  body: { flex: 1 },
}));
