'use client';

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowDown, ArrowUp, GripVertical, ListFilter, Loader2, Pencil, Play, Plus, Trash2, X } from 'lucide-react';
import { errorMessage, isNotAvailable, isValidEmail, type Label } from '@/lib/api-settings';
import {
  RULE_FOLDERS,
  createRule,
  deleteRule,
  emptyRuleInput,
  hasConditions,
  listRules,
  reorderRules,
  runRule,
  summarizeRule,
  updateRule,
  validateRule,
  type MailRule,
  type RuleActions,
  type RuleConditions,
  type RuleFolder,
  type RuleImportance,
  type RuleInput,
} from '@/lib/api-rules';
import { LoadError, Loading, Switch } from './parts';
import { useDialogFocus } from '@/lib/use-dialog-focus';

/* ------------------------------------------------------------------ */
/* Small controls                                                      */
/* ------------------------------------------------------------------ */

type Tri = 'any' | 'yes' | 'no';

const triOf = (value: boolean | undefined): Tri => (value === undefined ? 'any' : value ? 'yes' : 'no');
const boolOf = (value: Tri): boolean | undefined => (value === 'any' ? undefined : value === 'yes');

function TagInput({
  label,
  values,
  onChange,
  placeholder,
  validate,
}: {
  label: string;
  values: string[];
  onChange: (next: string[]) => void;
  placeholder: string;
  validate?: (value: string) => string | null;
}) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);

  const commit = (raw: string) => {
    const value = raw.trim().replace(/,$/, '').trim();
    if (!value) return;
    const problem = validate?.(value) ?? null;
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    setDraft('');
    if (!values.some((v) => v.toLowerCase() === value.toLowerCase())) onChange([...values, value]);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' || event.key === ',') {
      event.preventDefault();
      commit(draft);
    } else if (event.key === 'Backspace' && !draft && values.length > 0) {
      onChange(values.slice(0, -1));
    }
  };

  return (
    <div className="qs-field">
      <span>{label}</span>
      <div className="qr-tags">
        {values.map((value) => (
          <span className="qs-chip qr-tag" key={value}>
            {value}
            <button
              type="button"
              className="qs-chip-x"
              aria-label={`Remove ${value}`}
              onClick={() => onChange(values.filter((v) => v !== value))}
            >
              <X size={12} aria-hidden />
            </button>
          </span>
        ))}
        <input
          className="qr-tag-input"
          aria-label={label}
          aria-invalid={Boolean(error)}
          placeholder={values.length === 0 ? placeholder : 'Add another'}
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            if (error) setError(null);
          }}
          onKeyDown={onKeyDown}
          onBlur={() => commit(draft)}
        />
      </div>
      {error ? <span className="qs-field-error" role="alert">{error}</span> : null}
    </div>
  );
}

function TriSelect({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: Tri;
  onChange: (next: Tri) => void;
  options: [string, string, string];
}) {
  return (
    <label className="qs-field">
      <span>{label}</span>
      <select className="qs-select" value={value} onChange={(event) => onChange(event.target.value as Tri)}>
        <option value="any">{options[0]}</option>
        <option value="yes">{options[1]}</option>
        <option value="no">{options[2]}</option>
      </select>
    </label>
  );
}

