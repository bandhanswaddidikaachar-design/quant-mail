/**
 * Expo config plugin: adopt the UIKit scene lifecycle on Expo SDK 52 / React Native 0.76 (Objective-C AppDelegate).
 *
 * iOS 27 SDK apps without UIApplicationSceneManifest abort at launch (Apple TN3187). SDK 52 has no official
 * scene support (first official support: Expo SDK 57 backport via expo-build-properties and SDK 58 default),
 * so this plugin adds a minimal SceneDelegate that hands the window RCTAppDelegate already created to the scene
 * and forwards URL and user-activity events to the existing AppDelegate methods.
 *
 * NOT built or run on a device. See NOTES.md.
 */
const SCENE_CLASS = 'SceneDelegate';

function buildSceneManifest() {
  return {
    UIApplicationSupportsMultipleScenes: false,
    UISceneConfigurations: {
      UIWindowSceneSessionRoleApplication: [
        { UISceneConfigurationName: 'Default Configuration', UISceneDelegateClassName: SCENE_CLASS },
      ],
    },
  };
}

function applySceneManifest(plist) {
  const existing = plist.UIApplicationSceneManifest;
  if (existing && JSON.stringify(existing) !== JSON.stringify(buildSceneManifest())) {
    throw new Error('with-ios-scene-delegate: UIApplicationSceneManifest is already declared by something else.');
  }
  plist.UIApplicationSceneManifest = buildSceneManifest();
  return plist;
}

const SCENE_HEADER = `#import <UIKit/UIKit.h>

@interface ${SCENE_CLASS} : UIResponder <UIWindowSceneDelegate>
@property (nonatomic, strong, nullable) UIWindow *window;
@end
`;

const SCENE_SOURCE = `#import "${SCENE_CLASS}.h"
#import "AppDelegate.h"

@implementation ${SCENE_CLASS}

- (AppDelegate *)appDelegate
{
  return (AppDelegate *)UIApplication.sharedApplication.delegate;
}

- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)connectionOptions
{
  if (![scene isKindOfClass:[UIWindowScene class]]) {
    return;
  }
  UIWindowScene *windowScene = (UIWindowScene *)scene;
  // RCTAppDelegate created self.window and the React root view in didFinishLaunching. Attach it to this scene.
  UIWindow *window = [self appDelegate].window;
  if (window == nil) {
    NSLog(@"[QuantMail scene] RISK-2: AppDelegate.window is nil (EXAppDelegateWrapper may not expose it). Launch will show a black screen.");
    return;
  }
  window.windowScene = windowScene;
  self.window = window;
  [window makeKeyAndVisible];

  for (UIOpenURLContext *context in connectionOptions.URLContexts) {
    [[self appDelegate] application:UIApplication.sharedApplication openURL:context.URL options:@{}];
  }
  for (NSUserActivity *activity in connectionOptions.userActivities) {
    [[self appDelegate] application:UIApplication.sharedApplication continueUserActivity:activity restorationHandler:^(NSArray<id<UIUserActivityRestoring>> *_Nullable restorableObjects) {}];
  }
}

- (void)scene:(UIScene *)scene openURLContexts:(NSSet<UIOpenURLContext *> *)URLContexts
{
  for (UIOpenURLContext *context in URLContexts) {
    [[self appDelegate] application:UIApplication.sharedApplication openURL:context.URL options:@{}];
  }
}

- (void)scene:(UIScene *)scene continueUserActivity:(NSUserActivity *)userActivity
{
  [[self appDelegate] application:UIApplication.sharedApplication continueUserActivity:userActivity restorationHandler:^(NSArray<id<UIUserActivityRestoring>> *_Nullable restorableObjects) {}];
}

- (void)sceneDidBecomeActive:(UIScene *)scene
{
  id<UIApplicationDelegate> delegate = UIApplication.sharedApplication.delegate;
  if ([delegate respondsToSelector:@selector(applicationDidBecomeActive:)]) {
    [delegate applicationDidBecomeActive:UIApplication.sharedApplication];
  }
}

- (void)sceneWillResignActive:(UIScene *)scene
{
  id<UIApplicationDelegate> delegate = UIApplication.sharedApplication.delegate;
  if ([delegate respondsToSelector:@selector(applicationWillResignActive:)]) {
    [delegate applicationWillResignActive:UIApplication.sharedApplication];
  }
}

- (void)sceneWillEnterForeground:(UIScene *)scene
{
  id<UIApplicationDelegate> delegate = UIApplication.sharedApplication.delegate;
  if ([delegate respondsToSelector:@selector(applicationWillEnterForeground:)]) {
    [delegate applicationWillEnterForeground:UIApplication.sharedApplication];
  }
}

- (void)sceneDidEnterBackground:(UIScene *)scene
{
  id<UIApplicationDelegate> delegate = UIApplication.sharedApplication.delegate;
  if ([delegate respondsToSelector:@selector(applicationDidEnterBackground:)]) {
    [delegate applicationDidEnterBackground:UIApplication.sharedApplication];
  }
}

@end
`;

/** Printed once per prebuild so a failed iOS 27 build or launch can be matched to a risk quickly. */
const RISK_CHECKLIST = [
  'RISK-1 unattached window: iOS 27 aborts before the scene connects. Symptom: the same SIGTRAP in _UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption. Fall back to Expo SDK 58 (option A).',
  'RISK-2 AppDelegate.window is nil: black screen at launch; the device log contains "[QuantMail scene] RISK-2".',
  'RISK-3 UIScreen.main or keyWindow reads in SDK 52 modules: wrong layout or safe-area insets on iOS 27 only.',
  'RISK-4 SceneDelegate.m not compiled: link error or "Could not instantiate class named SceneDelegate" at launch. Check the target Compile Sources.',
];

function withIosSceneDelegate(config) {
  console.log('[with-ios-scene-delegate] iOS 27 scene lifecycle plugin active. If the build or launch fails, match it to:\n  ' + RISK_CHECKLIST.join('\n  '));
  const path = require('path');
  const fs = require('fs');
  const { withInfoPlist, withDangerousMod, withXcodeProject, IOSConfig } = require('expo/config-plugins');

  config = withInfoPlist(config, (cfg) => {
    applySceneManifest(cfg.modResults);
    return cfg;
  });

  config = withDangerousMod(config, [
    'ios',
    (cfg) => {
      const projectName = IOSConfig.XcodeUtils.getProjectName(cfg.modRequest.projectRoot);
      const dir = path.join(cfg.modRequest.platformProjectRoot, projectName);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${SCENE_CLASS}.h`), SCENE_HEADER);
      fs.writeFileSync(path.join(dir, `${SCENE_CLASS}.m`), SCENE_SOURCE);
      return cfg;
    },
  ]);

  return withXcodeProject(config, (cfg) => {
    const projectName = IOSConfig.XcodeUtils.getProjectName(cfg.modRequest.projectRoot);
    cfg.modResults = IOSConfig.XcodeUtils.addBuildSourceFileToGroup({
      filepath: path.join(projectName, `${SCENE_CLASS}.m`),
      groupName: projectName,
      project: cfg.modResults,
    });
    return cfg;
  });
}

module.exports = withIosSceneDelegate;
module.exports.buildSceneManifest = buildSceneManifest;
module.exports.applySceneManifest = applySceneManifest;
module.exports.SCENE_SOURCE = SCENE_SOURCE;
module.exports.RISK_CHECKLIST = RISK_CHECKLIST;
module.exports.SCENE_HEADER = SCENE_HEADER;
