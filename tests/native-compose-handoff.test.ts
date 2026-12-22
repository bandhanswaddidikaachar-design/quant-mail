import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Guard the real native screen's integration points; queue behavior lives in native-undo-send.test.
const screen = readFileSync(new URL('../apps/mobile/src/screens/ComposeScreen.tsx', import.meta.url), 'utf8');
const send = screen.slice(screen.indexOf('const send = async'), screen.indexOf('// Templates (GET'));
const accepted = send.slice(send.indexOf('const result = await sendMail(payload);'), send.indexOf('} catch (cause) {'));
const handoff = accepted.slice(0, accepted.indexOf('navigation.goBack();'));

describe('native compose → Undo Send ownership', () => {
  it('guards the network request, handoff and offline path with the original session', () => {
    expect(send.indexOf('const sendSession = captureSendSession();')).toBeGreaterThan(0);
    expect(send.indexOf('const sendSession = captureSendSession();')).toBeLessThan(send.indexOf('await saveChain.current'));
    expect(send).toMatch(/if \(!isCurrentSendSession\(sendSession\)\) return;\s*outboxPayload = payload;\s*const result = await sendMail\(payload\);\s*if \(!isCurrentSendSession\(sendSession\)\) return;/);
    expect(handoff).toContain('outboxPayload = null;');
    expect(send).toMatch(/catch \(cause\) \{\s*if \(!mounted.current \|\| !isCurrentSendSession\(sendSession\)\) return;/);
    expect(send).toMatch(/await enqueueOutboxItem\(outboxPayload\);\s*if \(!mounted.current \|\| !isCurrentSendSession\(sendSession\)\) return;/);
  });

  it('hands off pending and scheduled jobs before any mounted check or draft cleanup', () => {
    expect(handoff).toContain("result.jobId && (result.status === 'pending' || result.status === 'scheduled')");
    expect(handoff).toMatch(/undoSend\.begin\(\{[\s\S]+draftId: draftIdRef\.current,[\s\S]+draftIdRef\.current = null;[\s\S]+if \(mounted\.current\)/);
    expect(handoff).not.toMatch(/if \(!mounted\.current\)|deleteServerDraft\(/);
    expect(handoff).toContain("kind: result.status === 'pending' ? 'send' : 'scheduled'");
    expect(handoff).toContain('sendAt: result.sendAt ?? scheduledAt');
  });

  it('retains the markdown, staged files and exact reply envelope', () => {
    for (const field of ['accountId: activeAccount.accountId', 'to: finalTo', 'cc: finalCc', 'bcc: finalBcc',
      'subject,', 'body,', 'htmlBody: markdownToHtml(body)', 'inReplyTo: replyMeta.current.inReplyTo',
      'references: replyMeta.current.references', 'threadId: draftThreadId.current', 'attachments: attachments.length ? attachments : undefined']) {
      expect(handoff).toContain(field);
    }
    expect(handoff).not.toContain('markdownToPlain');
  });

  it('never cancels the host timer or deletes its draft when closing', () => {
    const close = screen.slice(screen.indexOf('const requestClose ='), screen.indexOf('if (!dirty.current) {', screen.indexOf('const requestClose =')));
    expect(close).toMatch(/if \(closed\.current\) \{[\s\S]*finish\(\);/);
    expect(close).not.toContain('deleteServerDraft');
    expect(screen).not.toMatch(/undoTimer|undoScheduled|undoSecondsLeft|undoPendingSend|cancelScheduledSend|waitForSendJob/);
    expect(accepted).toContain("if (result.status === 'sent') void deleteServerDraft();");
    expect(screen).toContain('await enqueueOutboxItem(outboxPayload)');
  });
});