function ConditionFields({
  value,
  onChange,
  idPrefix,
}: {
  value: RuleConditions;
  onChange: (next: RuleConditions) => void;
  idPrefix: string;
}) {
  const set = (patch: Partial<RuleConditions>) => onChange({ ...value, ...patch });
  return (
    <div className="qs-grid">
      <div className="full">
        <TagInput label="From" values={value.from ?? []} placeholder="name@example.com or example.com" onChange={(next) => set({ from: next })} />
      </div>
      <div className="full">
        <TagInput label="To" values={value.to ?? []} placeholder="name@example.com" onChange={(next) => set({ to: next })} />
      </div>
      <div className="full">
        <TagInput
          label="Subject contains"
          values={value.subjectContains ?? []}
          placeholder="Words in the subject"
          onChange={(next) => set({ subjectContains: next })}
        />
      </div>
      <div className="full">
        <TagInput
          label="Body contains"
          values={value.bodyContains ?? []}
          placeholder="Words in the message"
          onChange={(next) => set({ bodyContains: next })}
        />
      </div>
      <TriSelect
        label="Attachments"
        value={triOf(value.hasAttachments)}
        options={['Doesn’t matter', 'Has attachments', 'Has no attachments']}
        onChange={(next) => set({ hasAttachments: boolOf(next) })}
      />
      <label className="qs-field">
        <span>Importance</span>
        <select
          className="qs-select"
          id={`${idPrefix}-importance`}
          value={value.importance ?? ''}
          onChange={(event) => set({ importance: (event.target.value || undefined) as RuleImportance | undefined })}
        >
          <option value="">Doesn’t matter</option>
          <option value="high">High</option>
          <option value="normal">Normal</option>
          <option value="low">Low</option>
        </select>
      </label>
      <label className="qs-field">
        <span>Recipients</span>
        <select
          className="qs-select"
          value={value.sentOnlyToMe ? 'me' : 'any'}
          onChange={(event) => set({ sentOnlyToMe: event.target.value === 'me' ? true : undefined })}
        >
          <option value="any">Anyone</option>
          <option value="me">Sent only to me</option>
        </select>
      </label>
    </div>
  );
}

/** Drops empty lists and unset values so the server never sees noise. */
function cleanConditions(value: RuleConditions): RuleConditions {
  const out: RuleConditions = {};
  if (value.from?.length) out.from = value.from;
  if (value.to?.length) out.to = value.to;
  if (value.subjectContains?.length) out.subjectContains = value.subjectContains;
  if (value.bodyContains?.length) out.bodyContains = value.bodyContains;
  if (value.hasAttachments !== undefined) out.hasAttachments = value.hasAttachments;
  if (value.importance) out.importance = value.importance;
  if (value.sentOnlyToMe) out.sentOnlyToMe = true;
  return out;
}

function cleanActions(value: RuleActions): RuleActions {
  const out: RuleActions = {};
  if (value.moveToFolder) out.moveToFolder = value.moveToFolder;
  if (value.labelIds?.length) out.labelIds = value.labelIds;
  if (value.markRead !== undefined) out.markRead = value.markRead;
  if (value.flag !== undefined) out.flag = value.flag;
  if (value.pin !== undefined) out.pin = value.pin;
  if (value.importance) out.importance = value.importance;
  if (value.forwardTo?.length) out.forwardTo = value.forwardTo;
  return out;
}

/* ------------------------------------------------------------------ */
/* Edit dialog                                                         */
/* ------------------------------------------------------------------ */

