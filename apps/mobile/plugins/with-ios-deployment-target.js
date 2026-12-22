/**
 * Expo config plugin that enforces a minimum iOS deployment target (default 15.1)
 * on both the app Xcode project and every CocoaPods / generated target.
 *
 * Xcode 27.3 rejects deployment targets below 15.0 (several Expo 52 / community
 * pod resource bundles still declare 13.4).
 */
const { withPodfile, withXcodeProject } = require('expo/config-plugins');

const DEFAULT_MIN_TARGET = '15.1';
const MARKER = '# [QuantMail] Enforce minimum iOS deployment target';

function bumpXcodeProjectTargets(project, minTarget) {
  const minNum = parseFloat(minTarget);
  const configs = project.pbxXCBuildConfigurationSection();
  if (!configs || typeof configs !== 'object') {
    return;
  }
  for (const key of Object.keys(configs)) {
    const entry = configs[key];
    if (!entry || typeof entry !== 'object' || !entry.buildSettings) {
      continue;
    }
    const raw = entry.buildSettings.IPHONEOS_DEPLOYMENT_TARGET;
    const cleaned = raw === undefined || raw === null ? '' : String(raw).replace(/['"]/g, '').trim();
    const parsed = parseFloat(cleaned);
    if (!cleaned || Number.isNaN(parsed) || parsed < minNum) {
      entry.buildSettings.IPHONEOS_DEPLOYMENT_TARGET = minTarget;
    }
  }
}

function buildPodfileSnippet(minTarget) {
  return [
    `    ${MARKER} ${minTarget}`,
    '    installer.pods_project.targets.each do |target|',
    '      target.build_configurations.each do |config|',
    "        current = config.build_settings['IPHONEOS_DEPLOYMENT_TARGET']",
    `        if current.to_s.empty? || current.to_f < ${minTarget}`,
    `          config.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '${minTarget}'`,
    '        end',
    '      end',
    '    end',
    '    installer.generated_projects.each do |project|',
    '      project.targets.each do |target|',
    '        target.build_configurations.each do |config|',
    "          current = config.build_settings['IPHONEOS_DEPLOYMENT_TARGET']",
    `          if current.to_s.empty? || current.to_f < ${minTarget}`,
    `            config.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '${minTarget}'`,
    '          end',
    '        end',
    '      end',
    '    end',
  ].join('\n');
}

function findPostInstallEndIndex(lines, startIndex) {
  let depth = 1;
  const openRe = /\b(do|def|class|module|if|unless|case|begin|while|until|for)\b/;
  const endRe = /\bend\b/;
  for (let i = startIndex + 1; i < lines.length; i++) {
    const code = lines[i].replace(/#.*$/, '');
    if (openRe.test(code)) {
      // Ignore trailing inline `if`/`unless` modifiers by checking block-opening position
      const trimmed = code.trim();
      if (/^(def|class|module|if|unless|case|begin|while|until|for)\b/.test(trimmed) || /\bdo(\s*\|[^|]*\|)?\s*$/.test(trimmed)) {
        depth += 1;
      }
    }
    if (endRe.test(code) && /^\s*end\b/.test(code)) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function injectPodfileHook(contents, minTarget) {
  if (contents.includes(MARKER)) {
    return contents;
  }
  const snippet = buildPodfileSnippet(minTarget);
  const lines = contents.split(/\r?\n/);
  const postInstallIdx = lines.findIndex((line) => /^\s*post_install\s+do\s+\|installer\|/.test(line));
  if (postInstallIdx === -1) {
    return `${contents.trimEnd()}\n\npost_install do |installer|\n${snippet}\nend\n`;
  }
  const endIdx = findPostInstallEndIndex(lines, postInstallIdx);
  if (endIdx === -1) {
    return contents;
  }
  lines.splice(endIdx, 0, snippet);
  return lines.join('\n');
}

function withIosDeploymentTarget(config, options = {}) {
  const minTarget =
    options && typeof options.minTarget === 'string' && options.minTarget.trim()
      ? options.minTarget.trim()
      : DEFAULT_MIN_TARGET;

  config = withXcodeProject(config, (cfg) => {
    bumpXcodeProjectTargets(cfg.modResults, minTarget);
    return cfg;
  });

  config = withPodfile(config, (cfg) => {
    cfg.modResults.contents = injectPodfileHook(cfg.modResults.contents, minTarget);
    return cfg;
  });

  return config;
}

module.exports = withIosDeploymentTarget;
