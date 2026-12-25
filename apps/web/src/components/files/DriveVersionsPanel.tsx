'use client';

/**
 * Version history for one My Drive file (B2a). Loads real versions from /v1/drive and restores
 * through the server; nothing here is cached as truth beyond the current fetch.
 */
import { RotateCcw, X } from 'lucide-react';
import { useEffect, useState, type ReactElement } from 'react';
import { ApiError } from '@/lib/api';
import { formatFileSize } from '@/lib/api-files';
import { listDriveVersions, restoreDriveVersion, type DriveVersion } from '@/lib/api-drive';

import { restoreErrorText } from './drive-versions-text';

export interface DriveVersionsPanelProps {
  fileId: string;
  fileName: string;
  onClose: () => void;
  /** Called after a restore so the list row can refresh its size and date. */
  onRestored: () => void;
}


export default function DriveVersionsPanel({ fileId, fileName, onClose, onRestored }: DriveVersionsPanelProps): ReactElement {
  const [versions, setVersions] = useState<DriveVersion[] | null>(null);
  const [currentVersion, setCurrentVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busyVersion, setBusyVersion] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setVersions(null);
    setError(null);
    listDriveVersions(fileId)
      .then((list) => {
        if (!alive) return;
        setVersions(list.versions);
        setCurrentVersion(list.currentVersion);
      })
      .catch((cause: unknown) => {
        if (alive) setError(cause instanceof ApiError && cause.status === 404 ? 'This file is no longer available.' : 'Could not load versions.');
      });
    return () => {
      alive = false;
    };
  }, [fileId]);

  const restore = async (version: DriveVersion) => {
    if (busyVersion !== null) return;
    setBusyVersion(version.versionNum);
    setNotice(null);
    setError(null);
    try {
      await restoreDriveVersion(fileId, version.versionNum);
      const list = await listDriveVersions(fileId);
      setVersions(list.versions);
      setCurrentVersion(list.currentVersion);
      setNotice(`Restored version ${version.versionNum} as version ${list.currentVersion}.`);
      onRestored();
    } catch (cause) {
      setError(restoreErrorText(cause));
    } finally {
      setBusyVersion(null);
    }
  };

  return (
    <section className="qf-versions" aria-label={`Versions of ${fileName}`} data-drive-versions={fileId}>
      <header className="qf-versions-head">
        <h3 className="qf-versions-title">Version history</h3>
        <button type="button" className="qf-icon-btn" aria-label="Close version history" onClick={onClose}>
          <X size={16} />
        </button>
      </header>
      {error ? (
        <p className="qf-versions-error" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="qf-versions-notice" role="status">
          {notice}
        </p>
      ) : null}
      {versions === null && !error ? <p className="qf-meta-sm">Loading versions…</p> : null}
      {versions && versions.length === 0 ? <p className="qf-meta-sm">No versions yet.</p> : null}
      {versions && versions.length > 0 ? (
        <ol className="qf-versions-list">
          {versions.map((version) => {
            const isCurrent = version.versionNum === currentVersion;
            return (
              <li key={version.id} className="qf-version-row" data-version-num={version.versionNum}>
                <span className="qf-version-label">
                  Version {version.versionNum}
                  {isCurrent ? <span className="qf-version-current"> · current</span> : null}
                  {version.restoredFromVersionId ? <span className="qf-meta-sm"> · restored</span> : null}
                </span>
                <span className="qf-meta-sm">
                  {formatFileSize(version.size)}
                  {version.createdAt ? ` · ${new Date(version.createdAt).toLocaleString()}` : ''}
                </span>
                {isCurrent ? null : (
                  <button
                    type="button"
                    className="qf-btn"
                    aria-label={`Restore version ${version.versionNum} of ${fileName}`}
                    disabled={busyVersion !== null}
                    onClick={() => void restore(version)}
                  >
                    <RotateCcw size={14} aria-hidden /> {busyVersion === version.versionNum ? 'Restoring…' : 'Restore'}
                  </button>
                )}
              </li>
            );
          })}
        </ol>
      ) : null}
    </section>
  );
}