function RuleDialog({
  initial,
  labels,
  saving,
  error,
  onSave,
  onCancel,
}: {
  initial: RuleInput;
  labels: Label[];
  saving: boolean;
  error: string | null;
  onSave: (input: RuleInput) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<RuleInput>(initial);
  const [problem, setProblem] = useState<string | null>(null);
  const [showExceptions, setShowExceptions] = useState(hasConditions(initial.exceptions));
  const ref = useRef<HTMLDivElement | null>(null);

  useDialogFocus(ref, onCancel, 'input[name="rule-name"]');

  const setActions = (patch: Partial<RuleActions>) => setDraft((d) => ({ ...d, actions: { ...d.actions, ...patch } }));
  const actions = draft.actions;

  const submit = () => {
    const next: RuleInput = {
      ...draft,
      name: draft.name.trim(),
      conditions: cleanConditions(draft.conditions),
      exceptions: showExceptions ? cleanConditions(draft.exceptions) : {},
      actions: cleanActions(draft.actions),
    };
    const message = validateRule(next);
    if (message) {
      setProblem(message);
      return;
    }
    setProblem(null);
    onSave(next);
  };

  return (
    <div className="qr-dialog-overlay" onMouseDown={(event) => event.target === event.currentTarget && onCancel()}>
      <div
        className="qr-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="qr-dialog-title"
        ref={ref}
      >
        <form
          className="qr-dialog-form"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <div className="qs-panel-head">
            <h4 id="qr-dialog-title">{initial.name ? 'Edit rule' : 'New rule'}</h4>
            <button type="button" className="qs-icon-btn" aria-label="Close" onClick={onCancel}>
              <X aria-hidden />
            </button>
          </div>

          <div className="qr-dialog-body">
            <label className="qs-field">
              <span>Name</span>
              <input
                className="qs-input"
                name="rule-name"
                maxLength={120}
                aria-invalid={Boolean(problem) && !draft.name.trim()}
                value={draft.name}
                onChange={(event) => setDraft((d) => ({ ...d, name: event.target.value }))}
              />
            </label>

            <fieldset className="qr-fieldset">
              <legend>When a message arrives that matches</legend>
              <p className="qs-row-desc">Leave everything empty to apply the rule to every message.</p>
              <ConditionFields
                idPrefix="cond"
                value={draft.conditions}
                onChange={(next) => setDraft((d) => ({ ...d, conditions: next }))}
              />
            </fieldset>

            <fieldset className="qr-fieldset">
              <legend>Do this</legend>
              <div className="qs-grid">
                <label className="qs-field">
                  <span>Move to</span>
                  <select
                    className="qs-select"
                    value={actions.moveToFolder ?? ''}
                    onChange={(event) => setActions({ moveToFolder: (event.target.value || undefined) as RuleFolder | undefined })}
                  >
                    <option value="">Don’t move</option>
                    {RULE_FOLDERS.map((folder) => (
                      <option key={folder.value} value={folder.value}>
                        {folder.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="qs-field">
                  <span>Set importance</span>
                  <select
                    className="qs-select"
                    value={actions.importance ?? ''}
                    onChange={(event) => setActions({ importance: (event.target.value || undefined) as RuleImportance | undefined })}
                  >
                    <option value="">Don’t change</option>
                    <option value="high">High</option>
                    <option value="normal">Normal</option>
                    <option value="low">Low</option>
                  </select>
                </label>
                <TriSelect
                  label="Read status"
                  value={triOf(actions.markRead)}
                  options={['Don’t change', 'Mark as read', 'Mark as unread']}
                  onChange={(next) => setActions({ markRead: boolOf(next) })}
                />
                <TriSelect
                  label="Flag"
                  value={triOf(actions.flag)}
                  options={['Don’t change', 'Flag', 'Remove flag']}
                  onChange={(next) => setActions({ flag: boolOf(next) })}
                />
                <TriSelect
                  label="Pin"
                  value={triOf(actions.pin)}
                  options={['Don’t change', 'Pin', 'Unpin']}
                  onChange={(next) => setActions({ pin: boolOf(next) })}
                />
                <div className="full">
                  <TagInput
                    label="Forward to"
                    values={actions.forwardTo ?? []}
                    placeholder="name@example.com"
                    validate={(value) => (isValidEmail(value) ? null : 'Enter a valid email address.')}
                    onChange={(next) => setActions({ forwardTo: next })}
                  />
                </div>
                <div className="qs-field full">
                  <span>Apply labels</span>
                  {labels.length === 0 ? (
                    <span className="qs-row-desc">No labels yet. Create some under Mail &gt; Labels.</span>
                  ) : (
                    <div className="qs-chips" role="group" aria-label="Apply labels">
                      {labels.map((label) => {
                        const on = actions.labelIds?.includes(label.id) ?? false;
                        return (
                          <button
                            key={label.id}
                            type="button"
                            className="qs-chip"
                            aria-pressed={on}
                            onClick={() =>
                              setActions({
                                labelIds: on
                                  ? (actions.labelIds ?? []).filter((id) => id !== label.id)
                                  : [...(actions.labelIds ?? []), label.id],
                              })
                            }
                          >
                            {label.name}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            </fieldset>

            <div className="qs-row">
              <div className="qs-row-text">
                <div className="qs-row-title">Except when</div>
                <div className="qs-row-desc">Skip the rule for messages that match these.</div>
              </div>
              <div className="qs-row-control">
                <Switch label="Add exceptions" checked={showExceptions} onChange={setShowExceptions} />
              </div>
            </div>
            {showExceptions ? (
              <fieldset className="qr-fieldset">
                <legend>Exceptions</legend>
                <ConditionFields
                  idPrefix="exc"
                  value={draft.exceptions}
                  onChange={(next) => setDraft((d) => ({ ...d, exceptions: next }))}
                />
              </fieldset>
            ) : null}

            <div className="qs-row">
              <div className="qs-row-text">
                <div className="qs-row-title">Stop processing more rules</div>
                <div className="qs-row-desc">Rules below this one won’t run on a message this rule handles.</div>
              </div>
              <div className="qs-row-control">
                <Switch
                  label="Stop processing more rules"
                  checked={draft.stopProcessing}
                  onChange={(next) => setDraft((d) => ({ ...d, stopProcessing: next }))}
                />
              </div>
            </div>

            <div className="qs-row">
              <div className="qs-row-text">
                <div className="qs-row-title">Rule is on</div>
              </div>
              <div className="qs-row-control">
                <Switch label="Rule is on" checked={draft.enabled} onChange={(next) => setDraft((d) => ({ ...d, enabled: next }))} />
              </div>
            </div>
          </div>

          {problem || error ? (
            <div className="qs-field-error" role="alert">
              {problem ?? error}
            </div>
          ) : null}
          <div className="qs-panel-foot">
            <button type="button" className="qs-btn ghost" onClick={onCancel}>
              Cancel
            </button>
            <button type="submit" className="qs-btn primary" disabled={saving}>
              {saving ? <Loader2 className="qs-spin" aria-hidden /> : null}
              Save rule
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Page                                                                */
/* ------------------------------------------------------------------ */

type DialogState = { mode: 'new' } | { mode: 'edit'; rule: MailRule } | null;

export default function RulesPage({
  labels,
  showToast,
}: {
  labels: Label[] | null;
  showToast: (text: string, kind?: 'ok' | 'error') => void;
}) {
  const [rules, setRules] = useState<MailRule[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [saving, setSaving] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [matched, setMatched] = useState<Record<string, number>>({});
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    setUnavailable(false);
    try {
      setRules(await listRules());
    } catch (err) {
      if (isNotAvailable(err)) {
        setUnavailable(true);
        setRules([]);
      } else {
        setLoadError(errorMessage(err, 'Couldn’t load your rules.'));
      }
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const labelName = useCallback(
    (id: string) => labels?.find((l) => l.id === id)?.name ?? 'a deleted label',
    [labels],
  );

  const saveRule = async (input: RuleInput) => {
    setSaving(true);
    setDialogError(null);
    try {
      if (dialog?.mode === 'edit') {
        const updated = await updateRule(dialog.rule.id, input);
        setRules((current) => (current ?? []).map((r) => (r.id === updated.id ? updated : r)));
        showToast('Rule saved');
      } else {
        const created = await createRule(input);
        setRules((current) => [...(current ?? []), created].sort((a, b) => a.order - b.order));
        showToast('Rule created');
      }
      setDialog(null);
    } catch (err) {
      setDialogError(errorMessage(err, 'Couldn’t save the rule.'));
    } finally {
      setSaving(false);
    }
  };

  const toggle = async (rule: MailRule, enabled: boolean) => {
    setRowError(null);
    setBusy(`toggle:${rule.id}`);
    setRules((current) => (current ?? []).map((r) => (r.id === rule.id ? { ...r, enabled } : r)));
    try {
      const updated = await updateRule(rule.id, { enabled });
      setRules((current) => (current ?? []).map((r) => (r.id === updated.id ? updated : r)));
    } catch (err) {
      setRules((current) => (current ?? []).map((r) => (r.id === rule.id ? { ...r, enabled: rule.enabled } : r)));
      setRowError(errorMessage(err, 'Couldn’t update the rule.'));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (rule: MailRule) => {
    setRowError(null);
    setBusy(`delete:${rule.id}`);
    try {
      await deleteRule(rule.id);
      setRules((current) => (current ?? []).filter((r) => r.id !== rule.id));
      setConfirmId(null);
      showToast(`Deleted “${rule.name}”`);
    } catch (err) {
      setRowError(errorMessage(err, 'Couldn’t delete the rule.'));
    } finally {
      setBusy(null);
    }
  };

  const run = async (rule: MailRule) => {
    setRowError(null);
    setBusy(`run:${rule.id}`);
    try {
      const count = await runRule(rule.id);
      setMatched((current) => ({ ...current, [rule.id]: count }));
    } catch (err) {
      setRowError(errorMessage(err, 'Couldn’t run the rule.'));
    } finally {
      setBusy(null);
    }
  };

  const move = async (fromId: string, toId: string) => {
    if (!rules || fromId === toId) return;
    const from = rules.findIndex((r) => r.id === fromId);
    const to = rules.findIndex((r) => r.id === toId);
    if (from < 0 || to < 0) return;
    const next = [...rules];
    const [item] = next.splice(from, 1);
    if (!item) return;
    next.splice(to, 0, item);
    const previous = rules;
    setRules(next);
    setRowError(null);
    setBusy('reorder');
    try {
      const saved = await reorderRules(next.map((r) => r.id));
      if (saved.length > 0) setRules(saved);
    } catch (err) {
      setRules(previous);
      setRowError(errorMessage(err, 'Couldn’t change the order.'));
    } finally {
      setBusy(null);
    }
  };

  const nudge = (rule: MailRule, delta: -1 | 1) => {
    if (!rules) return;
    const index = rules.findIndex((r) => r.id === rule.id);
    const target = rules[index + delta];
    if (target) void move(rule.id, target.id);
  };

  return (
    <>
      <div className="qr-toolbar">
        <p className="qs-row-desc">
          Rules sort new mail as it arrives. They run from top to bottom, so order matters.
        </p>
        <button
          type="button"
          className="qs-btn primary"
          disabled={unavailable || rules === null}
          onClick={() => {
            setDialogError(null);
            setDialog({ mode: 'new' });
          }}
        >
          <Plus aria-hidden />
          New rule
        </button>
      </div>

      {loadError ? <LoadError text={loadError} onRetry={() => void load()} /> : null}
      {!rules && !loadError ? <Loading text="Loading rules…" /> : null}
      {unavailable ? (
        <div className="qs-banner error" role="alert">
          Rules aren’t available on this server yet.
        </div>
      ) : null}
      {rowError ? (
        <div className="qs-banner error" role="alert">
          {rowError}
        </div>
      ) : null}

      {rules && rules.length === 0 && !unavailable ? (
        <div className="qs-empty">
          <ListFilter aria-hidden />
          <strong>No rules yet</strong>
          Create a rule to move, label or flag mail automatically.
        </div>
      ) : null}

      {rules && rules.length > 0 ? (
        <ul className="qr-list" aria-label="Mail rules">
          {rules.map((rule, index) => {
            const rowBusy = busy?.endsWith(rule.id) ?? false;
            return (
              <li
                key={rule.id}
                className={`qr-item${dragId === rule.id ? ' dragging' : ''}${overId === rule.id && dragId !== rule.id ? ' over' : ''}${rule.enabled ? '' : ' off'}`}
                draggable={busy !== 'reorder'}
                onDragStart={(event) => {
                  setDragId(rule.id);
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', rule.id);
                }}
                onDragOver={(event) => {
                  if (!dragId) return;
                  event.preventDefault();
                  setOverId(rule.id);
                }}
                onDragLeave={() => setOverId((current) => (current === rule.id ? null : current))}
                onDrop={(event) => {
                  event.preventDefault();
                  const from = dragId;
                  setDragId(null);
                  setOverId(null);
                  if (from) void move(from, rule.id);
                }}
                onDragEnd={() => {
                  setDragId(null);
                  setOverId(null);
                }}
              >
                <span className="qr-grip" aria-hidden>
                  <GripVertical size={16} />
                </span>
                <div className="qr-main">
                  <div className="qr-name">
                    {rule.name}
                    {rule.stopProcessing ? <span className="qs-status off">Stops here</span> : null}
                  </div>
                  <div className="qr-summary">{summarizeRule(rule, labelName)}</div>
                  {matched[rule.id] !== undefined ? (
                    <div className="qr-matched" role="status">
                      Matched {matched[rule.id]} {matched[rule.id] === 1 ? 'conversation' : 'conversations'}
                    </div>
                  ) : null}
                </div>
                <div className="qr-controls">
                  {confirmId === rule.id ? (
                    <span className="qs-confirm">
                      Delete this rule?
                      <button
                        type="button"
                        className="qs-btn sm danger solid"
                        disabled={rowBusy}
                        onClick={() => void remove(rule)}
                      >
                        Delete
                      </button>
                      <button type="button" className="qs-btn sm ghost" onClick={() => setConfirmId(null)}>
                        Cancel
                      </button>
                    </span>
                  ) : (
                    <>
                      <Switch
                        label={`Turn ${rule.enabled ? 'off' : 'on'} ${rule.name}`}
                        checked={rule.enabled}
                        disabled={busy === `toggle:${rule.id}`}
                        onChange={(next) => void toggle(rule, next)}
                      />
                      <button
                        type="button"
                        className="qs-btn sm"
                        disabled={busy === `run:${rule.id}`}
                        onClick={() => void run(rule)}
                        aria-label={`Run ${rule.name} now`}
                      >
                        {busy === `run:${rule.id}` ? <Loader2 className="qs-spin" aria-hidden /> : <Play aria-hidden />}
                        Run now
                      </button>
                      <button
                        type="button"
                        className="qs-icon-btn"
                        aria-label={`Move ${rule.name} up`}
                        disabled={index === 0 || busy === 'reorder'}
                        onClick={() => nudge(rule, -1)}
                      >
                        <ArrowUp aria-hidden />
                      </button>
                      <button
                        type="button"
                        className="qs-icon-btn"
                        aria-label={`Move ${rule.name} down`}
                        disabled={index === rules.length - 1 || busy === 'reorder'}
                        onClick={() => nudge(rule, 1)}
                      >
                        <ArrowDown aria-hidden />
                      </button>
                      <button
                        type="button"
                        className="qs-icon-btn"
                        aria-label={`Edit ${rule.name}`}
                        onClick={() => {
                          setDialogError(null);
                          setDialog({ mode: 'edit', rule });
                        }}
                      >
                        <Pencil aria-hidden />
                      </button>
                      <button
                        type="button"
                        className="qs-icon-btn"
                        aria-label={`Delete ${rule.name}`}
                        onClick={() => setConfirmId(rule.id)}
                      >
                        <Trash2 aria-hidden />
                      </button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}

      {dialog ? (
        <RuleDialog
          initial={
            dialog.mode === 'edit'
              ? {
                  name: dialog.rule.name,
                  enabled: dialog.rule.enabled,
                  conditions: dialog.rule.conditions,
                  exceptions: dialog.rule.exceptions,
                  actions: dialog.rule.actions,
                  stopProcessing: dialog.rule.stopProcessing,
                }
              : emptyRuleInput()
          }
          labels={labels ?? []}
          saving={saving}
          error={dialogError}
          onSave={(input) => void saveRule(input)}
          onCancel={() => setDialog(null)}
        />
      ) : null}
    </>
  );
}
