import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (name: string): string => readFileSync(new URL(name, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const source = read('./FilesApp.tsx');
const driveSource = read('./DriveView.tsx');
const css = read('../../styles/files.css');

function phoneBlocks(text: string): string {
  let out = '';
  let from = 0;
  for (;;) {
    const start = text.indexOf('@media (max-width: 767px)', from);
    if (start < 0) return out;
    const open = text.indexOf('{', start);
    let depth = 0;
    let i = open;
    for (; i < text.length; i += 1) {
      if (text[i] === '{') depth += 1;
      else if (text[i] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    out += text.slice(open + 1, i);
    from = i;
  }
}

import { driveViewState } from '@/lib/api-drive';

describe('FilesApp keeps Attachments and adds My Drive', () => {
  it('offers both views and an Upload button', () => {
    expect(source).toContain("{ label: 'Attachments', value: 'attachments' }");
    expect(source).toContain("{ label: 'My Drive', value: 'drive' }");
    expect(source).toMatch(/className="qf-btn qf-primary qf-upload-btn" onClick=\{chooseFiles\}>\s*<Upload size=\{15\} aria-hidden="true" \/> Upload/);
    expect(source).toContain('aria-label="Upload files"');
    expect(source).toContain('<input ref={fileInputRef} type="file" multiple hidden');
  });

  it('keeps the attachments list, chips and preview behind the attachments view', () => {
    expect(source).toContain("{view === 'attachments' ? (\n      <div className=\"qf-chips\"");
    expect(source).toContain('const previewOpen = view === \'attachments\' && selected !== null;');
    expect(source).toContain('<DriveView drive={drive} query={query} onUpload={chooseFiles} />');
  });

  it('handles drag and drop on the module root and ignores non-file drags', () => {
    expect(source).toMatch(/onDragEnter=\{onDragEnter\}[\s\S]*onDrop=\{onDrop\}/);
    expect(source).toContain("includes('Files')");
    expect(source).toContain('filesFromDataTransfer(event.dataTransfer)');
  });
});

describe('PDF preview no longer uses a script-capable frame (#1260, #1293)', () => {
  it('has no iframe and never allows same-origin', () => {
    expect(source).not.toMatch(/<iframe/);
    expect(source).not.toContain('allow-same-origin');
    expect(source).not.toContain('allow-scripts');
    expect(driveSource).not.toMatch(/<iframe|allow-same-origin/);
  });

  it('opens the blob in a new tab without opener or referrer', () => {
    expect(source).toContain("window.open(url, '_blank', 'noopener,noreferrer')");
    expect(source).toContain('Open preview');
  });

  it('keeps the blob type forced to application/pdf', () => {
    expect(read('../../lib/api-files.ts')).toContain("PREVIEW_TYPES[declared] ? declared : 'application/octet-stream'");
  });
});

describe('files.css Drive rules', () => {
  const phone = phoneBlocks(css);

  it('shows the FAB only on phones, 44px, and hides the toolbar button there', () => {
    expect(css).toMatch(/\.qf-fab \{ display: none; \}/);
    expect(css.indexOf('.qf-fab { display: none; }')).toBeLessThan(css.indexOf('@media (max-width: 767px)', css.indexOf('.qf-fab { display: none; }')));
    expect(phone).toMatch(/\.qf-fab \{[^}]*display: inline-grid;[^}]*width: 44px;[^}]*height: 44px;/);
    expect(phone).toMatch(/\.qf-fab \{[^}]*min-width: 44px;[^}]*min-height: 44px;/);
    expect(phone).toMatch(/\.qf-toolbar-end \{ display: none; \}/);
  });

  it('keeps the FAB above the search pill and the home indicator', () => {
    expect(phone).toMatch(/\.qf-fab \{[^}]*bottom: calc\(var\(--tabbar-h, 56px\) \+ 16px \+ 52px \+ 12px \+ env\(safe-area-inset-bottom, 0px\)\);/);
  });

  it('removed the PDF frame rules and uses tokens for the new colors', () => {
    expect(css).not.toContain('.qf-preview-pdf');
    const drivePart = css.slice(css.indexOf('/* My Drive (QuantDrive first slice)'));
    expect(drivePart).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it('gives touch targets on phone upload and row actions at least 44px', () => {
    expect(phone).toMatch(/\.qf-icon-btn, \.qf-back \{[^}]*min-height: 44px/);
    expect(phone).toMatch(/\.qf-drow \{[^}]*min-height: 56px/);
  });
});


describe('My Drive states', () => {
  const base = { loading: false, disabled: false, error: null, fileCount: 0, visibleCount: 0, uploadCount: 0 };

  it('picks the body in priority order', () => {
    expect(driveViewState({ ...base, loading: true, disabled: true, error: 'x' })).toBe('loading');
    expect(driveViewState({ ...base, disabled: true, error: 'x' })).toBe('disabled');
    expect(driveViewState({ ...base, error: 'x' })).toBe('error');
    expect(driveViewState(base)).toBe('empty');
    expect(driveViewState({ ...base, uploadCount: 1 })).toBe('uploads-only');
    expect(driveViewState({ ...base, fileCount: 3 })).toBe('no-match');
    expect(driveViewState({ ...base, fileCount: 3, visibleCount: 2 })).toBe('list');
  });

  it('renders each state with its copy and actions', () => {
    expect(driveSource).toContain('{DRIVE_SETUP_MESSAGE}');
    expect(driveSource).toContain('Check again');
    expect(driveSource).toContain('Could not load Drive');
    expect(driveSource).toContain('Your Drive is empty');
    expect(driveSource).toContain('You can also drag files into this window.');
    expect(driveSource).toContain('<div className="qf-state" role="alert">');
    expect(read('../../lib/api-drive.ts')).toContain("export const DRIVE_SETUP_MESSAGE = 'Drive is being set up';");
  });

  it('gives every Drive row Download and Delete with the file name in the label', () => {
    expect(driveSource).toContain('aria-label={`Download ${file.name}`}');
    expect(driveSource).toContain('aria-label={`Delete ${file.name}`}');
    expect(driveSource).toContain("disabled={file.status !== 'ready' || busy === 'download'}");
    // Delete asks first.
    expect(driveSource).toContain('onAskDelete(file.id)');
  });

  it('shows a progress row with Cancel, Retry and a quota bar', () => {
    expect(driveSource).toContain('aria-label={`Cancel upload of ${row.name}`}');
    expect(driveSource).toContain('aria-label={`Retry upload of ${row.name}`}');
    expect(driveSource).toContain('role="progressbar"');
    expect(driveSource).toContain('aria-label="Storage used"');
  });

  it('warns before the page is closed mid-upload', () => {
    expect(driveSource).toContain("window.addEventListener('beforeunload', warn)");
  });
});
describe('Drive polish (#1335)', () => {
  it('clears the disabled state when a reload fails with a non-503 error', () => {
    expect(driveSource).toMatch(/setNextCursor\(null\);\s*return;\s*\}\s*\/\/[^\n]*\n\s*setDisabled\(false\);\s*setError\(driveErrorMessage\(cause\)\);/);
  });

  it('returns focus to the row Delete button after Keep or Escape', () => {
    expect(driveSource).toContain('onCancelDelete={dismissConfirm}');
    expect(driveSource).toContain("if (event.key === 'Escape') dismissConfirm();");
    expect(driveSource).toContain('.qf-icon-danger`)?.focus()');
  });

  it('documents the uploads release route', () => {
    expect(read('../../lib/api-drive.ts')).toContain('DELETE /v1/drive/uploads/:id -> 204');
  });
});

describe('final upload errors have no Retry (#1325)', () => {
  it('hides Retry for a row flagged final and clears the flag on a new attempt', () => {
    expect(driveSource).toContain("(row.status === 'error' || row.status === 'canceled') && !row.final");
    expect(driveSource).toContain('final: isFinalUploadError(cause)');
    expect(driveSource).toContain("patch(id, { status: 'queued', error: undefined, final: undefined,");
  });
});
