'use client';

import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import type { SearchPrefs } from '@/lib/api-mail';
import { clearSearchHistory, readSearchHistory } from '@/lib/api-search';
import { Row, Segment, Switch } from './parts';

export const SEARCH_DEFAULTS: SearchPrefs = {
  includeDeleted: false,
  defaultScope: 'all',
  saveHistory: true,
};

export default function SearchSettingsPage({
  search,
  saving,
  onSave,
  showToast,
}: {
  search: SearchPrefs;
  saving: boolean;
  /** Receives the full search prefs object; resolves true when the save succeeded. */
  onSave: (next: SearchPrefs) => boolean | Promise<boolean>;
  showToast: (text: string, kind?: 'ok' | 'error') => void;
}) {
  const [count, setCount] = useState(() => readSearchHistory().length);
  const save = (patch: Partial<SearchPrefs>) => onSave({ ...search, ...patch });

  return (
    <>
      <Row title="Search in" desc="Where the search box looks first.">
        <Segment
          label="Default search scope"
          value={search.defaultScope}
          options={[
            { value: 'current', label: 'Current folder' },
            { value: 'all', label: 'All folders' },
          ]}
          disabled={saving}
          onChange={(next) => save({ defaultScope: next })}
        />
      </Row>
      <Row title="Include deleted items" desc="Also find messages in Trash.">
        <Switch
          label="Include deleted items"
          checked={search.includeDeleted}
          disabled={saving}
          onChange={(next) => save({ includeDeleted: next })}
        />
      </Row>
      <Row title="Save search history" desc="Show your recent searches when you click the search box. Kept on this device only.">
        <Switch
          label="Save search history"
          checked={search.saveHistory}
          disabled={saving}
          onChange={(next) => {
            void (async () => {
              const ok = await save({ saveHistory: next });
              // Only wipe stored history once the server has turned the feature off.
              if (!next && ok) {
                clearSearchHistory();
                setCount(0);
              }
            })();
          }}
        />
      </Row>
      <Row
        title="Clear search history"
        desc={count === 0 ? 'No saved searches on this device.' : `${count} saved ${count === 1 ? 'search' : 'searches'} on this device.`}
      >
        <button
          type="button"
          className="qs-btn"
          disabled={count === 0}
          onClick={() => {
            clearSearchHistory();
            setCount(0);
            showToast('Search history cleared');
          }}
        >
          <Trash2 aria-hidden />
          Clear history
        </button>
      </Row>
    </>
  );
}
